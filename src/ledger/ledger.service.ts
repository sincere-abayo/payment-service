import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  CollectionStatus,
  JobStatus,
  LedgerReason,
  LedgerWallet,
  PaymentProvider,
  PayoutFeeBearer,
  Prisma,
  WalletTransferStatus,
} from '@prisma/client';
import { KitovuPayConfigService } from '../payment/kitovupay/kitovupay-config.service';
import { KitovuPayHelper, KitovuPayHttpError } from '../payment/kitovupay/kitovupay.helper';
import { PrismaService } from '../prisma/prisma.service';
import { collectionFee, KitovuFees } from './fees';

export const PLATFORM_OWNER = 'PLATFORM';

export type LedgerLeg = {
  ownerKey: string;
  wallet: LedgerWallet;
  /** Signed: positive credits, negative debits. */
  amount: number;
  reason: LedgerReason;
  /** With requireFunds, a debit that would take the balance below zero throws InsufficientFundsError. */
  requireFunds?: boolean;
  note?: string;
};

export class InsufficientFundsError extends BadRequestException {
  constructor(readonly ownerKey: string, readonly wallet: LedgerWallet, readonly needed: number, readonly available: number) {
    super(
      `Insufficient ${wallet.toLowerCase()} balance: ${needed} RWF needed, ${available} RWF available.`,
    );
  }
}

export type WalletTransferResult = {
  transferId: string;
  status: WalletTransferStatus;
  amount: number;
  error: string | null;
  /** Raw KitovuPay response (only on the call that actually reached KitovuPay). */
  response?: Record<string, unknown>;
  /** True when an earlier transfer with the same reference was returned. */
  replay: boolean;
};

type Tx = Prisma.TransactionClient;

const DEFAULT_KITOVU_FEES: KitovuFees = { payoutFee: 400, collectionFeeBps: 300 };

/**
 * Double-entry-style balances per owner (tenant ID or PLATFORM) and per KitovuPay
 * wallet. Every posting is idempotent on (account, reason, reference), so
 * replays of provider callbacks and queue retries never double-count.
 */
@Injectable()
export class LedgerService {
  private readonly logger = new Logger(LedgerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly kitovuHelper: KitovuPayHelper,
    private readonly kitovuConfig: KitovuPayConfigService,
  ) {}

  async getKitovuFees(): Promise<KitovuFees> {
    const row = await this.prisma.providerFeeConfig.findUnique({ where: { provider: PaymentProvider.KITOVUPAY } });
    if (!row) return DEFAULT_KITOVU_FEES;
    if (!row.enabled) return { payoutFee: 0, collectionFeeBps: 0 };
    return { payoutFee: row.fixedFee, collectionFeeBps: row.collectionFeeBps };
  }

  async setKitovuFees(input: Partial<KitovuFees>): Promise<KitovuFees> {
    const current = await this.getKitovuFees();
    const next = { ...current, ...input };
    await this.prisma.providerFeeConfig.upsert({
      where: { provider: PaymentProvider.KITOVUPAY },
      create: { provider: PaymentProvider.KITOVUPAY, fixedFee: next.payoutFee, collectionFeeBps: next.collectionFeeBps },
      update: { fixedFee: next.payoutFee, collectionFeeBps: next.collectionFeeBps, enabled: true },
    });
    return next;
  }

  async balances(ownerKey: string) {
    const accounts = await this.prisma.ledgerAccount.findMany({ where: { ownerKey } });
    const of = (wallet: LedgerWallet) => accounts.find((a) => a.wallet === wallet)?.balance ?? 0;
    const collection = of(LedgerWallet.COLLECTION);
    const disbursement = of(LedgerWallet.DISBURSEMENT);
    return { currency: 'RWF', collection, disbursement, total: collection + disbursement };
  }

