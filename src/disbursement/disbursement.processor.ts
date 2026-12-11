import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { randomInt } from 'crypto';
import { Job, Queue } from 'bullmq';
import { JobStatus, PaymentProvider as PrismaPaymentProvider } from '@prisma/client';
import { PaymentProviderService } from '../payment/payment-provider.service';
import { XentryPayHelper } from '../payment/xentry-pay/xentry-pay.helper';
import { KitovuPayHelper } from '../payment/kitovupay/kitovupay.helper';
import { fromPrismaPaymentProvider } from '../payment/payment-provider.mapper';
import { PaymentProviderName } from '../payment/payment-provider.types';
import { KitovuPayNameMismatchError } from '../payment/kitovupay/kitovupay.provider';
import { buildCustomerRef } from '../payment/xentry-pay/customer-ref';
import {
  DISBURSEMENT_QUEUE,
  JOB_CHECK_PAYOUT_STATUS,
  JOB_FUND_BATCH,
  JOB_PROCESS_TRANSFER,
} from '../queue/queue.module';
import { FundBatchJob, FundingService } from '../ledger/funding.service';
import { PrismaService } from '../prisma/prisma.service';
import { WebhookService } from '../webhook/webhook.service';
import { NameMismatchRetryService } from './name-mismatch-retry.service';
import type {
  CheckPayoutStatusQueueJob,
  DisbursementQueueJob,
} from './disbursement-queue.types';

export type { CheckPayoutStatusQueueJob, DisbursementQueueJob };


/** Delay before the first status poll after a provider accepted a pending payout. */
const FIRST_POLL_DELAY_MS = 30_000;
/** Cap for the exponential poll backoff (30 minutes between checks). */
const MAX_POLL_DELAY_MS = 30 * 60_000;
/** A payout that never reaches a terminal status fails after this window. */
const STATUS_POLL_DEADLINE_MS = 24 * 60 * 60 * 1000;

@Injectable()
@Processor(DISBURSEMENT_QUEUE)
export class DisbursementProcessor extends WorkerHost {
  private readonly logger = new Logger(DisbursementProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentProviders: PaymentProviderService,
    private readonly xentryHelper: XentryPayHelper,
    private readonly kitovuHelper: KitovuPayHelper,
    private readonly webhookService: WebhookService,
    @InjectQueue(DISBURSEMENT_QUEUE) private readonly disbursementQueue: Queue,
    private readonly nameMismatchRetry: NameMismatchRetryService,
    private readonly funding: FundingService,
  ) {
    super();
  }

  async process(job: Job<DisbursementQueueJob | CheckPayoutStatusQueueJob | FundBatchJob>): Promise<void> {
    if (job.name === JOB_FUND_BATCH) {
      // autoCollect: the funding collection succeeded; move it to the
      // disbursement wallet, hold the payouts and queue them.
      const outcome = await this.funding.fundBatch((job as Job<FundBatchJob>).data.batchId);
      if (outcome.dispatchBatchId) {
        await this.webhookService.dispatchBatchWebhook(outcome.dispatchBatchId);
      }
      return;
    }

    if (job.name === JOB_PROCESS_TRANSFER) {
      await this.handleTransfer((job as Job<DisbursementQueueJob>).data);
      return;
    }

    if (job.name === JOB_CHECK_PAYOUT_STATUS) {
      await this.handleStatusPoll((job as Job<CheckPayoutStatusQueueJob>).data);
      return;
    }
  }

