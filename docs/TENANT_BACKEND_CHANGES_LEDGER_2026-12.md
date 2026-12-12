# Tenant Backend Changes: Balances, Payout Fees and Collect-then-Pay

**Applies from:** 12 December 2026 · **Base URL:** `https://payments.transpip.com`
**Affects:** payouts and withdrawals routed to KitovuPay (`provider: "kitovupay"`).
Payouts on XentriPay (`provider: "xentry"`) are unchanged.

This document lists what your backend must change to keep working, and what it can
add. Read sections 1–6 before your next release: they change amounts, statuses and
errors you already handle.

> Full explanations: [Wallet funding guide](TENANT_WALLET_FUNDING_GUIDE.md) ·
> [Disbursement guide](TENANT_DISBURSEMENT_GUIDE.md) ·
> [Payout status guide](TENANT_DISBURSEMENT_STATUS_GUIDE.md) ·
> [All December changes](TENANT_API_CHANGES_2026-12.md)

---

## At a glance

| # | Change | Action required? |
|---|---|---|
| 1 | A 400 RWF payout fee is deducted from what each recipient receives | **Yes**: update amounts shown to users, or send `payoutFeeBearer: "SENDER"` |
| 2 | Recipient amounts of 400 RWF or less are rejected (default fee mode) | **Yes**, if you send small payouts |
| 3 | Payouts are paid from **your** balance; a short balance is refused with HTTP 400 at request time | **Yes**: handle the new error |
| 4 | Job `amount` now means "what the recipient received"; new `requestedAmount`, `providerFee`, `totalCharged` | **Yes**, if you reconcile on `amount` |
| 5 | New batch statuses `AWAITING_FUNDING`, `FUNDING_FAILED`, `FUNDING_ON_HOLD` | **Yes**: polling loops must stop on `FUNDING_FAILED` |
| 6 | Collections credit your balance net of the 3% collection fee | Only if you track your own balance |
| 7 | New `autoCollect` mode: one call collects from a payer, then pays everyone | No (new feature) |
| 8 | New commands `DSB_QUOTE_6H7J`, `LDG_BAL_1K2L`, `LDG_HIST_3M4N` | No (new features) |
| 9 | New response and webhook fields (fee breakdown, balances, funding) | No (additive) |

---

## 1. Recipients receive the amount minus 400 RWF: **action required**

By default every KitovuPay payout carries a **400 RWF fee that the recipient pays**
(`payoutFeeBearer: "RECIPIENT"`).

| You send | Recipient receives | Your balance is charged |
|---|---|---|
| `amount: 200000` | 199 600 | 200 000 |
| `amount: 5000` (withdrawal) | 4 600 | 5 000 |

Choose who pays the fee with the new optional field `payoutFeeBearer` on
`DSB_INIT_3C4D` and `WDR_INIT_5E6F`:

| `payoutFeeBearer` | Recipient receives | Your balance is charged |
|---|---|---|
| `"RECIPIENT"` (default) | `amount − 400` | `amount` |
| `"SENDER"` | `amount` | `amount + 400` |
| `"PLATFORM"` | `amount` | `amount`. Only when agreed with operations |

**What to change**

- Anywhere your app tells a user "you will receive X", show `amount − 400`. Better,
  show `receives` from `DSB_QUOTE_6H7J` (§8), because the fee is configurable.
- If your product promises the recipient the full amount (for example payroll), send
  `"payoutFeeBearer": "SENDER"`.
- Do not hardcode 400 or 3%. Read `payoutFeePerRecipient` and
  `funding.collectionFeePercent` from the quote or initiation response.

## 2. Small payouts are rejected: **action required if you send them**

With `payoutFeeBearer: "RECIPIENT"`, each recipient amount must be **more than
400 RWF**. Otherwise the request fails with HTTP 400 and nothing is created:

```text
recipients[0].amount must be more than the 400 RWF payout fee, which is deducted from it (payoutFeeBearer RECIPIENT)
```

Validate this in your own form, or send `payoutFeeBearer: "SENDER"` for small amounts.

## 3. Payouts are paid from your balance: **action required**

You now have two balances with us:
- **collection**: what you have collected;
- **disbursement**: what is available for payouts.

When you call `DSB_INIT_3C4D` or `WDR_INIT_5E6F` (without `autoCollect`):

1. We compute what the batch costs you (the sum of the "your balance is charged"
   column in §1).
