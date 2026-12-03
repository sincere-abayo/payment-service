import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { CollectionStatus, PaymentProvider as PrismaPaymentProvider } from '@prisma/client';
import { Job, Queue } from 'bullmq';
import { randomInt } from 'crypto';
import { KitovuPayHelper } from '../payment/kitovupay/kitovupay.helper';
import { fromPrismaPaymentProvider } from '../payment/payment-provider.mapper';
import { PaymentProviderService } from '../payment/payment-provider.service';
import { PaymentProviderName } from '../payment/payment-provider.types';
import { XentryHttpError, XentryPayHelper } from '../payment/xentry-pay/xentry-pay.helper';
import {
  COLLECTION_QUEUE,
  JOB_CHECK_COLLECTION_STATUS,
  JOB_PROCESS_COLLECTION,
} from '../queue/queue.module';
import { PrismaService } from '../prisma/prisma.service';
import { WebhookService } from '../webhook/webhook.service';

type ProcessCollectionJob = {
  collectionId: string;
  tenantId: string;
  provider: PaymentProviderName;
  phone: string;
  amount: number;
  customerName?: string;
  customerEmail?: string;
};

type CheckCollectionStatusJob = {
  collectionId: string;
  attempt: number;
};

const FIRST_POLL_DELAY_MS = 30_000;
const MAX_POLL_DELAY_MS = 30 * 60_000;
const STATUS_POLL_DEADLINE_MS = 24 * 60 * 60 * 1000;

@Injectable()
@Processor(COLLECTION_QUEUE)
export class CollectionProcessor extends WorkerHost {
  private readonly logger = new Logger(CollectionProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentProviders: PaymentProviderService,
    private readonly xentry: XentryPayHelper,
    private readonly kitovu: KitovuPayHelper,
    private readonly webhooks: WebhookService,
    @InjectQueue(COLLECTION_QUEUE) private readonly collectionQueue: Queue,
  ) {
    super();
  }

  async process(job: Job<ProcessCollectionJob | CheckCollectionStatusJob>): Promise<void> {
    if (job.name === JOB_PROCESS_COLLECTION) {
      await this.initiate(job.data as ProcessCollectionJob);
      return;
    }
    if (job.name === JOB_CHECK_COLLECTION_STATUS) {
      await this.checkStatus(job.data as CheckCollectionStatusJob);
    }
  }