  private async handleTransfer(payload: DisbursementQueueJob): Promise<void> {
    const retryCount = payload.nameRetryCount ?? 0;

    const claimed = await this.prisma.disbursementJob.updateMany({
      where: { id: payload.jobId, status: JobStatus.QUEUED, nameRetryCount: retryCount },
      data: {
        status: JobStatus.PROCESSING,
        failReason: null,
        validatedRecipientName: null,
      },
    });

    // BullMQ delivery is at-least-once. A retry/duplicate must not initiate a
    // second payout or regress a job already resolved by a provider callback.
    // nameRetryCount keeps a stale delivery from the previous attempt out.
    if (claimed.count === 0) {
      return;
    }

    try {
      const storedJob = await this.prisma.disbursementJob.findUnique({
        where: { id: payload.jobId },
        select: { kitovuExternalId: true, batch: { select: { provider: true } } },
      });
      const isKitovu = storedJob && fromPrismaPaymentProvider(storedJob.batch.provider) === PaymentProviderName.KITOVUPAY;
      const providerExternalId = isKitovu
        ? await this.ensureKitovuExternalId(payload.jobId, storedJob.kitovuExternalId)
        : undefined;
      const transferInput = {
          externalId: buildCustomerRef(payload.jobId, retryCount),
          phone: payload.phone,
          amount: payload.amount,
          tenantId: payload.tenantId,
          recipientName: payload.recipientName,
          providerCode: payload.telecomProviderId,
          ...(providerExternalId ? { providerExternalId } : {}),
        };
      const transfer = isKitovu
        ? await this.paymentProviders.transferWithProvider(PaymentProviderName.KITOVUPAY, transferInput)
        : await this.paymentProviders.transfer(
            transferInput,
            payload.isWithdraw ? 'withdraw' : 'disbursement',
          );

      const terminalStatus = transfer.pending ? JobStatus.PROCESSING : JobStatus.SUCCESS;

      await this.prisma.disbursementJob.updateMany({
        where: {
          id: payload.jobId,
          status: { in: [JobStatus.QUEUED, JobStatus.PROCESSING] },
        },
        data: {
          status: terminalStatus,
          mtnRef: transfer.referenceId,
          failReason: null,
          // KitovuPay: keep the tenant's name and expose the verified wallet name
          // separately. Xentry: existing behaviour adopts its validated name.
          ...(transfer.validatedAccountName
            ? transfer.provider === PaymentProviderName.KITOVUPAY
              ? { validatedRecipientName: transfer.validatedAccountName }
              : { recipientName: transfer.validatedAccountName }
            : {}),
        },
      });

      if (transfer.pending) {
        await this.scheduleStatusPoll(payload, 0);
        this.logger.log(
          `Job ${payload.jobId} accepted by provider, awaiting final status (poll scheduled)`,
        );
      } else {
        this.logger.log(
          `Processed ${payload.jobType} job ${payload.jobId} for batch ${payload.batchId}`,
        );
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Unknown transfer error';

      const retried = await this.nameMismatchRetry.maybeRetry({
        job: {
          id: payload.jobId,
          batchId: payload.batchId,
          phone: payload.phone,
          amount: payload.amount,
          jobType: payload.jobType,
          recipientName: payload.recipientName ?? null,
          telecomProviderId: payload.telecomProviderId ?? null,
          nameRetryCount: retryCount,
        },
        batch: {
          tenantId: payload.tenantId,
          userPseudoId: payload.userPseudoId,
          isWithdraw: Boolean(payload.isWithdraw),
        },
        reason,
      });

      if (retried) {
        this.logger.warn(
          `Name mismatch on ${payload.jobType} job ${payload.jobId}; resubmitted with the registered name`,
        );
        return;
      }

      await this.prisma.disbursementJob.updateMany({
        where: {
          id: payload.jobId,
          status: { in: [JobStatus.QUEUED, JobStatus.PROCESSING] },
        },
        data: {
          status: JobStatus.FAILED,
          failReason: reason,
          validatedRecipientName:
            error instanceof KitovuPayNameMismatchError
              ? error.registeredName
              : this.extractValidatedRecipientName(reason),
        },
      });

      this.logger.error(
        `Failed ${payload.jobType} job ${payload.jobId} for batch ${payload.batchId}: ${reason}`,
      );
    }

    await this.webhookService.dispatchBatchWebhook(payload.batchId);
  }

  /**
   * Status-poll fallback: a missed provider webhook must not leave the job in
   * PROCESSING forever. Polls provider status with exponential backoff until a
   * terminal status arrives or the 24h deadline fails the job.
   */
  private async handleStatusPoll(payload: CheckPayoutStatusQueueJob): Promise<void> {
    const { jobId, batchId, attempt } = payload;

    const job = await this.prisma.disbursementJob.findUnique({
      where: { id: jobId },
      include: {
        batch: { select: { provider: true, tenantId: true, userPseudoId: true, isWithdraw: true } },
      },
    });

    if (!job) {
      return;
    }

    // Terminal results are final; a QUEUED job has its own transfer in flight
    // (including a name-mismatch resubmission) and must not be polled yet.
    if (job.status !== JobStatus.PROCESSING) {
      return;
    }

    const deadline = job.createdAt.getTime() + STATUS_POLL_DEADLINE_MS;

    if (Date.now() >= deadline) {
      await this.prisma.disbursementJob.updateMany({
        where: {
          id: job.id,
          status: { in: [JobStatus.QUEUED, JobStatus.PROCESSING] },
        },
        data: {
          status: JobStatus.FAILED,
          failReason: `Provider status not confirmed within 24 hours (providerRef: ${job.mtnRef ?? 'none'})`,
        },
      });

      this.logger.warn(
        `Poll deadline reached for job ${jobId}; marked FAILED (providerRef: ${job.mtnRef ?? 'none'})`,
      );

      await this.webhookService.dispatchBatchWebhook(batchId);
      return;
    }

    const isXentry = job.batch.provider === PrismaPaymentProvider.XENTRY;

    if (job.batch.provider === PrismaPaymentProvider.KITOVUPAY) {
      try {
        const externalId = job.kitovuExternalId;
        if (!externalId) throw new Error('KitovuPay externalId is missing from the disbursement job');
        const status = await this.kitovuHelper.checkStatus(externalId);
        const mapped = this.mapKitovuStatus(status.status);
        if (mapped === JobStatus.SUCCESS || mapped === JobStatus.FAILED) {
          await this.prisma.disbursementJob.updateMany({
            where: { id: job.id, status: JobStatus.PROCESSING },
            data: {
              status: mapped,
              // Keep KitovuPay's transactionId stored at initiation; the status API only
              // echoes back our own externalId, which is already in kitovuExternalId.
              mtnRef: job.mtnRef || status.reference_id,
              failReason: mapped === JobStatus.FAILED ? `KitovuPay: ${status.reason || status.status}` : null,
            },
          });
          await this.webhookService.dispatchBatchWebhook(batchId);
          return;
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Unknown KitovuPay status error';
        this.logger.warn(`KitovuPay status poll failed for job ${jobId}: ${reason}`);
      }
      await this.scheduleStatusPoll(payload, attempt + 1, deadline);
      return;
    }

    if (isXentry) {
      try {
        // XentriPay's check-status endpoint expects the customerReference sent
        // at initiation. That value is our job ID (plus an attempt suffix after
        // a name-mismatch resubmission), not XentriPay's internalRef in mtnRef.
        const status = await this.xentryHelper.checkPayoutStatus(
          buildCustomerRef(job.id, job.nameRetryCount),
        );
        const mapped = this.mapProviderStatus(status.status);

        if (mapped === JobStatus.SUCCESS || mapped === JobStatus.FAILED) {
          const validatedName = status.validatedAccountName?.trim();
          const failureReason =
            mapped === JobStatus.FAILED
              ? this.buildXentryFailureReason(status)
              : null;

          if (failureReason) {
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
              reason: failureReason,
              correctedName: validatedName,
            });

            if (retried) {
              this.logger.warn(
                `Name mismatch on job ${jobId} (status ${status.status}); resubmitted with the registered name`,
              );
              return;
            }
          }

          await this.prisma.disbursementJob.updateMany({
            where: {
              id: job.id,
              status: { in: [JobStatus.QUEUED, JobStatus.PROCESSING] },
            },
            data: {
              status: mapped,
              mtnRef: status.internalRef || job.mtnRef,
              failReason: failureReason,
              ...(failureReason
                ? {
                    validatedRecipientName:
                      validatedName || this.extractValidatedRecipientName(failureReason),
                  }
                : {}),
              ...(validatedName ? { recipientName: validatedName } : {}),
            },
          });

          this.logger.log(`Job ${jobId} status resolved via poll: ${status.status}`);
          await this.webhookService.dispatchBatchWebhook(batchId);
          return;
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Unknown status poll error';
        this.logger.warn(`Status poll failed for job ${jobId}: ${reason}`);
      }
    }

    await this.scheduleStatusPoll(payload, attempt + 1, deadline);
  }

  /**
   * Parses Xentry's name-mismatch rejection ("Correct Registered name is : X")
   * out of a failure message so tenants receive the expected name structured
   * instead of scraping failReason. Returns null when the message is unrelated.
   */
  private extractValidatedRecipientName(reason: string): string | null {
    return this.nameMismatchRetry.extractValidatedName(reason);
  }

  private buildXentryFailureReason(status: {
    status: string;
    statusMessage?: string;
    reason?: string;
    message?: string;
  }): string {
    const providerReason = status.statusMessage || status.reason || status.message;
    return `XentriPay: payout ${status.status.toLowerCase()}${providerReason ? ` (${providerReason})` : ''}`;
  }

  private async scheduleStatusPoll(
    payload: CheckPayoutStatusQueueJob | DisbursementQueueJob,
    attempt: number,
    deadline?: number,
  ): Promise<void> {
    const jobId = payload.jobId;
    const batchId = payload.batchId;

    let delay = Math.min(FIRST_POLL_DELAY_MS * 2 ** attempt, MAX_POLL_DELAY_MS);

    if (deadline) {
      delay = Math.min(delay, Math.max(deadline - Date.now(), 1000));
    }

    await this.disbursementQueue.add(
      JOB_CHECK_PAYOUT_STATUS,
      { jobId, batchId, attempt } satisfies CheckPayoutStatusQueueJob,
      {
        delay,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 50 },
      },
    );
  }