2. If your disbursement balance is short, the missing amount is **moved
   automatically** from your collection balance.
3. If both balances together are still short, the request fails **immediately**:

   ```text
   HTTP 400
   Insufficient balance: this payout needs 500000 RWF; you have 120000 RWF in disbursement and 50000 RWF in collection. Top up, or use autoCollect with a fundingPhone.
   ```

   No batch is created and nothing is sent.
4. The cost of every payout is reserved when the batch is accepted. If a payout
   later fails, its full reservation (including the fee) is returned to your
   disbursement balance.

Two more errors are possible at request time:

| HTTP | `message` starts with | Meaning | What to do |
|---|---|---|---|
| 400 | `Insufficient balance:` | Not enough money in your two balances | Do **not** retry automatically. Top up (collect more) or use `autoCollect` |
| 400 | `Could not move … RWF from collection to disbursement:` | The automatic move was refused by the provider | Retry later with the **same** `idempotencyKey`; escalate if it repeats |
| 409 | `Moving … RWF from collection to disbursement has an unknown outcome` | Operations must confirm the move | Do not retry. Contact operations with the transfer reference in the message |

**What changed for you:** before, a short platform wallet made jobs fail later with
`failReason` containing `Insufficient Funds`. That now shows up as the HTTP 400
above, before anything is created. Keep handling the old `failReason` too: it can
still happen if the provider wallet itself is short.

## 4. Job amounts have new meanings: **action required if you reconcile on `amount`**

For KitovuPay batches, every job in `DSB_STATUS_4E5F`, `WDR_STATUS_7G8H`,
`TNT_BTCHSTS_2C2D` and the completion webhooks now has:

| Field | Meaning | Example (200 000, `RECIPIENT`) |
|---|---|---|
| `requestedAmount` | The amount you put in `recipients[].amount` | 200000 |
| `amount` | **What was sent to the recipient** | 199600 |
| `providerFee` | The payout fee for this job | 400 |
| `totalCharged` | What this job cost your balance (status commands only) | 200000 |

The batch also has `providerFee` (sum of fees), `totalChargedToTenant` (what the
batch cost your balance) and `payoutFeeBearer`.

**What to change**

- Match jobs to your records with **`requestedAmount`**, not `amount`. It always
  equals the amount you sent.
- Use `amount` for "recipient received".
- Older batches and XentriPay batches have `requestedAmount` equal to `amount` and
  `providerFee: 0`, so the same code works for both.

**Withdrawal initiation is different:** the `WDR_INIT_5E6F` response keeps `amount`
equal to the requested amount. What the recipient gets is `amountToRecipient`.

## 5. New batch statuses: **action required**

| Status | Terminal? | Meaning | Your action |
|---|---|---|---|
| `AWAITING_FUNDING` | No | `autoCollect` batch waiting for the payer to approve | Keep polling; do not resubmit |
| `FUNDING_FAILED` | **Yes** | The payer did not pay. **No payout was sent**; every job is `FAILED` | Ask the payer to try again with a **new** `idempotencyKey` |
| `FUNDING_ON_HOLD` | No | Paid, but the internal move needs a manual check by operations | Keep polling; do not resubmit |

These only occur on `autoCollect` batches, but update your shared code now:

- Stop polling on `COMPLETED`, `PARTIALLY_FAILED` **or `FUNDING_FAILED`**. A loop
  that waits only for the first two never ends on a declined funding payment.
- Do not treat an unknown status as an error; keep polling.
- The `batch.completed` webhook can carry `"status": "FUNDING_FAILED"`.

```js
const TERMINAL = new Set(['COMPLETED', 'PARTIALLY_FAILED', 'FUNDING_FAILED']);
const DO_NOT_RESUBMIT = new Set(['PENDING', 'PROCESSING', 'AWAITING_FUNDING', 'FUNDING_ON_HOLD']);
```

## 6. Collections credit your balance net of 3%

A successful KitovuPay collection (`COL_INIT_8A9B`) adds the collected amount
**minus the 3% collection fee** (rounded up) to your collection balance. A 1 000 RWF
collection adds 970. Collection requests and responses are unchanged.

If your system tracks how much you can pay out, use `LDG_BAL_1K2L` (§8) as the
source of truth instead of summing your own collections.

---

## 7. New: collect from a payer, then pay several people (`autoCollect`)

Add these fields to `DSB_INIT_3C4D`:

