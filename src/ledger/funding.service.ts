import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { BatchStatus, CollectionStatus, JobStatus, WalletTransferStatus } from '@prisma/client';
import { Queue } from 'bullmq';
import type { DisbursementQueueJob } from '../disbursement/disbursement-queue.types';
import { PrismaService } from '../prisma/prisma.service';
import { DISBURSEMENT_QUEUE, JOB_FUND_BATCH, JOB_PROCESS_TRANSFER } from '../queue/queue.module';
import { LedgerService } from './ledger.service';

export type FundBatchJob = { batchId: string };

/** What the caller (webhook service / processor) must do after a funding step. */
export type FundingOutcome = {
  /** Batch whose tenant webhook should be (re)evaluated. */
  dispatchBatchId?: string;
  /** The collection funds a batch; the tenant hears about it through the batch, not a collection webhook. */
  isFundingCollection: boolean;
};

const QUEUE_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential' as const, delay: 2000 },
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 50 },
};

@Injectable()
export class FundingService {
  private readonly logger = new Logger(FundingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    @InjectQueue(DISBURSEMENT_QUEUE) private readonly disbursementQueue: Queue,
  ) {}

  /**
   * Called whenever a collection reaches a terminal status. Credits the ledger
   * and, for an autoCollect funding collection, moves its batch forward.
   */
  async onCollectionSettled(collectionId: string): Promise<FundingOutcome> {
    const collection = await this.prisma.collection.findUnique({
      where: { id: collectionId },
      select: { status: true, fundsBatch: { select: { id: true, status: true } } },
    });
    if (!collection) return { isFundingCollection: false };

    if (collection.status === CollectionStatus.SUCCESS) {
      await this.ledger.creditCollection(collectionId);
    }
    const batch = collection.fundsBatch;
    if (!batch) return { isFundingCollection: false };

    if (collection.status === CollectionStatus.SUCCESS && batch.status === BatchStatus.AWAITING_FUNDING) {
      await this.disbursementQueue.add(JOB_FUND_BATCH, { batchId: batch.id } satisfies FundBatchJob, {
        ...QUEUE_OPTIONS,
        jobId: `fund-${batch.id}`,
      });
      return { isFundingCollection: true };
    }
    if (collection.status === CollectionStatus.FAILED && batch.status === BatchStatus.AWAITING_FUNDING) {
      await this.failBatchFunding(batch.id, 'Funding collection failed or was not approved by the payer');
      return { isFundingCollection: true, dispatchBatchId: batch.id };
    }
    return { isFundingCollection: true };
  }

  /**
   * Second half of autoCollect: the funding money is in the tenant's COLLECTION
   * account. Move it to DISBURSEMENT, hold every payout, then queue them.
   */
  async fundBatch(batchId: string): Promise<FundingOutcome> {
    const batch = await this.prisma.disbursementBatch.findUnique({ where: { id: batchId } });
    if (!batch || batch.status !== BatchStatus.AWAITING_FUNDING || !batch.payoutFeeBearer) {
      return { isFundingCollection: false };
    }

    const transfer = await this.ledger.walletTransfer({
      ownerKey: batch.tenantId,
      amount: batch.totalCharged,
      reference: `batch:${batch.id}`,
      narration: `Funding payout batch ${batch.id}`,
    });

    if (transfer.status === WalletTransferStatus.FAILED) {
      await this.failBatchFunding(
        batch.id,
        `Wallet transfer to disbursement was refused (${transfer.error ?? 'unknown reason'}); the collected money stays in the tenant collection balance`,
      );
      return { isFundingCollection: false, dispatchBatchId: batch.id };
    }
    if (transfer.status !== WalletTransferStatus.COMPLETED) {
      await this.prisma.disbursementBatch.updateMany({
        where: { id: batch.id, status: BatchStatus.AWAITING_FUNDING },
        data: { status: BatchStatus.FUNDING_ON_HOLD },
      });
      this.logger.error(`Batch ${batch.id} on hold: wallet transfer ${transfer.transferId} outcome unknown`);
      return { isFundingCollection: false };
    }

    const queued = await this.holdAndActivate(batch.id, batch.tenantId, BatchStatus.AWAITING_FUNDING);
    if (queued) await this.enqueuePayouts(batch.id);
    return { isFundingCollection: false };
  }

  /** Admin resolved an on-hold funding transfer. */
  async resumeOnHoldBatch(batchId: string): Promise<FundingOutcome> {
    const moved = await this.prisma.disbursementBatch.updateMany({
      where: { id: batchId, status: BatchStatus.FUNDING_ON_HOLD },
      data: { status: BatchStatus.AWAITING_FUNDING },
    });
    if (moved.count === 0) return { isFundingCollection: false };
    return this.fundBatch(batchId);
  }

  /**
   * Holds every payout's cost in the ledger and switches the batch to
   * PROCESSING in one transaction. Returns false if the batch was not in
   * `fromStatus` (another worker got there first).
   */
  async holdAndActivate(batchId: string, tenantId: string, fromStatus: BatchStatus): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.disbursementBatch.updateMany({
        where: { id: batchId, status: fromStatus },
        data: { status: BatchStatus.PROCESSING },
      });
      if (claimed.count === 0) return false;
      const batch = await tx.disbursementBatch.findUniqueOrThrow({
        where: { id: batchId },
        include: { jobs: { where: { status: JobStatus.QUEUED } } },
      });
      for (const job of batch.jobs) {
        await this.ledger.post(job.id, this.ledger.payoutHoldLegs(tenantId, batch.payoutFeeBearer!, job), tx);
      }
      return true;
    }, { timeout: 30_000 });
  }

  async enqueuePayouts(batchId: string): Promise<number> {
    const batch = await this.prisma.disbursementBatch.findUniqueOrThrow({
      where: { id: batchId },
      include: { jobs: { where: { status: JobStatus.QUEUED } } },
    });
    await Promise.all(
      batch.jobs.map((job) =>
        this.disbursementQueue.add(
          JOB_PROCESS_TRANSFER,
          {
            jobId: job.id,
            batchId: batch.id,
            tenantId: batch.tenantId,
            userPseudoId: batch.userPseudoId,
            phone: job.phone,
            amount: job.amount,
            jobType: job.jobType,
            ...(batch.isWithdraw ? { isWithdraw: true } : {}),
            ...(job.recipientName ? { recipientName: job.recipientName } : {}),
            ...(job.telecomProviderId ? { telecomProviderId: job.telecomProviderId } : {}),
          } satisfies DisbursementQueueJob,
          QUEUE_OPTIONS,
        ),
      ),
    );
    return batch.jobs.length;
  }

  private async failBatchFunding(batchId: string, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      const moved = await tx.disbursementBatch.updateMany({
        where: { id: batchId, status: { in: [BatchStatus.AWAITING_FUNDING, BatchStatus.FUNDING_ON_HOLD] } },
        data: { status: BatchStatus.FUNDING_FAILED },
      });
      if (moved.count === 0) return;
      await tx.disbursementJob.updateMany({
        where: { batchId, status: JobStatus.QUEUED },
        data: { status: JobStatus.FAILED, failReason: reason },
      });
    });
  }

  /** Admin marked an on-hold funding transfer as failed. */
  async failOnHoldBatch(batchId: string, reason: string): Promise<FundingOutcome> {
    await this.failBatchFunding(batchId, reason);
    return { isFundingCollection: false, dispatchBatchId: batchId };
  }
}