  async entries(ownerKey: string, options: { wallet?: LedgerWallet; limit?: number; before?: Date } = {}) {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const rows = await this.prisma.ledgerEntry.findMany({
      where: {
        account: { ownerKey, ...(options.wallet ? { wallet: options.wallet } : {}) },
        ...(options.before ? { createdAt: { lt: options.before } } : {}),
      },
      include: { account: { select: { wallet: true } } },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.map((row) => ({
      id: row.id,
      wallet: row.account.wallet,
      amount: row.amount,
      balanceAfter: row.balanceAfter,
      reason: row.reason,
      reference: row.reference,
      note: row.note,
      createdAt: row.createdAt,
    }));
  }

  /**
   * Applies all legs atomically. Returns false (and changes nothing) when the
   * first leg's (account, reason, reference) was already posted.
   */
  async post(reference: string, legs: LedgerLeg[], tx?: Tx): Promise<boolean> {
    const legsToApply = legs.filter((leg) => leg.amount !== 0);
    if (legsToApply.length === 0) return false;
    if (tx) return this.postInTx(tx, reference, legsToApply);
    try {
      return await this.prisma.$transaction((inner) => this.postInTx(inner, reference, legsToApply));
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return false;
      throw error;
    }
  }

  private async postInTx(tx: Tx, reference: string, legs: LedgerLeg[]): Promise<boolean> {
    const first = legs[0];
    const firstAccount = await this.account(tx, first.ownerKey, first.wallet);
    const existing = await tx.ledgerEntry.findUnique({
      where: { accountId_reason_reference: { accountId: firstAccount.id, reason: first.reason, reference } },
      select: { id: true },
    });
    if (existing) return false;

    for (const leg of legs) {
      const account = await this.account(tx, leg.ownerKey, leg.wallet);
      if (leg.amount < 0 && leg.requireFunds) {
        const debited = await tx.ledgerAccount.updateMany({
          where: { id: account.id, balance: { gte: -leg.amount } },
          data: { balance: { increment: leg.amount } },
        });
        if (debited.count === 0) {
          const current = await tx.ledgerAccount.findUnique({ where: { id: account.id } });
          throw new InsufficientFundsError(leg.ownerKey, leg.wallet, -leg.amount, current?.balance ?? 0);
        }
      } else {
        await tx.ledgerAccount.update({ where: { id: account.id }, data: { balance: { increment: leg.amount } } });
      }
      const after = await tx.ledgerAccount.findUniqueOrThrow({ where: { id: account.id }, select: { balance: true } });
      await tx.ledgerEntry.create({
        data: {
          accountId: account.id,
          amount: leg.amount,
          balanceAfter: after.balance,
          reason: leg.reason,
          reference,
          note: leg.note?.slice(0, 500),
        },
      });
    }
    return true;
  }

  private async account(tx: Tx, ownerKey: string, wallet: LedgerWallet) {
    return tx.ledgerAccount.upsert({
      where: { ownerKey_wallet: { ownerKey, wallet } },
      create: { ownerKey, wallet },
      update: {},
      select: { id: true },
    });
  }

  async hasEntry(ownerKey: string, wallet: LedgerWallet, reason: LedgerReason, reference: string, tx?: Tx): Promise<boolean> {
    const client = tx ?? this.prisma;
    const found = await client.ledgerEntry.findFirst({
      where: { reason, reference, account: { ownerKey, wallet } },
      select: { id: true },
    });
    return Boolean(found);
  }

  /**
   * Credits the tenant's COLLECTION account with the net of a successful
   * KitovuPay collection. For an autoCollect batch with the PLATFORM bearer, the
   * platform's COLLECTION account also tops the tenant up by the fee.
   */
  async creditCollection(collectionId: string): Promise<boolean> {
    const collection = await this.prisma.collection.findUnique({
      where: { id: collectionId },
      include: { fundsBatch: { select: { id: true, collectionFeeBearer: true } } },
    });
    if (!collection || collection.provider !== PaymentProvider.KITOVUPAY || collection.status !== CollectionStatus.SUCCESS) {
      return false;
    }
    const { collectionFeeBps } = await this.getKitovuFees();
    const fee = collectionFee(collection.amount, collectionFeeBps);
    const legs: LedgerLeg[] = [
      {
        ownerKey: collection.tenantId,
        wallet: LedgerWallet.COLLECTION,
        amount: collection.amount - fee,
        reason: LedgerReason.COLLECTION_RECEIVED,
        note: `gross=${collection.amount} fee=${fee} phone=${collection.phone}`,
      },
    ];
    if (collection.fundsBatch?.collectionFeeBearer === 'PLATFORM') {
      legs.push(
        { ownerKey: PLATFORM_OWNER, wallet: LedgerWallet.COLLECTION, amount: -fee, reason: LedgerReason.COLLECTION_FEE_SUBSIDY, note: `batch ${collection.fundsBatch.id}` },
        { ownerKey: collection.tenantId, wallet: LedgerWallet.COLLECTION, amount: fee, reason: LedgerReason.COLLECTION_FEE_SUBSIDY, note: `batch ${collection.fundsBatch.id}` },
      );
    }
    return this.post(collection.id, legs);
  }

  /** Ledger legs that hold one payout's cost when it is queued. */
  payoutHoldLegs(tenantId: string, bearer: PayoutFeeBearer, job: { id: string; totalCharged: number; providerFee: number }): LedgerLeg[] {
    const legs: LedgerLeg[] = [
      { ownerKey: tenantId, wallet: LedgerWallet.DISBURSEMENT, amount: -job.totalCharged, reason: LedgerReason.PAYOUT_HOLD, requireFunds: true },
    ];
    if (bearer === PayoutFeeBearer.PLATFORM) {
      legs.push({ ownerKey: PLATFORM_OWNER, wallet: LedgerWallet.DISBURSEMENT, amount: -job.providerFee, reason: LedgerReason.PAYOUT_FEE_SUBSIDY });
    }
    return legs;
  }

  /**
   * Returns the hold of every FAILED payout in the batch. Only jobs whose hold
   * was actually posted are refunded (autoCollect jobs that failed before
   * funding never held anything).
   */
  async refundFailedPayouts(batchId: string): Promise<number> {
    const batch = await this.prisma.disbursementBatch.findUnique({
      where: { id: batchId },
      include: { jobs: { where: { status: JobStatus.FAILED } } },
    });
    if (!batch || !batch.payoutFeeBearer) return 0;
    let refunded = 0;
    for (const job of batch.jobs) {
      const held = await this.hasEntry(batch.tenantId, LedgerWallet.DISBURSEMENT, LedgerReason.PAYOUT_HOLD, job.id);
      if (!held) continue;
      const legs: LedgerLeg[] = [
        { ownerKey: batch.tenantId, wallet: LedgerWallet.DISBURSEMENT, amount: job.totalCharged, reason: LedgerReason.PAYOUT_REFUND, note: job.failReason ?? undefined },
      ];
      if (batch.payoutFeeBearer === PayoutFeeBearer.PLATFORM) {
        legs.push({ ownerKey: PLATFORM_OWNER, wallet: LedgerWallet.DISBURSEMENT, amount: job.providerFee, reason: LedgerReason.PAYOUT_REFUND });
      }
      if (await this.post(job.id, legs)) refunded += 1;
    }
    return refunded;
  }

  /**
   * Moves real money from the KitovuPay collection wallet to the disbursement
   * wallet on behalf of `ownerKey`, mirroring it in the ledger:
   * - before the call: TRANSFER_OUT from the owner's COLLECTION (needs funds);
   * - KitovuPay accepted: TRANSFER_IN to the owner's DISBURSEMENT;
   * - KitovuPay refused (4xx / success=false): TRANSFER_REVERSAL back to COLLECTION;
   * - no clear answer: status UNKNOWN, left for an admin (resolveTransfer).
   * `reference` makes it idempotent: a second call returns the first result.
   */
  async walletTransfer(input: { ownerKey: string; amount: number; reference: string; narration: string }): Promise<WalletTransferResult> {
    if (!Number.isSafeInteger(input.amount) || input.amount <= 0) {
      throw new BadRequestException('Transfer amount must be a positive whole number.');
    }
    const config = await this.kitovuConfig.get();
    if (!config.collectionWalletId || !config.disbursementWalletId) {
      throw new BadRequestException(
        'KitovuPay collectionWalletId and disbursementWalletId are not configured. Set them via ADM_SETKTV_1A2B.',
      );
    }

    const existing = await this.prisma.walletTransfer.findUnique({ where: { reference: input.reference } });
    if (existing) return this.transferResult(existing, true);

    let transfer;
    try {
      transfer = await this.prisma.$transaction(async (tx) => {
        const created = await tx.walletTransfer.create({
          data: {
            ownerKey: input.ownerKey,
            amount: input.amount,
            reference: input.reference,
            narration: input.narration.slice(0, 255),
          },
        });
        await this.post(created.id, [
          { ownerKey: input.ownerKey, wallet: LedgerWallet.COLLECTION, amount: -input.amount, reason: LedgerReason.TRANSFER_OUT, requireFunds: true, note: input.reference },
        ], tx);
        return created;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const raced = await this.prisma.walletTransfer.findUnique({ where: { reference: input.reference } });
        if (raced) return this.transferResult(raced, true);
      }
      throw error;
    }

    let response: Record<string, unknown>;
    try {
      response = await this.kitovuHelper.walletFundsTransfer({
        from_wallet_id: config.collectionWalletId,
        to_wallet_id: config.disbursementWalletId,
        amount: input.amount,
        narration: transfer.narration,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 4xx = KitovuPay refused it, nothing moved. 5xx/timeout/network = unknown.
      const definite = error instanceof KitovuPayHttpError && error.statusCode >= 400 && error.statusCode < 500;
      const settled = definite
        ? await this.settleTransfer(transfer.id, WalletTransferStatus.FAILED, message)
        : await this.markTransfer(transfer.id, WalletTransferStatus.UNKNOWN, message);
      return this.transferResult(settled, false);
    }

    const body = response as { success?: boolean; status?: string; message?: string; details?: string; error?: string; data?: { status?: string } };
    const status = (body.status ?? body.data?.status ?? (body.success ? 'completed' : 'failed')).toLowerCase();
    if (body.success === false || status === 'failed') {
      const reason = body.message || body.details || body.error || 'transfer failed';
      const settled = await this.settleTransfer(transfer.id, WalletTransferStatus.FAILED, reason, response);
      return { ...this.transferResult(settled, false), response };
    }
    const settled = await this.settleTransfer(transfer.id, WalletTransferStatus.COMPLETED, null, response);
    return { ...this.transferResult(settled, false), response };
  }

  /** Admin resolution of a PENDING/UNKNOWN transfer after checking the KitovuPay portal. */
  async resolveTransfer(transferId: string, outcome: 'COMPLETED' | 'FAILED', note: string) {
    const transfer = await this.prisma.walletTransfer.findUnique({ where: { id: transferId } });
    if (!transfer) throw new BadRequestException('Wallet transfer not found');
    if (transfer.status !== WalletTransferStatus.UNKNOWN && transfer.status !== WalletTransferStatus.PENDING) {
      throw new BadRequestException(`Wallet transfer is already ${transfer.status}`);
    }
    const status = outcome === 'COMPLETED' ? WalletTransferStatus.COMPLETED : WalletTransferStatus.FAILED;
    return this.settleTransfer(transfer.id, status, note, undefined, [WalletTransferStatus.UNKNOWN, WalletTransferStatus.PENDING]);
  }

  private async settleTransfer(
    transferId: string,
    status: 'COMPLETED' | 'FAILED',
    error: string | null,
    response?: Record<string, unknown>,
    from: WalletTransferStatus[] = [WalletTransferStatus.PENDING],
  ) {
    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.walletTransfer.updateMany({
        where: { id: transferId, status: { in: from } },
        data: { status, error, ...(response ? { providerResponse: response as Prisma.InputJsonValue } : {}) },
      });
      const transfer = await tx.walletTransfer.findUniqueOrThrow({ where: { id: transferId } });
      if (claimed.count === 0) return transfer;
      await this.post(transfer.id, [
        status === WalletTransferStatus.COMPLETED
          ? { ownerKey: transfer.ownerKey, wallet: LedgerWallet.DISBURSEMENT, amount: transfer.amount, reason: LedgerReason.TRANSFER_IN, note: transfer.reference }
          : { ownerKey: transfer.ownerKey, wallet: LedgerWallet.COLLECTION, amount: transfer.amount, reason: LedgerReason.TRANSFER_REVERSAL, note: error ?? undefined },
      ], tx);
      return transfer;
    });
  }

  private async markTransfer(transferId: string, status: WalletTransferStatus, error: string) {
    this.logger.warn(`Wallet transfer ${transferId} outcome unknown: ${error}`);
    await this.prisma.walletTransfer.updateMany({ where: { id: transferId, status: WalletTransferStatus.PENDING }, data: { status, error } });
    return this.prisma.walletTransfer.findUniqueOrThrow({ where: { id: transferId } });
  }

  private transferResult(transfer: { id: string; status: WalletTransferStatus; amount: number; error: string | null }, replay: boolean): WalletTransferResult {
    return { transferId: transfer.id, status: transfer.status, amount: transfer.amount, error: transfer.error, replay };
  }

  /** Ledger totals per wallet plus what is in flight, for comparison with KitovuPay. */
  async ledgerTotals() {
    const sums = await this.prisma.ledgerAccount.groupBy({ by: ['wallet'], _sum: { balance: true } });
    const sumOf = (wallet: LedgerWallet) => sums.find((s) => s.wallet === wallet)?._sum.balance ?? 0;

    // Payouts held in the ledger but not yet settled are still in the real wallet.
    const inFlightJobs = await this.prisma.disbursementJob.findMany({
      where: {
        status: { in: [JobStatus.QUEUED, JobStatus.PROCESSING] },
        batch: { provider: PaymentProvider.KITOVUPAY, payoutFeeBearer: { not: null } },
      },
      select: { id: true, totalCharged: true, providerFee: true, batch: { select: { tenantId: true, payoutFeeBearer: true } } },
    });
    let inFlightPayouts = 0;
    for (const job of inFlightJobs) {
      if (await this.hasEntry(job.batch.tenantId, LedgerWallet.DISBURSEMENT, LedgerReason.PAYOUT_HOLD, job.id)) {
        inFlightPayouts += job.totalCharged + (job.batch.payoutFeeBearer === PayoutFeeBearer.PLATFORM ? job.providerFee : 0);
      }
    }
    // TRANSFER_OUT was posted but neither IN nor REVERSAL yet.
    const openTransfers = await this.prisma.walletTransfer.findMany({
      where: { status: { in: [WalletTransferStatus.PENDING, WalletTransferStatus.UNKNOWN] } },
      orderBy: { createdAt: 'asc' },
    });
    const accounts = await this.prisma.ledgerAccount.findMany({ orderBy: [{ ownerKey: 'asc' }, { wallet: 'asc' }] });
    return {
      collection: sumOf(LedgerWallet.COLLECTION),
      disbursement: sumOf(LedgerWallet.DISBURSEMENT),
      inFlightPayouts,
      openTransfers: openTransfers.map((t) => ({ transferId: t.id, ownerKey: t.ownerKey, amount: t.amount, reference: t.reference, status: t.status, error: t.error, createdAt: t.createdAt })),
      accounts: accounts.map((a) => ({ ownerKey: a.ownerKey, wallet: a.wallet, balance: a.balance })),
    };
  }
}