| Field | Type | Required | Meaning |
|---|---|---|---|
| `autoCollect` | boolean | ⬜ (default `false`) | `true` = collect first, then pay |
| `fundingPhone` | string | ✅ with `autoCollect` | MTN or Airtel Rwanda number of the payer |
| `fundingName` | string | ⬜ | Payer name, up to 120 characters |
| `collectionFeeBearer` | `"PAYER"` \| `"PLATFORM"` | ⬜ (default `"PAYER"`) | Who pays the 3%. `PLATFORM` only when agreed with operations |
| `payoutFeeBearer` | see §1 | ⬜ | Who pays the 400 per payout |

Example: the payer sends 500 000 to three people. The payer covers the 3% and each
recipient covers the 400.

```json
{
  "apiKey": "<TENANT_KEY>",
  "idempotencyKey": "payout-order-8841",
  "userPseudoId": "user-123",
  "totalAmount": 500000,
  "autoCollect": true,
  "fundingPhone": "0788111111",
  "fundingName": "Jean Mugabo",
  "recipients": [
    { "phone": "0781111111", "amount": 200000 },
    { "phone": "0782222222", "amount": 200000 },
    { "phone": "0733333333", "amount": 100000 }
  ]
}
```

Result:
- The payer is asked to approve **515 464 RWF**: 500 000 plus the 15 464 fee. The
  fee is grossed up so exactly 500 000 is left after 3% is taken from what is
  collected.
- The batch starts as `AWAITING_FUNDING`.
- Once the payer approves, it moves to `PROCESSING` and the payouts go out
  automatically, with no further call from you.
- Recipients receive 199 600, 199 600 and 99 600.
- You get **one** `batch.completed` webhook at the end, including when funding
  fails. No `collection.completed` webhook is sent for the funding payment.
- Your balances end where they started.

`autoCollect` is only available when payouts are routed to KitovuPay. Otherwise the
request fails with `autoCollect is only available when disbursements are routed to KitovuPay`.

## 8. New commands

| Command | Body | Returns |
|---|---|---|
| `DSB_QUOTE_6H7J` | Same body as `DSB_INIT_3C4D`; `idempotencyKey` and `userPseudoId` not needed | Fee breakdown, per-recipient `receives`, `funding.payerPays` (autoCollect) or `fromBalance` (balance mode). Creates nothing |
| `LDG_BAL_1K2L` | `{ "apiKey" }` | `{ "currency": "RWF", "collection", "disbursement", "total" }` |
| `LDG_HIST_3M4N` | `{ "apiKey", "wallet"?: "COLLECTION" \| "DISBURSEMENT", "limit"?: 1–200, "before"?: ISO date }` | `{ "entries": [...] }`, newest first |

Quote response for the example in §7 (abridged):

```json
{
  "provider": "kitovupay",
  "autoCollect": true,
  "payoutFeeBearer": "RECIPIENT",
  "payoutFeePerRecipient": 400,
  "totalAmount": 500000,
  "totalPayoutFees": 1200,
  "recipientsReceive": 498800,
  "tenantDisbursementDebit": 500000,
  "platformPaysPayoutFees": 0,
  "funding": {
    "collectionFeeBearer": "PAYER",
    "collectionFeePercent": 3,
    "payerPays": 515464,
    "collectionFee": 15464,
    "platformPaysCollectionFee": 0
  },
  "recipients": [
    { "phone": "0781111111", "requestedAmount": 200000, "payoutFee": 400, "receives": 199600 },
    { "phone": "0782222222", "requestedAmount": 200000, "payoutFee": 400, "receives": 199600 },
    { "phone": "0733333333", "requestedAmount": 100000, "payoutFee": 400, "receives": 99600 }
  ]
}
```

With `autoCollect: false`, `funding` is replaced by:

```json
"fromBalance": {
  "disbursementBalance": 120000,
  "collectionBalance": 450000,
  "autoMovedFromCollection": 380000,
  "enoughBalance": true
}
```

## 9. New response and webhook fields (additive)

