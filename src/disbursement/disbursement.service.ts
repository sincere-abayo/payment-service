import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import {
  BatchStatus,
  CollectionFeeBearer,
  CollectionStatus,
  JobType,
  JobStatus,
  PaymentProvider as PrismaPaymentProvider,
  PayoutFeeBearer,
  Prisma,
  WalletTransferStatus,
} from '@prisma/client';
import {
  COLLECTION_QUEUE,
  DISBURSEMENT_QUEUE,
  JOB_PROCESS_COLLECTION,
  JOB_PROCESS_TRANSFER,
} from '../queue/queue.module';
import { FundingService } from '../ledger/funding.service';
import { fundingQuote, KitovuFees, payoutLine, PayoutLine } from '../ledger/fees';
import { LedgerService, PLATFORM_OWNER } from '../ledger/ledger.service';
import { PaymentProviderService } from '../payment/payment-provider.service';
import { PaymentProviderName } from '../payment/payment-provider.types';
import { toPrismaPaymentProvider } from '../payment/payment-provider.mapper';
import { resolveTelecomProviderId } from '../payment/telecom-provider';
import { PrismaService } from '../prisma/prisma.service';
import { jobNameFields } from './job-names';

type RecipientInput = {
  phone: string;
  amount: number;
  /** Optional registered account name; Xentry returns the provider-validated name. */
  name?: string;
  /** Optional provider telecom code (63510 MTN, 63514 Airtel); resolved from the phone prefix when omitted. */
  telecomProviderId?: string;
};

type InitiateDisbursementPayload = {
  apiKey?: string;
  idempotencyKey?: string;
  userPseudoId?: string;
  /** Ignored: payouts are funded from the provider wallet. */
  senderPhone?: string;
  totalAmount?: number;
  /** No longer supported; any value other than 0 is rejected. */
  totalCharges?: number;
  /** No longer supported; rejected when sent. */
  chargeReceiver?: string;
  /** No longer used; ignored. */
  chargeReceiverName?: string;
  recipients?: RecipientInput[];
  /** KitovuPay: true = collect from fundingPhone first, then pay out. Default false = pay from the tenant balance. */
  autoCollect?: boolean;
  fundingPhone?: string;
  /** Name shown on the funding collection; defaults to userPseudoId. */
  fundingName?: string;
  /** Who pays the 400 RWF per-payout fee. Default RECIPIENT. */
  payoutFeeBearer?: string;
  /** autoCollect: who pays the collection fee. Default PAYER. */
  collectionFeeBearer?: string;
};

type LedgerPlan = {
  payoutFeeBearer: PayoutFeeBearer;
  fees: KitovuFees;
  lines: Array<PayoutLine & { recipient: RecipientInput }>;
  /** Debited from the tenant DISBURSEMENT account. */
  tenantNeed: number;
  /** Debited from the platform DISBURSEMENT account (PLATFORM bearer). */
  platformNeed: number;
  totalProviderFee: number;
};

type InitiateWithdrawPayload = {
  apiKey?: string;
  idempotencyKey?: string;
  userPseudoId?: string;
  phone?: string;
  amount?: number;
  /** Xentry validates this against the recipient wallet during its OTP flow. */
  name?: string;
  /** Xentry telecom ID; resolved from the phone prefix when omitted (63510 MTN, 63514 Airtel). */
  telecomProviderId?: string;
  /** KitovuPay: who pays the 400 RWF payout fee. Default RECIPIENT. */
  payoutFeeBearer?: string;
};

