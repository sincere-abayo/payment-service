import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import {
  BatchStatus,
  CollectionStatus,
  JobStatus,
  PaymentProvider,
  Prisma,
  WebhookStatus,
} from '@prisma/client';
import { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { NameMismatchRetryService } from '../disbursement/name-mismatch-retry.service';
import { buildCustomerRef, parseJobIdFromCustomerRef } from '../payment/xentry-pay/customer-ref';
import {
  JOB_SEND_WEBHOOK,
  WEBHOOK_QUEUE,
} from '../queue/queue.module';
import { jobNameFields } from '../disbursement/job-names';
import { FundingService } from '../ledger/funding.service';
import { LedgerService } from '../ledger/ledger.service';

type CallbackPayload = {
  externalId?: string;
  status?: string;
  reason?: string;
  financialTransactionId?: string;
};

export type XentriPayWebhookInput = {
  event: string;
  data: {
    id: number;
    amount: number;
    currency: string;
    status: string;
    reference: string;
    businessAccountId: number;
    createdAt: string;
    [key: string]: unknown;
  };
  timestamp: string;
  idempotencyKey: string;
  eventType: string;
};

type NormalizedXentriPayEvent = {
  event: string;
  provider: 'xentripay';
  paymentId: string;
  amount: number;
  currency: string;
  status: string;
  providerReference: string;
  providerEventId: number;
  failureReason?: string;
  validatedAccountName?: string;
  metadata: Record<string, unknown>;
  resource: 'collection' | 'disbursement' | 'other';
};

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(WEBHOOK_QUEUE) private readonly webhookQueue: Queue,
    private readonly nameMismatchRetry: NameMismatchRetryService,
    private readonly ledger: LedgerService,
    private readonly funding: FundingService,
  ) {}

  async handleMtnCallback(payload: CallbackPayload) {
    if (!payload.externalId) {
      return { handled: false, reason: 'missing externalId' };
    }

    const job = await this.prisma.disbursementJob.findUnique({
      where: { id: payload.externalId },
    });

    if (!job) {
      return { handled: false, reason: 'job not found' };
    }

    const normalized = this.normalizeCallbackStatus(payload.status);

    await this.prisma.disbursementJob.update({
      where: { id: job.id },
      data: {
        status: normalized,
        mtnRef: payload.financialTransactionId ?? job.mtnRef,
        failReason: null,
      },
    });

    await this.dispatchBatchWebhook(job.batchId);

    return { handled: true, jobId: job.id, batchId: job.batchId };
  }

  async handleXentriPayWebhook(input: XentriPayWebhookInput) {
    const { event, data, timestamp, idempotencyKey, eventType } = input;

    this.logger.log(
      `XentriPay webhook received event=${event} eventType=${eventType} idempotencyKey=${idempotencyKey} providerReference=${data.reference}`,
    );

    const idempotency = await this.checkAndRecordIdempotency(idempotencyKey, event, data);
    if (idempotency.duplicate) {
      this.logger.log(`Duplicate XentriPay webhook ignored idempotencyKey=${idempotencyKey}`);
      return { handled: true, duplicate: true };
    }
    const recordId = idempotency.recordId;

    const normalized = this.normalizeXentriPayEvent(event, data, eventType, idempotencyKey, timestamp);
    if (!normalized) {
      this.logger.warn(`Unsupported XentriPay event type: ${event}`);
      await this.markWebhookProcessed(recordId);
      return { handled: false, reason: 'unsupported event type' };
    }

    if (normalized.resource === 'collection') {
      const collection = await this.findCollectionByProviderReference(
        normalized.providerReference,
      );
      if (!collection) {
        this.logger.warn(
          `Collection not found for provider reference ${normalized.providerReference}`,
        );
        return { handled: false, reason: 'collection not found' };
      }

      await this.updateCollectionStatus(collection, normalized);
      await this.markWebhookProcessed(recordId);
      return { handled: true, collectionId: collection.id };
    }

    if (normalized.resource === 'other') {
      await this.markWebhookProcessed(recordId);
      return { handled: false, reason: 'unsupported payment resource' };
    }

    const payment = await this.findPaymentByProviderReference(normalized.providerReference);
    if (!payment) {
      this.logger.warn(`Payment not found for provider reference ${normalized.providerReference}`);
      return { handled: false, reason: 'payment not found' };
    }

    await this.updatePaymentStatus(payment, normalized);

    await this.markWebhookProcessed(recordId);

    return { handled: true, jobId: payment.id, batchId: payment.batchId };
  }

  /**
   * Inbound webhook idempotency (provider_webhook_events): record every key on
   * first sight, and skip reprocessing once the event has been fully handled.
   */
  private async checkAndRecordIdempotency(
    idempotencyKey: string,
    event: string,
    data: XentriPayWebhookInput['data'],
  ): Promise<{ duplicate: boolean; recordId: string | null }> {
    const existing = await this.prisma.providerWebhookEvent.findUnique({
      where: {
        provider_idempotencyKey: { provider: 'xentry', idempotencyKey },
      },
    });

    if (existing) {
      return { duplicate: Boolean(existing.processedAt), recordId: existing.id };
    }

    try {
      const record = await this.prisma.providerWebhookEvent.create({
        data: {
          provider: 'xentry',
          idempotencyKey,
          eventType: event,
          payload: { event, data } as Prisma.InputJsonValue,
          signatureVerified: true,
        },
      });

      return { duplicate: false, recordId: record.id };
    } catch (error) {
      const known = error instanceof Prisma.PrismaClientKnownRequestError;
      if (known && error.code === 'P2002') {
        // Lost a race with a concurrent delivery of the same event.
        const raced = await this.prisma.providerWebhookEvent.findUnique({
          where: {
            provider_idempotencyKey: { provider: 'xentry', idempotencyKey },
          },
        });

        return { duplicate: Boolean(raced?.processedAt), recordId: raced?.id ?? null };
      }

      throw error;
    }
  }

  private async markWebhookProcessed(recordId: string | null): Promise<void> {
    if (!recordId) {
      return;
    }

    await this.prisma.providerWebhookEvent.update({
      where: { id: recordId },
      data: { processedAt: new Date() },
    });
  }

  private normalizeXentriPayEvent(
    event: string,
    data: XentriPayWebhookInput['data'],
    eventType: string,
    idempotencyKey: string,
    timestamp: string,
  ): NormalizedXentriPayEvent | null {
    let internalEvent: string;
    let internalStatus: string;

    switch (event) {
      case 'COLLECTION_SUCCESSFUL':
        internalEvent = 'payment.succeeded';
        internalStatus = 'SUCCESSFUL';
        break;
      case 'COLLECTION_FAILED':
        internalEvent = 'payment.failed';
        internalStatus = 'FAILED';
        break;
      case 'COLLECTION_CREATED':
        internalEvent = 'payment.initiated';
        internalStatus = 'PENDING';
        break;
      case 'COLLECTION_PENDING':
        internalEvent = 'payment.pending';
        internalStatus = 'PENDING';
        break;
      case 'PAYOUT_SUCCESS':
        internalEvent = 'payout.succeeded';
        internalStatus = 'SUCCESSFUL';
        break;
      case 'PAYOUT_FAILED':
        internalEvent = 'payout.failed';
        internalStatus = 'FAILED';
        break;
      case 'PAYOUT_REJECTED':
        internalEvent = 'payout.rejected';
        internalStatus = 'REJECTED';
        break;
      case 'PAYOUT_CREATED':
        internalEvent = 'payout.initiated';
        internalStatus = 'PENDING';
        break;
      case 'PAYOUT_CONFIRMED':
        internalEvent = 'payout.confirmed';
        internalStatus = 'PROCESSING';
        break;
      case 'PAYOUT_REVERSED':
        internalEvent = 'payout.reversed';
        internalStatus = 'REVERSED';
        break;
      case 'CHECKOUT_SUCCESSFUL':
        internalEvent = 'checkout.succeeded';
        internalStatus = 'SUCCESSFUL';
        break;
      case 'CHECKOUT_FAILED':
        internalEvent = 'checkout.failed';
        internalStatus = 'FAILED';
        break;
      case 'CHECKOUT_CREATED':
        internalEvent = 'checkout.initiated';
        internalStatus = 'PENDING';
        break;
      case 'CHECKOUT_PENDING':
        internalEvent = 'checkout.pending';
        internalStatus = 'PENDING';
        break;
      case 'PAYMENT_REQUEST_COMPLETED':
        internalEvent = 'payment_request.completed';
        internalStatus = 'SUCCESSFUL';
        break;
      case 'PAYMENT_REQUEST_FAILED':
        internalEvent = 'payment_request.failed';
        internalStatus = 'FAILED';
        break;
      case 'PAYMENT_REQUEST_REJECTED':
        internalEvent = 'payment_request.rejected';
        internalStatus = 'REJECTED';
        break;
      default:
        return null;
    }

    return {
      event: internalEvent,
      provider: 'xentripay',
      paymentId: data.reference,
      amount: data.amount,
      currency: data.currency,
      status: internalStatus,
      providerReference: data.reference,
      providerEventId: data.id,
      failureReason: this.readProviderText(data, ['statusMessage', 'reason', 'message']),
      validatedAccountName: this.readProviderText(data, [
        'validatedAccountName',
        'validatedRecipientName',
      ]),
      metadata: {
        xentriPayEvent: event,
        xentriPayEventType: eventType,
        xentriPayBusinessAccountId: data.businessAccountId,
        xentriPayCreatedAt: data.createdAt,
        xentriPayTimestamp: timestamp,
        idempotencyKey,
      },
      resource: event.startsWith('COLLECTION_')
        ? 'collection'
        : event.startsWith('PAYOUT_') || event.startsWith('PAYMENT_REQUEST_')
          ? 'disbursement'
          : 'other',
    };
  }

  private async findCollectionByProviderReference(providerReference: string) {
    return this.prisma.collection.findFirst({
      where: {
        provider: PaymentProvider.XENTRY,
        OR: [{ mtnRef: providerReference }, { id: providerReference }],
      },
      select: { id: true, status: true },
    });
  }

  private async updateCollectionStatus(
    collection: { id: string; status: CollectionStatus },
    event: NormalizedXentriPayEvent,
  ) {
    if (
      collection.status === CollectionStatus.SUCCESS ||
      collection.status === CollectionStatus.FAILED
    ) {
      return;
    }

    const status = this.mapCollectionEventStatus(event.status);
    await this.prisma.collection.updateMany({
      where: {
        id: collection.id,
        status: { in: [CollectionStatus.QUEUED, CollectionStatus.PROCESSING] },
      },
      data: {
        status,
        mtnRef: event.providerReference,
        failReason:
          status === CollectionStatus.FAILED
            ? `XentriPay: collection failed${event.failureReason ? ` (${event.failureReason})` : ''}`
            : null,
      },
    });

    await this.dispatchCollectionWebhook(collection.id);
  }

  private mapCollectionEventStatus(status: string): CollectionStatus {
    if (status === 'SUCCESSFUL') {
      return CollectionStatus.SUCCESS;
    }
    if (status === 'FAILED') {
      return CollectionStatus.FAILED;
    }
    return CollectionStatus.PROCESSING;
  }

  private async findPaymentByProviderReference(providerReference: string) {
    // XentriPay references can be either our customerReference (the job id,
    // with an `-rN` suffix after a name-mismatch resubmission) or the
    // provider-returned internalRef (stored in mtnRef after initiation).
    const job = await this.prisma.disbursementJob.findFirst({
      where: {
        OR: [
          { mtnRef: providerReference },
          { id: providerReference },
          { id: parseJobIdFromCustomerRef(providerReference) },
        ],
      },
      select: { id: true, batchId: true, status: true, nameRetryCount: true, mtnRef: true },
    });

    if (!job) {
      return null;
    }

    // A callback for an earlier attempt must not overwrite the resubmission:
    // only the reference of the attempt currently in flight may settle the job.
    const isCurrentAttempt =
      providerReference === buildCustomerRef(job.id, job.nameRetryCount) ||
      providerReference === job.mtnRef;

    return isCurrentAttempt ? job : null;
  }

  private async updatePaymentStatus(
    payment: { id: string; batchId: string; status: JobStatus },
    event: NormalizedXentriPayEvent,
  ) {
    // Provider callbacks may arrive out of order. Never allow a late pending
    // or conflicting callback to regress an already terminal tenant-visible
    // result.
    if (payment.status === JobStatus.SUCCESS || payment.status === JobStatus.FAILED) {
      return;
    }

    const newStatus = this.mapEventToStatus(event.status);

    if (newStatus === JobStatus.FAILED) {
      const failReason = `XentriPay: ${event.status.toLowerCase()}${event.failureReason ? ` (${event.failureReason})` : ''}`;

      const job = await this.prisma.disbursementJob.findUnique({
        where: { id: payment.id },
        include: {
          batch: { select: { tenantId: true, userPseudoId: true, isWithdraw: true } },
        },
      });

      if (job) {
        const retried = await this.nameMismatchRetry.maybeRetry({
          job: {
            id: job.id,
            batchId: job.batchId,
            phone: job.phone,
            amount: job.amount,
            jobType: job.jobType,
            recipientName: job.recipientName,
            telecomProviderId: job.telecomProviderId,
            nameRetryCount: job.nameRetryCount,
          },
          batch: {
            tenantId: job.batch.tenantId,
            userPseudoId: job.batch.userPseudoId,
            isWithdraw: job.batch.isWithdraw,
          },
          reason: failReason,
          correctedName: event.validatedAccountName,
        });

        if (retried) {
          this.logger.warn(
            `Name mismatch on job ${payment.id} (webhook ${event.status}); resubmitted with the registered name`,
          );
          return;
        }
      }
    }

    await this.prisma.disbursementJob.updateMany({
      where: {
        id: payment.id,
        status: { in: [JobStatus.QUEUED, JobStatus.PROCESSING] },
      },
      data: {
        status: newStatus,
        mtnRef: event.providerReference,
        failReason:
          newStatus === JobStatus.FAILED
            ? `XentriPay: ${event.status.toLowerCase()}${event.failureReason ? ` (${event.failureReason})` : ''}`
            : null,
        ...(newStatus === JobStatus.FAILED && event.validatedAccountName
          ? { validatedRecipientName: event.validatedAccountName }
          : {}),
      },
    });

    await this.dispatchBatchWebhook(payment.batchId);
  }

  private mapEventToStatus(eventStatus: string): JobStatus {
    switch (eventStatus) {
      case 'SUCCESSFUL':
        return JobStatus.SUCCESS;
      case 'FAILED':
      case 'REVERSED':
      case 'REJECTED':
        return JobStatus.FAILED;
      case 'PENDING':
      case 'PROCESSING':
        return JobStatus.PROCESSING;
      default:
        return JobStatus.PROCESSING;
    }
  }

  private readProviderText(
    data: XentriPayWebhookInput['data'],
    fields: string[],
  ): string | undefined {
    for (const field of fields) {
      const value = data[field];
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
    return undefined;
  }

  async dispatchBatchWebhook(batchId: string) {
    const batch = await this.prisma.disbursementBatch.findUnique({
      where: { id: batchId },
      include: {
        tenant: true,
        jobs: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!batch) {
      return { dispatched: false, reason: 'batch not found' };
    }

    // Return the ledger hold of every failed KitovuPay payout (idempotent per job).
    if (batch.jobs.some((job) => job.status === JobStatus.FAILED)) {
      await this.ledger.refundFailedPayouts(batch.id);
    }

    const allTerminal = batch.jobs.every(
      (job) => job.status === JobStatus.SUCCESS || job.status === JobStatus.FAILED,
    );
    if (!allTerminal) {
      return { dispatched: false, reason: 'jobs still processing' };
    }

    const computedStatus = batch.status === BatchStatus.FUNDING_FAILED
      ? BatchStatus.FUNDING_FAILED
      : batch.jobs.some((job) => job.status === JobStatus.FAILED)
        ? BatchStatus.PARTIALLY_FAILED
        : BatchStatus.COMPLETED;

    if (batch.status !== computedStatus) {
      await this.prisma.disbursementBatch.update({
        where: { id: batch.id },
        data: { status: computedStatus },
      });
    }

    const existingLog = await this.prisma.webhookLog.findFirst({
      where: {
        batchId: batch.id,
        status: {
          in: [WebhookStatus.PENDING, WebhookStatus.RETRYING, WebhookStatus.SUCCESS],
        },
      },
    });
    if (existingLog) {
      return { dispatched: false, reason: 'webhook already attempted' };
    }

    if (!batch.tenant.webhookUrl) {
      return { dispatched: false, reason: 'tenant webhook URL not configured' };
    }

    const payload = {
      event: batch.isWithdraw ? 'withdrawal.completed' : 'batch.completed',
      batchId: batch.id,
      tenantId: batch.tenantId,
      userPseudoId: batch.userPseudoId,
      isWithdraw: batch.isWithdraw,
      status: computedStatus,
      totalAmount: batch.totalAmount,
      providerFee: batch.providerFee,
      totalChargedToTenant: batch.totalCharged,
      payoutFeeBearer: batch.payoutFeeBearer,
      ...(batch.autoCollect
        ? {
            autoCollect: true,
            fundingCollectionId: batch.fundingCollectionId,
            fundingAmount: batch.fundingAmount,
            fundingFee: batch.fundingFee,
            collectionFeeBearer: batch.collectionFeeBearer,
          }
        : {}),
      jobs: batch.jobs.map((job) => ({
        jobId: job.id,
        phone: job.phone,
        requestedAmount: job.requestedAmount ?? job.amount,
        amount: job.amount,
        providerFee: job.providerFee,
        type: job.jobType,
        status: job.status,
        mtnRef: job.mtnRef,
        recipientName: job.recipientName,
        validatedRecipientName: job.validatedRecipientName,
        ...jobNameFields(job),
        telecomProviderId: job.telecomProviderId,
        failReason: job.failReason,
      })),
      timestamp: new Date().toISOString(),
    };

    const log = await this.prisma.webhookLog.create({
      data: {
        batchId: batch.id,
        tenantId: batch.tenantId,
        url: batch.tenant.webhookUrl,
        payload,
        status: WebhookStatus.PENDING,
      },
    });

    await this.webhookQueue.add(
      JOB_SEND_WEBHOOK,
      { webhookLogId: log.id },
      {
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 30000,
        },
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 50 },
      },
    );

    return { dispatched: true };
  }

  async dispatchCollectionWebhook(collectionId: string) {
    const collection = await this.prisma.collection.findUnique({
      where: { id: collectionId },
      include: { tenant: true },
    });

    if (!collection) {
      return { dispatched: false, reason: 'collection not found' };
    }
    if (
      collection.status !== CollectionStatus.SUCCESS &&
      collection.status !== CollectionStatus.FAILED
    ) {
      return { dispatched: false, reason: 'collection still processing' };
    }

    // Ledger credit and, for an autoCollect funding collection, the next batch step.
    const funding = await this.funding.onCollectionSettled(collection.id);
    if (funding.dispatchBatchId) {
      await this.dispatchBatchWebhook(funding.dispatchBatchId);
    }
    if (funding.isFundingCollection) {
      // The tenant follows the batch (batch.completed webhook), not this collection.
      return { dispatched: false, reason: 'funding collection reported through its batch' };
    }

    const existingLog = await this.prisma.webhookLog.findFirst({
      where: {
        collectionId,
        status: { in: [WebhookStatus.PENDING, WebhookStatus.RETRYING, WebhookStatus.SUCCESS] },
      },
    });
    if (existingLog) {
      return { dispatched: false, reason: 'webhook already attempted' };
    }
    if (!collection.tenant.webhookUrl) {
      return { dispatched: false, reason: 'tenant webhook URL not configured' };
    }

    const payload = {
      event: 'collection.completed',
      collectionId: collection.id,
      tenantId: collection.tenantId,
      userPseudoId: collection.userPseudoId,
      phone: collection.phone,
      amount: collection.amount,
      status: collection.status,
      provider: collection.provider.toLowerCase(),
      providerRef: collection.mtnRef,
      failReason: collection.failReason,
      timestamp: new Date().toISOString(),
    };

    const log = await this.prisma.webhookLog.create({
      data: {
        collectionId,
        tenantId: collection.tenantId,
        url: collection.tenant.webhookUrl,
        payload,
        status: WebhookStatus.PENDING,
      },
    });

    await this.webhookQueue.add(
      JOB_SEND_WEBHOOK,
      { webhookLogId: log.id },
      {
        attempts: 5,
        backoff: { type: 'exponential', delay: 30000 },
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 50 },
      },
    );

    return { dispatched: true };
  }

  async processWebhookDelivery(
    webhookLogId: string,
    currentAttempt: number,
    maxAttempts: number,
  ): Promise<boolean> {
    const log = await this.prisma.webhookLog.findUnique({
      where: { id: webhookLogId },
    });

    if (!log) {
      return false;
    }

    const now = new Date();

    try {
      const response = await fetch(log.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(log.payload),
      });

      if (!response.ok) {
        throw new Error(`Webhook returned ${response.status}`);
      }

      await this.prisma.webhookLog.update({
        where: { id: log.id },
        data: {
          status: WebhookStatus.SUCCESS,
          attempts: currentAttempt,
          lastAttemptAt: now,
        },
      });

      this.logger.log(`Delivered webhook ${log.id} to ${log.url}`);
      return false;
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Unknown webhook delivery error';
      const exhausted = currentAttempt >= maxAttempts;

      await this.prisma.webhookLog.update({
        where: { id: log.id },
        data: {
          status: exhausted ? WebhookStatus.FAILED : WebhookStatus.RETRYING,
          attempts: currentAttempt,
          lastAttemptAt: now,
        },
      });

      this.logger.warn(
        `Failed webhook ${log.id} attempt ${currentAttempt}/${maxAttempts}: ${reason}`,
      );

      return !exhausted;
    }
  }

  private normalizeCallbackStatus(status?: string): JobStatus {
    const normalized = status?.trim().toUpperCase();
    if (normalized && normalized !== 'SUCCESS' && normalized !== 'SUCCESSFUL') {
      this.logger.warn(`Ignoring non-success callback status '${normalized}' and using SUCCESS in mock mode`);
    }

    return JobStatus.SUCCESS;
  }
}
