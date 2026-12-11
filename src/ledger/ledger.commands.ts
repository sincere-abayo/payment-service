import { BadRequestException, Injectable, OnModuleInit } from '@nestjs/common';
import { LedgerReason, LedgerWallet } from '@prisma/client';
import { AdminService } from '../admin/admin.service';
import { Role } from '../common/enums/role.enum';
import { CommandRegistry } from '../master/command.registry';
import { PrismaService } from '../prisma/prisma.service';
import { WebhookService } from '../webhook/webhook.service';
import { FundingService } from './funding.service';
import { LedgerService, PLATFORM_OWNER } from './ledger.service';

@Injectable()
export class LedgerCommands implements OnModuleInit {
  private initialized = false;

  constructor(
    private readonly registry: CommandRegistry,
    private readonly ledger: LedgerService,
    private readonly funding: FundingService,
    private readonly adminService: AdminService,
    private readonly webhooks: WebhookService,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit() {
    if (this.initialized) return;
    this.initialized = true;

    this.registry.register({
      code: 'LDG_BAL_1K2L',
      description: "Get the tenant's KitovuPay ledger balances (collection and disbursement).",
      roles: [Role.TENANT],
      requiresJwt: false,
      requiresApiKey: true,
      handler: async (_payload, context) => this.ledger.balances(this.requireTenant(context.tenantId)),
    });

    this.registry.register({
      code: 'LDG_HIST_3M4N',
      description: "List the tenant's ledger entries, newest first (optional wallet, limit, before).",
      roles: [Role.TENANT],
      requiresJwt: false,
      requiresApiKey: true,
      handler: async (payload, context) => ({
        entries: await this.ledger.entries(this.requireTenant(context.tenantId), this.historyOptions(payload)),
      }),
    });

    this.registry.register({
      code: 'ADM_LDGBAL_5R6S',
      description: 'Get ledger balances and recent entries for a tenant or PLATFORM.',
      roles: [Role.ADMIN],
      requiresJwt: true,
      requiresApiKey: false,
      handler: async (payload) => {
        const ownerKey = await this.requireOwner(payload?.ownerKey);
        return {
          ownerKey,
          balances: await this.ledger.balances(ownerKey),
          entries: await this.ledger.entries(ownerKey, this.historyOptions(payload)),
        };
      },
    });

    this.registry.register({
      code: 'ADM_LDGREC_7S8T',
      description: 'Reconcile the ledger against the real KitovuPay wallet balances.',
      roles: [Role.ADMIN],
      requiresJwt: true,
      requiresApiKey: false,
      handler: async (_payload, context) => this.reconcile(context.adminId!),
    });

    this.registry.register({
      code: 'ADM_LDGADJ_8T9U',
      description: 'Post an opening balance or manual adjustment to a tenant or PLATFORM ledger account.',
      roles: [Role.ADMIN],
      requiresJwt: true,
      requiresApiKey: false,
      handler: async (payload, context) => this.adjust(context.adminId!, payload ?? {}),
    });

    this.registry.register({
      code: 'ADM_LDGXFR_9V1W',
      description: 'Resolve a wallet transfer whose outcome is unknown (outcome COMPLETED or FAILED).',
      roles: [Role.ADMIN],
      requiresJwt: true,
      requiresApiKey: false,
      handler: async (payload, context) => this.resolveTransfer(context.adminId!, payload ?? {}),
    });

    this.registry.register({
      code: 'ADM_SETFEE_2W3X',
      description: 'Get or set KitovuPay fees (payoutFee RWF per payout, collectionFeeBps where 300 = 3%).',
      roles: [Role.ADMIN],
      requiresJwt: true,
      requiresApiKey: false,
      handler: async (payload, context) => this.setFees(context.adminId!, payload ?? {}),
    });
  }

  private requireTenant(tenantId: string | undefined): string {
    if (!tenantId) throw new BadRequestException('Tenant context could not be resolved');
    return tenantId;
  }

  private historyOptions(payload: Record<string, unknown> | undefined) {
    const wallet = payload?.wallet;
    if (wallet !== undefined && wallet !== LedgerWallet.COLLECTION && wallet !== LedgerWallet.DISBURSEMENT) {
      throw new BadRequestException('wallet must be COLLECTION or DISBURSEMENT');
    }
    const limit = payload?.limit;
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit))) {
      throw new BadRequestException('limit must be a whole number');
    }
    const before = payload?.before;
    let beforeDate: Date | undefined;
    if (before !== undefined) {
      beforeDate = typeof before === 'string' ? new Date(before) : undefined;
      if (!beforeDate || Number.isNaN(beforeDate.getTime())) throw new BadRequestException('before must be an ISO date');
    }
    return { wallet: wallet as LedgerWallet | undefined, limit: limit as number | undefined, before: beforeDate };
  }

  private async requireOwner(value: unknown): Promise<string> {
    if (value === PLATFORM_OWNER) return PLATFORM_OWNER;
    if (typeof value !== 'string' || !value.trim()) {
      throw new BadRequestException('ownerKey must be a tenant ID or "PLATFORM"');
    }
    const tenant = await this.prisma.tenantApp.findUnique({ where: { id: value.trim() }, select: { id: true } });
    if (!tenant) throw new BadRequestException('ownerKey is not a known tenant ID');
    return tenant.id;
  }

  private async adjust(adminId: string, payload: Record<string, unknown>) {
    const ownerKey = await this.requireOwner(payload.ownerKey);
    const wallet = payload.wallet;
    if (wallet !== LedgerWallet.COLLECTION && wallet !== LedgerWallet.DISBURSEMENT) {
      throw new BadRequestException('wallet must be COLLECTION or DISBURSEMENT');
    }
    const amount = payload.amount;
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount === 0) {
      throw new BadRequestException('amount must be a non-zero whole number (negative to debit)');
    }
    const reason = payload.reason ?? LedgerReason.ADJUSTMENT;
    if (reason !== LedgerReason.ADJUSTMENT && reason !== LedgerReason.OPENING_BALANCE) {
      throw new BadRequestException('reason must be ADJUSTMENT or OPENING_BALANCE');
    }
    const reference = payload.reference;
    if (typeof reference !== 'string' || !/^[A-Za-z0-9:_-]{4,100}$/.test(reference)) {
      throw new BadRequestException('reference is required (4-100 chars: letters, digits, : _ -); it makes the adjustment idempotent');
    }
    const note = typeof payload.note === 'string' ? payload.note.trim().slice(0, 500) : undefined;
    if (!note) throw new BadRequestException('note is required: say why the balance is being adjusted');

    const posted = await this.ledger.post(`adj:${reference}`, [
      { ownerKey, wallet, amount, reason, requireFunds: amount < 0, note: `${note} (admin ${adminId})` },
    ]);
    await this.logAction(adminId, 'LEDGER_ADJUSTMENT', ownerKey, `wallet=${wallet}, amount=${amount}, reason=${reason}, reference=${reference}, posted=${posted}, note=${note}`);
    return {
      posted,
      message: posted ? 'Adjustment posted' : 'Idempotent replay: an adjustment with this reference already exists',
      ownerKey,
      balances: await this.ledger.balances(ownerKey),
    };
  }

  private async resolveTransfer(adminId: string, payload: Record<string, unknown>) {
    const transferId = payload.transferId;
    if (typeof transferId !== 'string' || !transferId.trim()) throw new BadRequestException('transferId is required');
    const outcome = payload.outcome;
    if (outcome !== 'COMPLETED' && outcome !== 'FAILED') {
      throw new BadRequestException('outcome must be COMPLETED or FAILED (check the KitovuPay portal first)');
    }
    const note = typeof payload.note === 'string' && payload.note.trim() ? payload.note.trim().slice(0, 500) : 'resolved by admin';
    const transfer = await this.ledger.resolveTransfer(transferId.trim(), outcome, note);
    await this.logAction(adminId, 'WALLET_TRANSFER_RESOLVED', transfer.id, `outcome=${outcome}, reference=${transfer.reference}, amount=${transfer.amount}, note=${note}`);

    // A funding transfer for an autoCollect batch: continue or fail the batch.
    let batch: { batchId: string; status: string } | null = null;
    const match = /^batch:(.+)$/.exec(transfer.reference);
    if (match) {
      const outcomeStep = outcome === 'COMPLETED'
        ? await this.funding.resumeOnHoldBatch(match[1])
        : await this.funding.failOnHoldBatch(match[1], `Funding wallet transfer failed: ${note}`);
      if (outcomeStep.dispatchBatchId) await this.webhooks.dispatchBatchWebhook(outcomeStep.dispatchBatchId);
      const current = await this.prisma.disbursementBatch.findUnique({ where: { id: match[1] }, select: { id: true, status: true } });
      if (current) batch = { batchId: current.id, status: current.status };
    }
    return { transferId: transfer.id, status: transfer.status, amount: transfer.amount, reference: transfer.reference, batch };
  }

  private async reconcile(adminId: string) {
    const ledger = await this.ledger.ledgerTotals();
    const real = await this.adminService.getKitovuWalletBalances(adminId, {});
    const diff = (actual: number | null, expected: number) => (actual === null ? null : actual - expected);
    const expectedDisbursement = ledger.disbursement + ledger.inFlightPayouts;
    const transferring = ledger.openTransfers.reduce((sum, t) => sum + t.amount, 0);
    return {
      toDate: real.toDate,
      currency: 'RWF',
      collection: {
        kitovuAvailable: real.collection.available,
        ledgerTotal: ledger.collection,
        difference: diff(real.collection.available, ledger.collection),
        error: real.collection.error,
      },
      disbursement: {
        kitovuAvailable: real.disbursement.available,
        ledgerTotal: ledger.disbursement,
        inFlightPayouts: ledger.inFlightPayouts,
        expected: expectedDisbursement,
        difference: diff(real.disbursement.available, expectedDisbursement),
        error: real.disbursement.error,
      },
      openTransfers: ledger.openTransfers,
      note: transferring
        ? `${transferring} RWF is in transfers with an unknown outcome: it left the ledger's collection side but is not yet on the disbursement side. Resolve them with ADM_LDGXFR_9V1W.`
        : 'A positive difference is money in KitovuPay that no ledger account owns; a negative one means the ledger promises more than KitovuPay holds.',
      accounts: ledger.accounts,
    };
  }

  private async setFees(adminId: string, payload: Record<string, unknown>) {
    const update: { payoutFee?: number; collectionFeeBps?: number } = {};
    if (payload.payoutFee !== undefined) {
      if (typeof payload.payoutFee !== 'number' || !Number.isSafeInteger(payload.payoutFee) || payload.payoutFee < 0) {
        throw new BadRequestException('payoutFee must be a whole number >= 0 (RWF)');
      }
      update.payoutFee = payload.payoutFee;
    }
    if (payload.collectionFeeBps !== undefined) {
      const bps = payload.collectionFeeBps;
      if (typeof bps !== 'number' || !Number.isInteger(bps) || bps < 0 || bps >= 5000) {
        throw new BadRequestException('collectionFeeBps must be a whole number from 0 to 4999 (300 = 3%)');
      }
      update.collectionFeeBps = bps;
    }
    if (Object.keys(update).length === 0) {
      return { provider: 'kitovupay', ...(await this.ledger.getKitovuFees()) };
    }
    const fees = await this.ledger.setKitovuFees(update);
    await this.logAction(adminId, 'SET_KITOVUPAY_FEES', 'KITOVUPAY', JSON.stringify(fees));
    return { provider: 'kitovupay', ...fees, message: 'KitovuPay fees updated' };
  }

  private async logAction(adminId: string, action: string, targetId: string, note: string) {
    await this.prisma.adminAction.create({
      data: { adminId, action, targetType: 'Ledger', targetId, note: note.slice(0, 2000) },
    });
  }
}