@Injectable()
export class DisbursementService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentProviders: PaymentProviderService,
    @InjectQueue(DISBURSEMENT_QUEUE) private readonly disbursementQueue: Queue,
    @InjectQueue(COLLECTION_QUEUE) private readonly collectionQueue: Queue,
    private readonly ledger: LedgerService,
    private readonly funding: FundingService,
  ) {}

  async initiateBatch(tenantId: string | undefined, payload: InitiateDisbursementPayload) {
    if (!tenantId) {
      throw new BadRequestException('Tenant context could not be resolved');
    }

    const idempotencyKey = this.requireString(payload.idempotencyKey, 'idempotencyKey');
    const userPseudoId = this.requireString(payload.userPseudoId, 'userPseudoId');
    // Every payout is a recipient funded from the provider wallet. senderPhone is
    // accepted and ignored for older integrations; separate charge jobs are gone,
    // so a fee must be sent as an ordinary recipient.
    if (
      (payload.totalCharges != null && payload.totalCharges !== 0) ||
      (payload.chargeReceiver != null && payload.chargeReceiver !== '')
    ) {
      throw new BadRequestException(
        'totalCharges/chargeReceiver are no longer supported: add the fee receiver as an entry in recipients',
      );
    }

    const totalAmount = this.requirePositiveInteger(payload.totalAmount, 'totalAmount');
    const recipients = this.requireRecipients(payload.recipients);

    const recipientTotal = recipients.reduce((sum, recipient) => sum + recipient.amount, 0);
    if (recipientTotal !== totalAmount) {
      throw new BadRequestException(
        `totalAmount (${totalAmount}) must equal sum of recipient amounts (${recipientTotal})`,
      );
    }

    const existing = await this.prisma.disbursementBatch.findUnique({
      where: {
        tenantId_idempotencyKey: {
          tenantId,
          idempotencyKey,
        },
      },
      include: {
        jobs: {
          select: { id: true },
        },
      },
    });

    if (existing) {
      if (existing.isWithdraw) {
        throw new BadRequestException('idempotencyKey is already used by a withdrawal batch');
      }
      return {
        batchId: existing.id,
        status: existing.status,
        provider: existing.provider.toLowerCase(),
        jobCount: existing.jobs.length,
        message: `Idempotent replay: returning existing batch ${existing.id}.`,
      };
    }

    const providerName = await this.paymentProviders.assertProviderConfigured(
      'disbursement',
      tenantId,
    );

    // KitovuPay payouts are funded from the tenant's ledger balance or an
    // autoCollect funding collection; other providers keep the old behaviour.
    if (providerName === PaymentProviderName.KITOVUPAY) {
      return this.initiateLedgerBatch(tenantId, idempotencyKey, userPseudoId, totalAmount, recipients, payload);
    }
    if (payload.autoCollect === true) {
      throw new BadRequestException('autoCollect is only available when disbursements are routed to KitovuPay');
    }

    // Xentry validates wallet account names during payout initiation. Reject a
    // nameless request before it creates queued jobs that Xentry would reject.
    // KitovuPay looks up the registered wallet name itself, so names are optional.
    if (providerName === PaymentProviderName.XENTRY) {
      const providerLabel = 'Xentry';
      recipients.forEach((recipient, index) => {
        if (!recipient.name) {
          throw new BadRequestException(
            `recipients[${index}].name is required for ${providerLabel} disbursements and must match the recipient's registered wallet account name`,
          );
        }
      });
    }


    const batch = await this.prisma.$transaction(async (tx) => {
      const createdBatch = await tx.disbursementBatch.create({
        data: {
          tenantId,
          idempotencyKey,
          provider: toPrismaPaymentProvider(providerName),
          userPseudoId,
          senderPhone: null,
          totalAmount,
          totalCharges: 0,
          chargeReceiver: null,
          providerFee: 0,
          totalCharged: totalAmount,
          status: BatchStatus.PROCESSING,
        },
      });

      const queuedJobs: Array<{
        jobId: string;
        batchId: string;
        tenantId: string;
        userPseudoId: string;
        phone: string;
        amount: number;
        jobType: JobType;
        recipientName?: string;
        telecomProviderId?: string;
      }> = [];

      for (const recipient of recipients) {
        const createdJob = await tx.disbursementJob.create({
          data: {
            batchId: createdBatch.id,
            phone: recipient.phone,
            amount: recipient.amount,
            jobType: JobType.PAYOUT,
            providerFee: 0,
            totalCharged: recipient.amount,
            status: JobStatus.QUEUED,
            ...(recipient.name ? { recipientName: recipient.name } : {}),
            ...(recipient.telecomProviderId
              ? { telecomProviderId: recipient.telecomProviderId }
              : {}),
          },
        });

        queuedJobs.push({
          jobId: createdJob.id,
          batchId: createdBatch.id,
          tenantId,
          userPseudoId,
          phone: recipient.phone,
          amount: recipient.amount,
          jobType: JobType.PAYOUT,
          ...(recipient.name ? { recipientName: recipient.name } : {}),
          ...(recipient.telecomProviderId ? { telecomProviderId: recipient.telecomProviderId } : {}),
        });
      }

      return {
        batch: createdBatch,
        queuedJobs,
      };
    });

    await Promise.all(
      batch.queuedJobs.map((queuedJob) =>
        this.disbursementQueue.add(JOB_PROCESS_TRANSFER, queuedJob, {
          attempts: 3,
          backoff: {
            type: 'exponential',
            delay: 2000,
          },
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 50 },
        }),
      ),
    );

    return {
      batchId: batch.batch.id,
      status: batch.batch.status,
      provider: providerName,
      jobCount: batch.queuedJobs.length,
      message: `Batch accepted. ${batch.queuedJobs.length} payouts queued.`,
    };
  }

  /**
   * DSB_QUOTE: what a DSB_INIT with the same body would cost, without creating
   * anything. Works for both autoCollect modes.
   */
  async quoteBatch(tenantId: string | undefined, payload: InitiateDisbursementPayload) {
    if (!tenantId) {
      throw new BadRequestException('Tenant context could not be resolved');
    }
    const totalAmount = this.requirePositiveInteger(payload.totalAmount, 'totalAmount');
    const recipients = this.requireRecipients(payload.recipients);
    const recipientTotal = recipients.reduce((sum, recipient) => sum + recipient.amount, 0);
    if (recipientTotal !== totalAmount) {
      throw new BadRequestException(
        `totalAmount (${totalAmount}) must equal sum of recipient amounts (${recipientTotal})`,
      );
    }
    const autoCollect = this.parseAutoCollect(payload.autoCollect);
    const plan = await this.buildLedgerPlan(recipients, payload.payoutFeeBearer);
    const collectionFeeBearer = this.parseCollectionFeeBearer(payload.collectionFeeBearer);
    const balances = await this.ledger.balances(tenantId);
    const breakdown = this.breakdown(plan, totalAmount, autoCollect ? collectionFeeBearer : null);

    let fromBalance: Record<string, unknown> | undefined;
    if (!autoCollect) {
      const shortfall = Math.max(plan.tenantNeed - balances.disbursement, 0);
      fromBalance = {
        disbursementBalance: balances.disbursement,
        collectionBalance: balances.collection,
        autoMovedFromCollection: shortfall,
        enoughBalance: balances.disbursement + balances.collection >= plan.tenantNeed,
      };
    }
    return { provider: PaymentProviderName.KITOVUPAY, autoCollect, ...breakdown, ...(fromBalance ? { fromBalance } : {}) };
  }

  private async initiateLedgerBatch(
    tenantId: string,
    idempotencyKey: string,
    userPseudoId: string,
    totalAmount: number,
    recipients: RecipientInput[],
    payload: InitiateDisbursementPayload,
  ) {
    const autoCollect = this.parseAutoCollect(payload.autoCollect);
    const plan = await this.buildLedgerPlan(recipients, payload.payoutFeeBearer);
    await this.assertPlatformCanCoverPayoutFees(plan);

    if (autoCollect) {
      return this.initiateAutoCollectBatch(tenantId, idempotencyKey, userPseudoId, totalAmount, plan, payload);
    }

    await this.ensureDisbursementFunds(tenantId, plan.tenantNeed, `shortfall:${tenantId}:${idempotencyKey}`);

    const created = await this.prisma.$transaction(async (tx) => {
      const batch = await tx.disbursementBatch.create({
        data: {
          tenantId,
          idempotencyKey,
          provider: PrismaPaymentProvider.KITOVUPAY,
          userPseudoId,
          senderPhone: null,
          totalAmount,
          totalCharges: 0,
          chargeReceiver: null,
          providerFee: plan.totalProviderFee,
          totalCharged: plan.tenantNeed,
          payoutFeeBearer: plan.payoutFeeBearer,
          status: BatchStatus.PENDING,
        },
      });
      await this.createLedgerJobs(tx, batch.id, plan);
      return batch;
    });
    try {
      await this.funding.holdAndActivate(created.id, tenantId, BatchStatus.PENDING);
    } catch (error) {
      // A concurrent request spent the balance between the check and the hold.
      // Nothing was held or sent: drop the batch so the same idempotencyKey can be retried.
      await this.prisma.$transaction([
        this.prisma.disbursementJob.deleteMany({ where: { batchId: created.id } }),
        this.prisma.disbursementBatch.delete({ where: { id: created.id } }),
      ]);
      throw error;
    }
    const jobCount = await this.funding.enqueuePayouts(created.id);

    return {
      batchId: created.id,
      status: BatchStatus.PROCESSING,
      provider: PaymentProviderName.KITOVUPAY,
      jobCount,
      autoCollect: false,
      ...this.breakdown(plan, totalAmount, null),
      balances: await this.ledger.balances(tenantId),
      message: `Batch accepted. ${jobCount} payouts queued, ${plan.tenantNeed} RWF held from your disbursement balance.`,
    };
  }

  private async initiateAutoCollectBatch(
    tenantId: string,
    idempotencyKey: string,
    userPseudoId: string,
    totalAmount: number,
    plan: LedgerPlan,
    payload: InitiateDisbursementPayload,
  ) {
    const fundingPhone = this.normalizePhone(this.requireString(payload.fundingPhone, 'fundingPhone'));
    if (!/^07[2389]\d{7}$/.test(fundingPhone)) {
      throw new BadRequestException('fundingPhone must be a Rwandan MTN or Airtel mobile-money number');
    }
    const fundingName = payload.fundingName === undefined
      ? undefined
      : this.requireBoundedString(payload.fundingName, 'fundingName', 120);
    const collectionFeeBearer = this.parseCollectionFeeBearer(payload.collectionFeeBearer);
    const quote = fundingQuote(plan.tenantNeed, collectionFeeBearer, plan.fees.collectionFeeBps);
    if (quote.payerPays < 100) {
      throw new BadRequestException('The funding collection must be at least 100 RWF');
    }
    if (quote.platformCollectionSubsidy > 0) {
      const platform = await this.ledger.balances(PLATFORM_OWNER);
      if (platform.collection < quote.platformCollectionSubsidy) {
        throw new BadRequestException(
          `collectionFeeBearer PLATFORM is not available right now: the platform collection balance (${platform.collection} RWF) cannot cover the ${quote.platformCollectionSubsidy} RWF fee. Use PAYER.`,
        );
      }
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const collection = await tx.collection.create({
        data: {
          tenantId,
          idempotencyKey: `batch-funding:${idempotencyKey}`,
          provider: PrismaPaymentProvider.KITOVUPAY,
          userPseudoId,
          phone: fundingPhone,
          amount: quote.payerPays,
          status: CollectionStatus.QUEUED,
        },
      });
      const batch = await tx.disbursementBatch.create({
        data: {
          tenantId,
          idempotencyKey,
          provider: PrismaPaymentProvider.KITOVUPAY,
          userPseudoId,
          senderPhone: fundingPhone,
          totalAmount,
          totalCharges: 0,
          chargeReceiver: null,
          providerFee: plan.totalProviderFee,
          totalCharged: plan.tenantNeed,
          payoutFeeBearer: plan.payoutFeeBearer,
          collectionFeeBearer,
          autoCollect: true,
          fundingCollectionId: collection.id,
          fundingAmount: quote.payerPays,
          fundingFee: quote.collectionFee,
          status: BatchStatus.AWAITING_FUNDING,
        },
      });
      await this.createLedgerJobs(tx, batch.id, plan);
      return { batch, collection };
    });

    await this.collectionQueue.add(
      JOB_PROCESS_COLLECTION,
      {
        collectionId: created.collection.id,
        tenantId,
        provider: PaymentProviderName.KITOVUPAY,
        phone: fundingPhone,
        amount: quote.payerPays,
        customerName: fundingName || userPseudoId,
      },
      { attempts: 3, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: { count: 100 }, removeOnFail: { count: 50 } },
    );

    return {
      batchId: created.batch.id,
      status: BatchStatus.AWAITING_FUNDING,
      provider: PaymentProviderName.KITOVUPAY,
      jobCount: plan.lines.length,
      autoCollect: true,
      fundingCollectionId: created.collection.id,
      ...this.breakdown(plan, totalAmount, collectionFeeBearer),
      message: `Batch accepted. ${fundingPhone} will be asked to approve ${quote.payerPays} RWF; the ${plan.lines.length} payouts start automatically once it is paid.`,
    };
  }

  private async createLedgerJobs(tx: Prisma.TransactionClient, batchId: string, plan: LedgerPlan) {
    for (const line of plan.lines) {
      await tx.disbursementJob.create({
        data: {
          batchId,
          phone: line.recipient.phone,
          requestedAmount: line.requestedAmount,
          amount: line.amount,
          jobType: JobType.PAYOUT,
          providerFee: line.providerFee,
          totalCharged: line.tenantCharge,
          status: JobStatus.QUEUED,
          ...(line.recipient.name ? { recipientName: line.recipient.name } : {}),
          ...(line.recipient.telecomProviderId ? { telecomProviderId: line.recipient.telecomProviderId } : {}),
        },
      });
    }
  }

  private async buildLedgerPlan(recipients: RecipientInput[], bearerInput: unknown): Promise<LedgerPlan> {
    const payoutFeeBearer = this.parsePayoutFeeBearer(bearerInput);
    const fees = await this.ledger.getKitovuFees();
    const lines = recipients.map((recipient, index) => {
      if (payoutFeeBearer === PayoutFeeBearer.RECIPIENT && recipient.amount <= fees.payoutFee) {
        throw new BadRequestException(
          `recipients[${index}].amount must be more than the ${fees.payoutFee} RWF payout fee, which is deducted from it (payoutFeeBearer RECIPIENT)`,
        );
      }
      return { ...payoutLine(recipient.amount, payoutFeeBearer, fees.payoutFee), recipient };
    });
    return {
      payoutFeeBearer,
      fees,
      lines,
      tenantNeed: lines.reduce((sum, line) => sum + line.tenantCharge, 0),
      platformNeed: lines.reduce((sum, line) => sum + line.platformCharge, 0),
      totalProviderFee: lines.reduce((sum, line) => sum + line.providerFee, 0),
    };
  }

  private breakdown(plan: LedgerPlan, totalAmount: number, collectionFeeBearer: CollectionFeeBearer | null) {
    const funding = collectionFeeBearer
      ? fundingQuote(plan.tenantNeed, collectionFeeBearer, plan.fees.collectionFeeBps)
      : null;
    return {
      payoutFeeBearer: plan.payoutFeeBearer,
      payoutFeePerRecipient: plan.fees.payoutFee,
      totalAmount,
      totalPayoutFees: plan.totalProviderFee,
      recipientsReceive: plan.lines.reduce((sum, line) => sum + line.amount, 0),
      tenantDisbursementDebit: plan.tenantNeed,
      platformPaysPayoutFees: plan.platformNeed,
      ...(funding
        ? {
            funding: {
              collectionFeeBearer,
              collectionFeePercent: plan.fees.collectionFeeBps / 100,
              payerPays: funding.payerPays,
              collectionFee: funding.collectionFee,
              platformPaysCollectionFee: funding.platformCollectionSubsidy,
            },
          }
        : {}),
      recipients: plan.lines.map((line) => ({
        phone: line.recipient.phone,
        requestedAmount: line.requestedAmount,
        payoutFee: line.providerFee,
        receives: line.amount,
      })),
    };
  }

  /**
   * Makes sure the tenant's DISBURSEMENT account holds `need`. A shortfall is
   * moved automatically from the tenant's own COLLECTION balance with a real
   * KitovuPay wallet transfer.
   */
  private async ensureDisbursementFunds(tenantId: string, need: number, reference: string) {
    const balances = await this.ledger.balances(tenantId);
    if (balances.disbursement >= need) return;
    const shortfall = need - balances.disbursement;
    if (balances.collection < shortfall) {
      throw new BadRequestException(
        `Insufficient balance: this payout needs ${need} RWF; you have ${balances.disbursement} RWF in disbursement and ${balances.collection} RWF in collection. Top up, or use autoCollect with a fundingPhone.`,
      );
    }
    const transfer = await this.ledger.walletTransfer({
      ownerKey: tenantId,
      amount: shortfall,
      reference,
      narration: `Payout shortfall for tenant ${tenantId}`,
    });
    if (transfer.status === WalletTransferStatus.FAILED) {
      throw new BadRequestException(`Could not move ${shortfall} RWF from collection to disbursement: ${transfer.error}`);
    }
    if (transfer.status !== WalletTransferStatus.COMPLETED) {
      throw new ConflictException(
        `Moving ${shortfall} RWF from collection to disbursement has an unknown outcome; support must confirm it before this payout can run. Reference transfer ${transfer.transferId}.`,
      );
    }
  }

  private async assertPlatformCanCoverPayoutFees(plan: LedgerPlan) {
    if (plan.platformNeed === 0) return;
    const platform = await this.ledger.balances(PLATFORM_OWNER);
    if (platform.disbursement < plan.platformNeed) {
      throw new BadRequestException(
        `payoutFeeBearer PLATFORM is not available right now: the platform disbursement balance (${platform.disbursement} RWF) cannot cover ${plan.platformNeed} RWF of fees. Use RECIPIENT or SENDER.`,
      );
    }
  }

  private parseAutoCollect(value: unknown): boolean {
    if (value === undefined || value === null) return false;
    if (typeof value !== 'boolean') throw new BadRequestException('autoCollect must be true or false');
    return value;
  }

  private parsePayoutFeeBearer(value: unknown): PayoutFeeBearer {
    if (value === undefined || value === null || value === '') return PayoutFeeBearer.RECIPIENT;
    const normalized = typeof value === 'string' ? value.trim().toUpperCase() : value;
    if (!Object.values(PayoutFeeBearer).includes(normalized as PayoutFeeBearer)) {
      throw new BadRequestException('payoutFeeBearer must be RECIPIENT, SENDER or PLATFORM');
    }
    return normalized as PayoutFeeBearer;
  }

  private parseCollectionFeeBearer(value: unknown): CollectionFeeBearer {
    if (value === undefined || value === null || value === '') return CollectionFeeBearer.PAYER;
    const normalized = typeof value === 'string' ? value.trim().toUpperCase() : value;
    if (!Object.values(CollectionFeeBearer).includes(normalized as CollectionFeeBearer)) {
      throw new BadRequestException('collectionFeeBearer must be PAYER or PLATFORM');
    }
    return normalized as CollectionFeeBearer;
  }

  async getBatchStatus(tenantId: string | undefined, payload: { batchId?: string }) {
    if (!tenantId) {
      throw new BadRequestException('Tenant context could not be resolved');
    }

    const batchId = this.requireString(payload.batchId, 'batchId');

    const batch = await this.prisma.disbursementBatch.findFirst({
      where: { id: batchId, tenantId },
      include: {
        jobs: {
          orderBy: { createdAt: 'asc' },
        },
        fundingCollection: { select: { phone: true, status: true, failReason: true } },
      },
    });

    if (!batch) {
      throw new NotFoundException('Batch not found');
    }

    return {
      batchId: batch.id,
      status: batch.status,
      provider: batch.provider.toLowerCase(),
      isWithdraw: batch.isWithdraw,
      totalAmount: batch.totalAmount,
      providerFee: batch.providerFee,
      totalChargedToTenant: batch.totalCharged,
      payoutFeeBearer: batch.payoutFeeBearer,
      ...(batch.autoCollect
        ? {
            autoCollect: true,
            funding: {
              collectionId: batch.fundingCollectionId,
              phone: batch.fundingCollection?.phone ?? null,
              status: batch.fundingCollection?.status ?? null,
              payerPays: batch.fundingAmount,
              collectionFee: batch.fundingFee,
              collectionFeeBearer: batch.collectionFeeBearer,
              failReason: batch.fundingCollection?.failReason ?? null,
            },
          }
        : {}),
      userPseudoId: batch.userPseudoId,
      jobs: batch.jobs.map((job) => ({
        jobId: job.id,
        phone: job.phone,
        requestedAmount: job.requestedAmount ?? job.amount,
        amount: job.amount,
        providerFee: job.providerFee,
        totalCharged: job.totalCharged,
        type: job.jobType,
        status: job.status,
        mtnRef: job.mtnRef,
        recipientName: job.recipientName,
        validatedRecipientName: job.validatedRecipientName,
        ...jobNameFields(job),
        telecomProviderId: job.telecomProviderId,
        failReason: job.failReason,
      })),
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
    };
  }

  /**
   * WDR_INIT creates a single recipient payout without a charge job. It reuses
   * the durable batch/job, polling, and tenant-callback pipeline used by
   * disbursements while retaining an explicit withdrawal marker.
   */
  async initiateWithdraw(tenantId: string | undefined, payload: InitiateWithdrawPayload) {
    if (!tenantId) {
      throw new BadRequestException('Tenant context could not be resolved');
    }

    const idempotencyKey = this.requireWithdrawalIdempotencyKey(payload.idempotencyKey);
    const userPseudoId = this.requireBoundedString(payload.userPseudoId, 'userPseudoId', 200);
    const phone = this.normalizePhone(this.requireString(payload.phone, 'phone'));
    const amount = this.requirePositiveInteger(payload.amount, 'amount');
    if (!/^0(?:72|73|78|79)\d{7}$/.test(phone)) {
      throw new BadRequestException('phone must be a supported Rwandan mobile-money number');
    }
    const configuredMaximum = Number(process.env.WITHDRAW_MAX_AMOUNT_RWF ?? '10000000');
    const maximum = Number.isSafeInteger(configuredMaximum) && configuredMaximum > 0
      ? configuredMaximum
      : 10_000_000;
    if (amount > maximum) {
      throw new BadRequestException(`amount exceeds the maximum withdrawal of ${maximum} RWF`);
    }
    const name = payload.name === undefined
      ? undefined
      : this.requireBoundedString(payload.name, 'name', 120);
    const telecomProviderId = payload.telecomProviderId === undefined
      ? resolveTelecomProviderId(phone)
      : this.requireString(payload.telecomProviderId, 'telecomProviderId');
    if (!telecomProviderId || !['63510', '63514'].includes(telecomProviderId)) {
      throw new BadRequestException('telecomProviderId must identify MTN Rwanda or Airtel Rwanda');
    }

    const existing = await this.prisma.disbursementBatch.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
      include: {
        jobs: {
          select: {
            id: true,
            phone: true,
            amount: true,
            requestedAmount: true,
            recipientName: true,
            telecomProviderId: true,
            jobType: true,
          },
        },
      },
    });
    if (existing) {
      if (!existing.isWithdraw) {
        throw new BadRequestException('idempotencyKey is already used by a disbursement batch');
      }
      const existingJob = existing.jobs[0];
      if (
        existing.userPseudoId !== userPseudoId ||
        existing.totalAmount !== amount ||
        existing.totalCharges !== 0 ||
        existing.jobs.length !== 1 ||
        !existingJob ||
        existingJob.jobType !== JobType.PAYOUT ||
        existingJob.phone !== phone ||
        (existingJob.requestedAmount ?? existingJob.amount) !== amount ||
        (existingJob.recipientName ?? undefined) !== name ||
        (existingJob.telecomProviderId ?? undefined) !== telecomProviderId
      ) {
        throw new ConflictException(
          'idempotencyKey is already bound to different withdrawal details',
        );
      }
      return {
        batchId: existing.id,
        status: existing.status,
        provider: existing.provider.toLowerCase(),
        jobId: existing.jobs[0]?.id,
        requestedAmount: existing.totalAmount,
        providerFee: existing.providerFee,
        totalChargedToTenant: existing.totalCharged,
        amountToRecipient: existingJob.amount,
        message: `Idempotent replay: returning existing withdraw ${existing.id}.`,
      };
    }

    const providerName = await this.paymentProviders.assertProviderConfigured('withdraw', tenantId);
    // KitovuPay looks up the registered wallet name itself, so only Xentry needs it.
    if (providerName === PaymentProviderName.XENTRY && !name) {
      throw new BadRequestException(
        `name is required for Xentry withdrawals and must match the recipient's registered wallet account name`,
      );
    }
    if (providerName === PaymentProviderName.KITOVUPAY) {
      return this.initiateLedgerWithdraw(tenantId, idempotencyKey, userPseudoId, {
        phone,
        amount,
        ...(name ? { name } : {}),
        ...(telecomProviderId ? { telecomProviderId } : {}),
      }, payload.payoutFeeBearer);
    }
    // The wallet network is derived from the MSISDN prefix (078/079 → MTN,
    // 072/073 → Airtel) when the tenant does not send telecomProviderId.
    const created = await this.prisma.$transaction(async (tx) => {
      const batch = await tx.disbursementBatch.create({
        data: {
          tenantId,
          idempotencyKey,
          provider: toPrismaPaymentProvider(providerName),
          userPseudoId,
          senderPhone: null,
          totalAmount: amount,
          totalCharges: 0,
          chargeReceiver: null,
          providerFee: 0,
          totalCharged: amount,
          status: BatchStatus.PROCESSING,
          isWithdraw: true,
        },
      });
      const job = await tx.disbursementJob.create({
        data: {
          batchId: batch.id,
          phone,
          amount,
          jobType: JobType.PAYOUT,
          providerFee: 0,
          totalCharged: amount,
          status: JobStatus.QUEUED,
          ...(name ? { recipientName: name } : {}),
          ...(telecomProviderId ? { telecomProviderId } : {}),
        },
      });
      return { batch, job };
    });

    await this.disbursementQueue.add(
      JOB_PROCESS_TRANSFER,
      {
        jobId: created.job.id,
        batchId: created.batch.id,
        tenantId,
        userPseudoId,
        phone,
        amount,
        jobType: JobType.PAYOUT,
        isWithdraw: true,
        ...(name ? { recipientName: name } : {}),
        ...(telecomProviderId ? { telecomProviderId } : {}),
      },
      { attempts: 3, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: { count: 100 }, removeOnFail: { count: 50 } },
    );

    return {
      batchId: created.batch.id,
      status: created.batch.status,
      provider: providerName,
      jobId: created.job.id,
      phone,
      amount,
      recipientName: name,
      telecomProviderId,
      requestedAmount: amount,
      providerFee: 0,
      totalChargedToTenant: amount,
      amountToRecipient: amount,
      message: providerName === PaymentProviderName.XENTRY
        ? 'Withdrawal accepted. Xentry will keep it pending until the authorized business user confirms the OTP.'
        : 'Withdrawal accepted and queued for processing.',
    };
  }

  /** KitovuPay withdrawal: one payout held from the tenant's DISBURSEMENT balance. */
  private async initiateLedgerWithdraw(
    tenantId: string,
    idempotencyKey: string,
    userPseudoId: string,
    recipient: RecipientInput,
    bearerInput: unknown,
  ) {
    const plan = await this.buildLedgerPlan([recipient], bearerInput);
    await this.assertPlatformCanCoverPayoutFees(plan);
    await this.ensureDisbursementFunds(tenantId, plan.tenantNeed, `shortfall:${tenantId}:${idempotencyKey}`);
    const line = plan.lines[0];

    const created = await this.prisma.$transaction(async (tx) => {
      const batch = await tx.disbursementBatch.create({
        data: {
          tenantId,
          idempotencyKey,
          provider: PrismaPaymentProvider.KITOVUPAY,
          userPseudoId,
          senderPhone: null,
          totalAmount: recipient.amount,
          totalCharges: 0,
          chargeReceiver: null,
          providerFee: plan.totalProviderFee,
          totalCharged: plan.tenantNeed,
          payoutFeeBearer: plan.payoutFeeBearer,
          status: BatchStatus.PENDING,
          isWithdraw: true,
        },
      });
      await this.createLedgerJobs(tx, batch.id, plan);
      return batch;
    });
    try {
      await this.funding.holdAndActivate(created.id, tenantId, BatchStatus.PENDING);
    } catch (error) {
      await this.prisma.$transaction([
        this.prisma.disbursementJob.deleteMany({ where: { batchId: created.id } }),
        this.prisma.disbursementBatch.delete({ where: { id: created.id } }),
      ]);
      throw error;
    }
    await this.funding.enqueuePayouts(created.id);
    const job = await this.prisma.disbursementJob.findFirstOrThrow({ where: { batchId: created.id }, select: { id: true } });

    return {
      batchId: created.id,
      status: BatchStatus.PROCESSING,
      provider: PaymentProviderName.KITOVUPAY,
      jobId: job.id,
      phone: recipient.phone,
      amount: recipient.amount,
      recipientName: recipient.name,
      telecomProviderId: recipient.telecomProviderId,
      requestedAmount: recipient.amount,
      payoutFeeBearer: plan.payoutFeeBearer,
      providerFee: line.providerFee,
      totalChargedToTenant: plan.tenantNeed,
      amountToRecipient: line.amount,
      balances: await this.ledger.balances(tenantId),
      message: 'Withdrawal accepted and queued for processing.',
    };
  }

  async getWithdrawStatus(tenantId: string | undefined, payload: { batchId?: string }) {
    if (!tenantId) {
      throw new BadRequestException('Tenant context could not be resolved');
    }
    const batchId = this.requireString(payload.batchId, 'batchId');
    const batch = await this.prisma.disbursementBatch.findFirst({
      where: { id: batchId, tenantId, isWithdraw: true },
      select: { id: true },
    });
    if (!batch) {
      throw new NotFoundException('Withdrawal not found');
    }
    return this.getBatchStatus(tenantId, { batchId });
  }

  private requireString(value: unknown, fieldName: string): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new BadRequestException(`${fieldName} is required`);
    }

    return value.trim();
  }

  private requireBoundedString(value: unknown, fieldName: string, maxLength: number): string {
    const normalized = this.requireString(value, fieldName);
    if (normalized.length > maxLength) {
      throw new BadRequestException(`${fieldName} must be at most ${maxLength} characters`);
    }
    return normalized;
  }

  private requireWithdrawalIdempotencyKey(value: unknown): string {
    const key = this.requireBoundedString(value, 'idempotencyKey', 200);
    if (!/^[A-Za-z0-9_-]{8,200}$/.test(key)) {
      throw new BadRequestException(
        'idempotencyKey must be 8-200 characters using letters, numbers, _ or -',
      );
    }
    return key;
  }

  /**
   * Normalize Rwandan MSISDNs to local 0-prefixed format before persisting and
   * sending to the provider: '+250785988465' / '250785988465' / '0785988465'
   * all become '0785988465'. Any other format is passed through unchanged.
   */
  private normalizePhone(value: string): string {
    const compact = value.trim().replace(/[\s()-.]/g, '');
    const plusLocal = /^\+250(\d{9})$/.exec(compact);
    if (plusLocal) {
      return `0${plusLocal[1]}`;
    }
    const bareLocal = /^250(\d{9})$/.exec(compact);
    if (bareLocal) {
      return `0${bareLocal[1]}`;
    }
    if (/^0\d{9}$/.test(compact)) {
      return compact;
    }
    return value.trim();
  }

  private requirePositiveInteger(value: unknown, fieldName: string): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
      throw new BadRequestException(`${fieldName} must be a positive integer`);
    }

    return value;
  }

  private requireRecipients(value: unknown): RecipientInput[] {
    if (!Array.isArray(value) || value.length === 0) {
      throw new BadRequestException('recipients must be a non-empty array');
    }

    return value.map((recipient, index) => {
      if (
        !recipient ||
        typeof recipient !== 'object' ||
        Array.isArray(recipient) ||
        typeof (recipient as RecipientInput).phone !== 'string' ||
        !(recipient as RecipientInput).phone.trim() ||
        typeof (recipient as RecipientInput).amount !== 'number' ||
        !Number.isInteger((recipient as RecipientInput).amount) ||
        (recipient as RecipientInput).amount <= 0
      ) {
        throw new BadRequestException(`recipients[${index}] must include phone and positive integer amount`);
      }

      const name = (recipient as RecipientInput).name;
      const telecomProviderId = (recipient as RecipientInput).telecomProviderId;

      if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
        throw new BadRequestException(`recipients[${index}].name must be a non-empty string when provided`);
      }

      if (
        telecomProviderId !== undefined &&
        (typeof telecomProviderId !== 'string' || !telecomProviderId.trim())
      ) {
        throw new BadRequestException(
          `recipients[${index}].telecomProviderId must be a non-empty string when provided`,
        );
      }

      const phone = this.normalizePhone((recipient as RecipientInput).phone);
      // A missing telecom code is derived from the MSISDN prefix (078/079 →
      // MTN, 072/073 → Airtel) instead of defaulting every payout to MTN.
      const resolvedTelecomProviderId = telecomProviderId?.trim()
        ? telecomProviderId.trim()
        : resolveTelecomProviderId(phone);

      return {
        phone,
        amount: (recipient as RecipientInput).amount,
        ...(name?.trim() ? { name: name.trim() } : {}),
        ...(resolvedTelecomProviderId ? { telecomProviderId: resolvedTelecomProviderId } : {}),
      };
    });
  }
}