  private async initiate(payload: ProcessCollectionJob): Promise<void> {
    const claimed = await this.prisma.collection.updateMany({
      where: { id: payload.collectionId, status: CollectionStatus.QUEUED },
      data: { status: CollectionStatus.PROCESSING, failReason: null },
    });
    if (claimed.count === 0) {
      return;
    }

    try {
      const providerExternalId =
        payload.provider === PaymentProviderName.KITOVUPAY
          ? await this.ensureKitovuExternalId(payload.collectionId)
          : undefined;
      const result = await this.paymentProviders.collectWithProvider(payload.provider, {
        externalId: payload.collectionId,
        tenantId: payload.tenantId,
        phone: payload.phone,
        amount: payload.amount,
        customerName: payload.customerName,
        customerEmail: payload.customerEmail,
        ...(providerExternalId ? { providerExternalId } : {}),
      });

      await this.prisma.collection.updateMany({
        where: {
          id: payload.collectionId,
          status: { in: [CollectionStatus.QUEUED, CollectionStatus.PROCESSING] },
        },
        data: {
          status: result.pending ? CollectionStatus.PROCESSING : CollectionStatus.SUCCESS,
          mtnRef: result.referenceId,
          failReason: null,
        },
      });

      if (
        result.pending &&
        (result.provider === PaymentProviderName.XENTRY || result.provider === PaymentProviderName.KITOVUPAY)
      ) {
        await this.scheduleStatusPoll(payload.collectionId, 0);
      } else {
        await this.webhooks.dispatchCollectionWebhook(payload.collectionId);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Unknown collection error';
      const shouldReconcile =
        payload.provider === PaymentProviderName.XENTRY &&
        (!(error instanceof XentryHttpError) || error.status === 429 || error.status >= 500);

      if (shouldReconcile) {
        this.logger.warn(
          `Xentry collection ${payload.collectionId} initiation was inconclusive; reconciling status: ${reason}`,
        );
        await this.scheduleStatusPoll(payload.collectionId, 0);
        return;
      }

      await this.prisma.collection.updateMany({
        where: {
          id: payload.collectionId,
          status: { in: [CollectionStatus.QUEUED, CollectionStatus.PROCESSING] },
        },
        data: { status: CollectionStatus.FAILED, failReason: reason },
      });
      this.logger.error(`Collection ${payload.collectionId} failed: ${reason}`);
      await this.webhooks.dispatchCollectionWebhook(payload.collectionId);
    }
  }

  private async checkStatus(payload: CheckCollectionStatusJob): Promise<void> {
    const collection = await this.prisma.collection.findUnique({
      where: { id: payload.collectionId },
    });
    if (!collection || collection.status !== CollectionStatus.PROCESSING) {
      return;
    }

    const provider = fromPrismaPaymentProvider(collection.provider);
    if (provider !== PaymentProviderName.XENTRY && provider !== PaymentProviderName.KITOVUPAY) {
      return;
    }

    const deadline = collection.createdAt.getTime() + STATUS_POLL_DEADLINE_MS;
    if (Date.now() >= deadline) {
      await this.prisma.collection.updateMany({
        where: { id: collection.id, status: CollectionStatus.PROCESSING },
        data: {
          status: CollectionStatus.FAILED,
          failReason: `Provider status not confirmed within 24 hours (providerRef: ${collection.mtnRef ?? 'none'})`,
        },
      });
      await this.webhooks.dispatchCollectionWebhook(collection.id);
      return;
    }

    if (provider === PaymentProviderName.KITOVUPAY) {
      await this.checkKitovuStatus(collection, payload.attempt, deadline);
      return;
    }

    try {
      const status = await this.lookupXentryStatus(collection.id, collection.mtnRef);
      if (status.status === 'SUCCESS' || status.status === 'FAILED') {
        const terminal =
          status.status === 'SUCCESS' ? CollectionStatus.SUCCESS : CollectionStatus.FAILED;
        await this.prisma.collection.updateMany({
          where: {
            id: collection.id,
            provider: PrismaPaymentProvider.XENTRY,
            status: CollectionStatus.PROCESSING,
          },
          data: {
            status: terminal,
            mtnRef: status.rid || collection.mtnRef,
            failReason: terminal === CollectionStatus.FAILED ? 'Xentry collection failed' : null,
          },
        });
        await this.webhooks.dispatchCollectionWebhook(collection.id);
        return;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Xentry collection ${collection.id} status check failed: ${reason}`);
    }

    await this.scheduleStatusPoll(collection.id, payload.attempt + 1, deadline);
  }

  private async checkKitovuStatus(
    collection: { id: string; mtnRef: string | null; kitovuExternalId: string | null },
    attempt: number,
    deadline: number,
  ): Promise<void> {
    try {
      if (!collection.kitovuExternalId) {
        throw new Error('KitovuPay externalId is missing from the collection');
      }
      const status = await this.kitovu.checkStatus(collection.kitovuExternalId);
      const terminal = this.mapKitovuStatus(status.status);
      if (terminal) {
        const updated = await this.prisma.collection.updateMany({
          where: {
            id: collection.id,
            provider: PrismaPaymentProvider.KITOVUPAY,
            status: CollectionStatus.PROCESSING,
          },
          data: {
            status: terminal,
            failReason:
              terminal === CollectionStatus.FAILED
                ? `KitovuPay: ${status.reason || status.status}`
                : null,
          },
        });
        // A callback-triggered check and a scheduled poll can race; only the
        // one that actually settled the collection notifies the tenant.
        if (updated.count === 1) {
          await this.webhooks.dispatchCollectionWebhook(collection.id);
        }
        return;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`KitovuPay collection ${collection.id} status check failed: ${reason}`);
    }

    await this.scheduleStatusPoll(collection.id, attempt + 1, deadline);
  }

  private mapKitovuStatus(status: string | undefined): CollectionStatus | null {
    switch ((status ?? '').toUpperCase()) {
      case 'APPROVED':
      case 'SUCCESSFUL':
      case 'SUCCESS':
      case 'COMPLETED':
        return CollectionStatus.SUCCESS;
      case 'REJECTED':
      case 'FAILED':
      case 'CANCELLED':
        return CollectionStatus.FAILED;
      default:
        return null;
    }
  }

  private async ensureKitovuExternalId(collectionId: string): Promise<string> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const current = await this.prisma.collection.findUnique({
        where: { id: collectionId },
        select: { kitovuExternalId: true },
      });
      if (current?.kitovuExternalId) return current.kitovuExternalId;
      const candidate = randomInt(100_000, 1_000_000).toString();
      try {
        await this.prisma.collection.updateMany({
          where: { id: collectionId, kitovuExternalId: null },
          data: { kitovuExternalId: candidate },
        });
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'P2002') throw error;
      }
    }
    throw new Error('Could not allocate a unique six-digit KitovuPay externalId');
  }

  private async lookupXentryStatus(collectionId: string, providerRef: string | null) {
    try {
      return await this.xentry.checkCollectionStatus(collectionId);
    } catch (error) {
      const notFound =
        error instanceof XentryHttpError &&
        (error.status === 404 ||
          (error.status === 400 && /(?:not found|no (?:transaction|collection) found)/i.test(error.message)));
      if (!notFound || !providerRef) {
        throw error;
      }
      return this.xentry.checkCollectionStatus(providerRef);
    }
  }

  private async scheduleStatusPoll(
    collectionId: string,
    attempt: number,
    deadline?: number,
  ): Promise<void> {
    let delay = Math.min(FIRST_POLL_DELAY_MS * 2 ** attempt, MAX_POLL_DELAY_MS);
    if (deadline) {
      delay = Math.min(delay, Math.max(deadline - Date.now(), 1000));
    }
    await this.collectionQueue.add(
      JOB_CHECK_COLLECTION_STATUS,
      { collectionId, attempt } satisfies CheckCollectionStatusJob,
      {
        delay,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 50 },
      },
    );
  }
}
