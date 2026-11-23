import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { BatchStatus, JobStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { DISBURSEMENT_QUEUE, JOB_PROCESS_TRANSFER } from '../queue/queue.module';
import { DisbursementQueueJob } from './disbursement-queue.types';

/**
 * XentriPay rejects a payout whose submitted name differs from the wallet's
 * registered name and returns the registered name in the failure text, e.g.
 * `Correct Registered name is : Sincere Aime Margot ABIREBEYE ABAYO`.
 */
const NAME_MISMATCH_PATTERN = /correct registered name is\s*:\s*([^)]+)/i;

export type RetryJobContext = {
  id: string;
  batchId: string;
  phone: string;
  amount: number;
  jobType: 'PAYOUT' | 'CHARGE';
  recipientName: string | null;
  telecomProviderId: string | null;
  nameRetryCount: number;
};

export type RetryBatchContext = {
  tenantId: string;
  userPseudoId: string;
  isWithdraw: boolean;
};

/**
 * Detects provider name-mismatch rejections and resubmits the payout once with
 * the provider-validated registered name. The retry is claimed atomically on
 * disbursement_jobs.nameRetryCount, so a duplicate queue delivery or a late
 * provider callback can never start a second resubmission for the same job.
 */
@Injectable()
export class NameMismatchRetryService {
  private readonly logger = new Logger(NameMismatchRetryService.name);

  /** Two automatic resubmissions; any further mismatch is terminal for the job. */
  static readonly MAX_RETRIES = 2;

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(DISBURSEMENT_QUEUE) private readonly disbursementQueue: Queue,
  ) {}

  isNameMismatch(reason: string | null | undefined): boolean {
    return typeof reason === 'string' && NAME_MISMATCH_PATTERN.test(reason);
  }

  /** Returns the registered wallet name from a mismatch rejection, else null. */
  extractValidatedName(reason: string | null | undefined): string | null {
    if (typeof reason !== 'string') {
      return null;
    }
    const name = NAME_MISMATCH_PATTERN.exec(reason)?.[1]?.trim();
    return name ? name : null;
  }

  /**
   * Resubmits the job with the registered name when the failure is a
   * name-mismatch rejection and no retry has been used yet. Returns true when
   * the retry was claimed (the caller must then treat the job as queued again
   * instead of writing a terminal FAILED status).
   */
  async maybeRetry(input: {
    job: RetryJobContext;
    batch: RetryBatchContext;
    reason: string | null | undefined;
    /** Provider-reported registered name — overrides the parsed failure text. */
    correctedName?: string | null;
  }): Promise<boolean> {
    const { job, batch, reason } = input;

    if (job.nameRetryCount >= NameMismatchRetryService.MAX_RETRIES) {
      return false;
    }
    if (!this.isNameMismatch(reason)) {
      return false;
    }

    const correctedName = (input.correctedName?.trim() || this.extractValidatedName(reason)) as string;
    if (!correctedName || correctedName === job.recipientName) {
      // Nothing to correct: either no registered name was returned or the job
      // already carries it (a second identical rejection must stay terminal).
      return false;
    }

    const nextRetryCount = job.nameRetryCount + 1;
    const claimed = await this.prisma.disbursementJob.updateMany({
      where: {
        id: job.id,
        nameRetryCount: job.nameRetryCount,
        status: { in: [JobStatus.QUEUED, JobStatus.PROCESSING, JobStatus.FAILED] },
      },
      data: {
        status: JobStatus.QUEUED,
        recipientName: correctedName,
        validatedRecipientName: correctedName,
        failReason: null,
        mtnRef: null,
        kitovuExternalId: null,
        nameRetryCount: nextRetryCount,
      },
    });

    if (claimed.count === 0) {
      return false;
    }

    // A terminal batch status (set by an earlier webhook dispatch) must go back
    // to PROCESSING so tenants keep polling the retried job.
    await this.prisma.disbursementBatch.updateMany({
      where: {
        id: job.batchId,
        status: { in: [BatchStatus.COMPLETED, BatchStatus.PARTIALLY_FAILED] },
      },
      data: { status: BatchStatus.PROCESSING },
    });

    const queuedJob: DisbursementQueueJob = {
      jobId: job.id,
      batchId: job.batchId,
      tenantId: batch.tenantId,
      userPseudoId: batch.userPseudoId,
      phone: job.phone,
      amount: job.amount,
      jobType: job.jobType,
      isWithdraw: batch.isWithdraw,
      recipientName: correctedName,
      nameRetryCount: nextRetryCount,
      ...(job.telecomProviderId ? { telecomProviderId: job.telecomProviderId } : {}),
    };

    await this.disbursementQueue.add(JOB_PROCESS_TRANSFER, queuedJob, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 50 },
    });

    this.logger.log(
      `Job ${job.id} name mismatch corrected (attempt ${nextRetryCount}): ` +
        `"${job.recipientName}" -> "${correctedName}"`,
    );

    return true;
  }
}
