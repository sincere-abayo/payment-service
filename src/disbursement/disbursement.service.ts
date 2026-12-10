import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { BatchStatus, JobType, JobStatus } from '@prisma/client';
import {
  DISBURSEMENT_QUEUE,
  JOB_PROCESS_TRANSFER,
} from '../queue/queue.module';
import { PaymentProviderService } from '../payment/payment-provider.service';
import { PaymentProviderName } from '../payment/payment-provider.types';
import { toPrismaPaymentProvider } from '../payment/payment-provider.mapper';
import { resolveTelecomProviderId } from '../payment/telecom-provider';
import { PrismaService } from '../prisma/prisma.service';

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
  senderPhone?: string;
  totalAmount?: number;
  totalCharges?: number;
  chargeReceiver?: string;
  /** Optional registered account name for the charge receiver (required by Xentry). */
  chargeReceiverName?: string;
  recipients?: RecipientInput[];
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
};

@Injectable()
export class DisbursementService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentProviders: PaymentProviderService,
    @InjectQueue(DISBURSEMENT_QUEUE) private readonly disbursementQueue: Queue,
  ) {}

  async initiateBatch(tenantId: string | undefined, payload: InitiateDisbursementPayload) {
    if (!tenantId) {
      throw new BadRequestException('Tenant context could not be resolved');
    }

    const idempotencyKey = this.requireString(payload.idempotencyKey, 'idempotencyKey');
    const userPseudoId = this.requireString(payload.userPseudoId, 'userPseudoId');
    // Payouts are funded from the provider wallet, so senderPhone is optional
    // metadata. Charges are optional too: with no totalCharges (or 0) the batch
    // contains only the recipient payouts and no charge job is created.
    const senderPhone =
      payload.senderPhone == null || payload.senderPhone === ''
        ? null
        : this.normalizePhone(this.requireString(payload.senderPhone, 'senderPhone'));
    const totalCharges =
      payload.totalCharges == null ? 0 : this.requireNonNegativeInteger(payload.totalCharges, 'totalCharges');
    const hasCharge = totalCharges > 0;
    const chargeReceiver = hasCharge
      ? this.normalizePhone(this.requireString(payload.chargeReceiver, 'chargeReceiver'))
      : null;

    if (senderPhone && chargeReceiver && senderPhone === chargeReceiver) {
      throw new BadRequestException('senderPhone and chargeReceiver must be different');
    }

    const chargeReceiverName =
      !hasCharge || payload.chargeReceiverName === undefined
        ? undefined
        : this.requireString(payload.chargeReceiverName, 'chargeReceiverName');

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

    // Xentry validates wallet account names during payout initiation. Reject a
    // nameless request before it creates queued jobs that Xentry would reject.
    if (providerName === PaymentProviderName.XENTRY || providerName === PaymentProviderName.KITOVUPAY) {
      const providerLabel = providerName === PaymentProviderName.XENTRY ? 'Xentry' : 'KitovuPay';
      recipients.forEach((recipient, index) => {
        if (!recipient.name) {
          throw new BadRequestException(
            `recipients[${index}].name is required for ${providerLabel} disbursements and must match the recipient's registered wallet account name`,
          );
        }
      });
      if (hasCharge && !chargeReceiverName) {
        throw new BadRequestException(
          `chargeReceiverName is required for ${providerLabel} disbursements and must match the charge receiver's registered wallet account name`,
        );
      }
    }

    const chargeTelecomProviderId = chargeReceiver ? resolveTelecomProviderId(chargeReceiver) : undefined;

    const batch = await this.prisma.$transaction(async (tx) => {
      const createdBatch = await tx.disbursementBatch.create({
        data: {
          tenantId,
          idempotencyKey,
          provider: toPrismaPaymentProvider(providerName),
          userPseudoId,
          senderPhone,
          totalAmount,
          totalCharges,
          chargeReceiver,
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

      if (chargeReceiver) {
        const chargeJob = await tx.disbursementJob.create({
          data: {
            batchId: createdBatch.id,
            phone: chargeReceiver,
            amount: totalCharges,
            jobType: JobType.CHARGE,
            providerFee: 0,
            totalCharged: totalCharges,
            status: JobStatus.QUEUED,
            ...(chargeReceiverName ? { recipientName: chargeReceiverName } : {}),
            ...(chargeTelecomProviderId ? { telecomProviderId: chargeTelecomProviderId } : {}),
          },
        });

        queuedJobs.push({
          jobId: chargeJob.id,
          batchId: createdBatch.id,
          tenantId,
          userPseudoId,
          phone: chargeReceiver,
          amount: totalCharges,
          jobType: JobType.CHARGE,
          ...(chargeReceiverName ? { recipientName: chargeReceiverName } : {}),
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
      message: `Batch accepted. ${batch.queuedJobs.length} jobs queued (${recipients.length} payouts${chargeReceiver ? ' + 1 charge' : ''}).`,
    };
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
      totalCharges: batch.totalCharges,
      providerFee: batch.providerFee,
      totalChargedToTenant: batch.totalCharged,
      senderPhone: batch.senderPhone,
      chargeReceiver: batch.chargeReceiver,
      userPseudoId: batch.userPseudoId,
      jobs: batch.jobs.map((job) => ({
        jobId: job.id,
        phone: job.phone,
        amount: job.amount,
        type: job.jobType,
        status: job.status,
        mtnRef: job.mtnRef,
        recipientName: job.recipientName,
        validatedRecipientName: job.validatedRecipientName,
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
        existing.senderPhone !== phone ||
        existing.totalAmount !== amount ||
        existing.totalCharges !== 0 ||
        existing.jobs.length !== 1 ||
        !existingJob ||
        existingJob.jobType !== JobType.PAYOUT ||
        existingJob.phone !== phone ||
        existingJob.amount !== amount ||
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
        amountToRecipient: existing.totalAmount,
        message: `Idempotent replay: returning existing withdraw ${existing.id}.`,
      };
    }

    const providerName = await this.paymentProviders.assertProviderConfigured('withdraw', tenantId);
    if ((providerName === PaymentProviderName.XENTRY || providerName === PaymentProviderName.KITOVUPAY) && !name) {
      const providerLabel = providerName === PaymentProviderName.XENTRY ? 'Xentry' : 'KitovuPay';
      throw new BadRequestException(
        `name is required for ${providerLabel} withdrawals and must match the recipient's registered wallet account name`,
      );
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
          senderPhone: phone,
          totalAmount: amount,
          totalCharges: 0,
          chargeReceiver: phone,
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
  private requireNonNegativeInteger(value: unknown, field: string): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new BadRequestException(`${field} must be a whole number of 0 or more`);
    }
    return value;
  }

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