  private mapProviderStatus(status: string): JobStatus {
    switch (status) {
      case 'SUCCESSFUL':
      case 'COMPLETED':
        return JobStatus.SUCCESS;
      case 'FAILED':
      case 'REVERSED':
      case 'REJECTED':
        return JobStatus.FAILED;
      case 'PROCESSING':
        return JobStatus.PROCESSING;
      default:
        return JobStatus.QUEUED;
    }
  }

  private mapKitovuStatus(status: string): JobStatus {
    switch (status.toUpperCase()) {
      case 'APPROVED':
      case 'SUCCESSFUL':
      case 'COMPLETED':
      case 'SUCCESS':
        return JobStatus.SUCCESS;
      case 'REJECTED':
      case 'FAILED':
      case 'CANCELLED':
        return JobStatus.FAILED;
      default:
        return JobStatus.PROCESSING;
    }
  }

  private async ensureKitovuExternalId(jobId: string, existing: string | null): Promise<string> {
    if (existing) return existing;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const candidate = randomInt(1_000_000, 10_000_000).toString();
      try {
        const claimed = await this.prisma.disbursementJob.updateMany({
          where: { id: jobId, kitovuExternalId: null },
          data: { kitovuExternalId: candidate },
        });
        if (claimed.count === 1) return candidate;
        const current = await this.prisma.disbursementJob.findUnique({
          where: { id: jobId }, select: { kitovuExternalId: true },
        });
        if (current?.kitovuExternalId) return current.kitovuExternalId;
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'P2002') throw error;
      }
    }
    throw new Error('Could not allocate a unique seven-digit KitovuPay externalId');
  }
}