| Where | New fields |
|---|---|
| `DSB_INIT_3C4D` response (KitovuPay) | The quote breakdown above, plus `autoCollect` and `balances` (balance mode) or `fundingCollectionId` (autoCollect) |
| `WDR_INIT_5E6F` response (KitovuPay) | `payoutFeeBearer`, `providerFee`, `totalChargedToTenant`, `amountToRecipient`, `balances` |
| `DSB_STATUS_4E5F` / `WDR_STATUS_7G8H` / `TNT_BTCHSTS_2C2D` | Batch: `payoutFeeBearer`; for autoCollect, `autoCollect` and `funding: { collectionId, phone, status, payerPays, collectionFee, collectionFeeBearer, failReason }`. Jobs: see §4 |
| `batch.completed` / `withdrawal.completed` webhook | `providerFee`, `totalChargedToTenant`, `payoutFeeBearer`; for autoCollect, `autoCollect`, `fundingCollectionId`, `fundingAmount`, `fundingFee`, `collectionFeeBearer`. Jobs: `requestedAmount`, `amount`, `providerFee` |

The `message` of a balance-mode `DSB_INIT_3C4D` is now
`Batch accepted. N payouts queued, X RWF held from your disbursement balance.`
Do not parse it.

---

## 10. Suggested backend changes, step by step

1. **Types and storage.** Add `requestedAmount`, `providerFee` and `totalCharged` to
   your payout job model. Add `payoutFeeBearer`, `providerFee`,
   `totalChargedToTenant`, and for autoCollect `fundingCollectionId`, `payerPays`
   and `collectionFee` to your batch model.
2. **Status handling.** Add `AWAITING_FUNDING`, `FUNDING_FAILED` and
   `FUNDING_ON_HOLD` to your status enum. Update polling and the webhook handler to
   treat `FUNDING_FAILED` as terminal (§5).
3. **Amounts in the UI.** Before the user confirms, call `DSB_QUOTE_6H7J` and show
   each recipient's `receives`, the total fees, and for autoCollect the payer's
   `payerPays`.
4. **Fee choice.** Decide per product whether recipients pay the 400 (default) or
   you do (`"SENDER"`), and send `payoutFeeBearer` explicitly so a future default
   change cannot surprise you.
5. **Validation.** With `RECIPIENT`, reject recipient amounts ≤ 400 in your own form.
6. **Errors.** Map HTTP 400 `Insufficient balance:` to a "top up first" message,
   never to an automatic retry. Treat 409 `…unknown outcome…` as "contact
   operations".
7. **Reconciliation.** Match jobs on `requestedAmount`; record `amount` as paid to
   the recipient; reconcile your available money with `LDG_BAL_1K2L` and
   `LDG_HIST_3M4N`.
8. **autoCollect (optional).** Send `autoCollect`, `fundingPhone` and
   `fundingName`. Show "waiting for payer approval" while `AWAITING_FUNDING`. On
   `FUNDING_FAILED`, offer a retry with a new `idempotencyKey`.

```js
async function payOut(order) {
  const body = {
    totalAmount: order.total,
    payoutFeeBearer: 'RECIPIENT',
    recipients: order.lines.map((l) => ({ phone: l.phone, amount: l.amount, name: l.name })),
  };

  const quote = await call('DSB_QUOTE_6H7J', body);
  if (quote.fromBalance && !quote.fromBalance.enoughBalance) {
    throw new UserError('Not enough balance. Collect more funds or use pay-from-phone.');
  }
  // show quote.recipients[i].receives and quote.totalPayoutFees to the user here

  try {
    return await call('DSB_INIT_3C4D', { ...body, idempotencyKey: `payout_${order.id}_1`, userPseudoId: order.userId });
  } catch (err) {
    if (err.message.startsWith('Insufficient balance:')) throw new UserError('Not enough balance.');
    throw err;
  }
}
```

## 11. Release checklist

- [ ] Recipients are shown `amount − fee` (or `receives` from the quote), or you send `payoutFeeBearer: "SENDER"`.
- [ ] Recipient amounts ≤ 400 are blocked when `payoutFeeBearer` is `RECIPIENT`.
- [ ] HTTP 400 `Insufficient balance:` is handled and never retried automatically.
- [ ] HTTP 409 `…unknown outcome…` is escalated to operations.
- [ ] Jobs are matched on `requestedAmount`; `amount` is treated as "recipient received".
- [ ] Polling and webhooks treat `FUNDING_FAILED` as terminal; `AWAITING_FUNDING` and `FUNDING_ON_HOLD` are never resubmitted.
- [ ] Available funds are read from `LDG_BAL_1K2L`, not computed from collections.
- [ ] (Optional) `DSB_QUOTE_6H7J` is called before the user confirms.
- [ ] (Optional) `autoCollect` is used where the payer funds the payouts from their phone.
