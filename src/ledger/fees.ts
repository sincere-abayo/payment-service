import { CollectionFeeBearer, PayoutFeeBearer } from '@prisma/client';

/** KitovuPay fee settings (ProviderFeeConfig row for KITOVUPAY). */
export type KitovuFees = {
  /** Flat fee per payout, RWF. */
  payoutFee: number;
  /** Collection fee in basis points (300 = 3%). */
  collectionFeeBps: number;
};

/** Fee KitovuPay keeps from a collection of `gross`. Rounded up so the ledger never over-credits. */
export function collectionFee(gross: number, bps: number): number {
  return Math.ceil((gross * bps) / 10_000);
}

/** Smallest gross collection whose net (gross minus fee) is at least `net`. */
export function grossUpCollection(net: number, bps: number): number {
  if (bps <= 0) return net;
  let gross = Math.ceil((net * 10_000) / (10_000 - bps));
  while (gross - collectionFee(gross, bps) < net) gross += 1;
  while (gross > net && gross - 1 - collectionFee(gross - 1, bps) >= net) gross -= 1;
  return gross;
}

export type PayoutLine = {
  /** What the tenant asked to pay this recipient. */
  requestedAmount: number;
  /** Sent to KitovuPay = what the recipient receives. */
  amount: number;
  /** KitovuPay fee for this payout. */
  providerFee: number;
  /** Debited from the tenant's DISBURSEMENT account. */
  tenantCharge: number;
  /** Debited from the platform's DISBURSEMENT account (PLATFORM bearer). */
  platformCharge: number;
};

/**
 * Splits one requested payout into what the recipient gets and who pays the fee.
 * KitovuPay debits amount + fee from the disbursement wallet, so the wallet
 * always loses tenantCharge + platformCharge == amount + providerFee.
 */
export function payoutLine(requested: number, bearer: PayoutFeeBearer, fee: number): PayoutLine {
  switch (bearer) {
    case PayoutFeeBearer.RECIPIENT:
      return { requestedAmount: requested, amount: requested - fee, providerFee: fee, tenantCharge: requested, platformCharge: 0 };
    case PayoutFeeBearer.SENDER:
      return { requestedAmount: requested, amount: requested, providerFee: fee, tenantCharge: requested + fee, platformCharge: 0 };
    case PayoutFeeBearer.PLATFORM:
      return { requestedAmount: requested, amount: requested, providerFee: fee, tenantCharge: requested, platformCharge: fee };
  }
}

export type FundingQuote = {
  /** Total the funding phone is asked to pay. */
  payerPays: number;
  /** KitovuPay's collection fee inside payerPays. */
  collectionFee: number;
  /** What actually lands in the collection wallet (payerPays - collectionFee). */
  netCollected: number;
  /** Platform top-up when the platform bears the collection fee. */
  platformCollectionSubsidy: number;
  /** Moved collection -> disbursement for this batch (== tenant DISBURSEMENT need). */
  transferAmount: number;
};

/** How much to collect from the funding phone so the tenant's payout need is fully covered. */
export function fundingQuote(need: number, bearer: CollectionFeeBearer, bps: number): FundingQuote {
  if (bearer === CollectionFeeBearer.PAYER) {
    const gross = grossUpCollection(need, bps);
    const fee = collectionFee(gross, bps);
    return {
      payerPays: gross,
      collectionFee: fee,
      netCollected: gross - fee,
      platformCollectionSubsidy: 0,
      transferAmount: need,
    };
  }
  const fee = collectionFee(need, bps);
  return {
    payerPays: need,
    collectionFee: fee,
    netCollected: need - fee,
    platformCollectionSubsidy: fee,
    transferAmount: need,
  };
}
