# Tenant Guide — How Payouts Are Funded

**Base URL:** `https://payments.transpip.com` · **Applies from:** 10 December 2026

This guide explains where the money for your payouts and withdrawals comes from, what
happens when there is not enough, and what you should do about it. It applies to
payments routed to KitovuPay (`provider: "kitovupay"`).

> Related: [Disbursement & withdrawal guide](TENANT_DISBURSEMENT_GUIDE.md) ·
> [Payout status guide](TENANT_DISBURSEMENT_STATUS_GUIDE.md) ·
> [Application guideline](TENANT_APPLICATION_GUIDELINE.md) ·
> [December 2026 changes](TENANT_API_CHANGES_2026-12.md)

---

## 1. Summary

- Payouts (`DSB_INIT_3C4D`) and withdrawals (`WDR_INIT_5E6F`) are paid from the
  platform's **disbursement wallet** at KitovuPay — not from your customers, and not
  from a sender phone.
- Money you collect (`COL_INIT_8A9B`) lands in a separate **collection wallet**.
  It does **not** fund payouts automatically.
- The platform operator moves money from the collection wallet to the disbursement
  wallet. **Tenants cannot trigger this transfer through the API** and there is no
  balance command for tenants.
- If the disbursement wallet does not hold enough, the payout **fails** — nothing is
  sent to the recipient. Contact operations to top up, then resubmit.

## 2. How money flows

```
 Customers ──COL_INIT_8A9B──▶ COLLECTION wallet
                                    │
                                    │  wallet transfer (operator only)
                                    ▼
                             DISBURSEMENT wallet ──DSB_INIT_3C4D / WDR_INIT_5E6F──▶ Recipients
```

| Wallet | Filled by | Used for |
|---|---|---|
| Collection | Successful collections, minus KitovuPay's collection fee | Source for operator top-ups |
| Disbursement | Operator transfers from the collection wallet | Every payout and withdrawal |

Points to note:

- **Fees reduce what arrives.** KitovuPay deducts its fee before crediting the
  collection wallet, so collecting 1 000 RWF makes less than 1 000 RWF available.
- **Funding is not instant.** A successful collection only becomes payout money after
  the operator moves it. Plan large payout runs with operations in advance.
- **The disbursement wallet is shared.** It is held at the platform level; agree your
  funding and settlement arrangement with the operator.

## 3. When the wallet runs short

The service does not reject a payout up front for low balance — it cannot see the
wallet balance. The payout is submitted, KitovuPay refuses it, and the job ends as
`FAILED`. **No money is sent** to that recipient.

Recognise it from the job's `failReason` (via `DSB_STATUS_4E5F`, `WDR_STATUS_7G8H` or
the `batch.completed` / `withdrawal.completed` webhook). It contains
**`Insufficient Funds`**, for example:

```text
KitovuPay disbursement rejected: KitovuPay HTTP 400: Insufficient Funds …
```

In a multi-recipient batch, some payouts may succeed and later ones fail as the
balance runs out; the batch then ends `PARTIALLY_FAILED`. Always check each job.

## 4. What to do

1. **Do not retry automatically.** Retrying an underfunded payout fails again.
2. **Contact operations** with the `batchId`s and the total amount you need to pay.
3. **Wait for confirmation** that the disbursement wallet has been topped up.
4. **Resubmit only the failed recipients** in a new `DSB_INIT_3C4D` / `WDR_INIT_5E6F`
   request with a **new `idempotencyKey`**. Reusing the old key returns the old,
   failed batch.

```json
{
  "apiKey": "<YOUR_TENANT_API_KEY>",
  "idempotencyKey": "payout-2026-12-10-retry-1",
  "userPseudoId": "user-123",
  "totalAmount": 1500,
  "recipients": [
    { "phone": "0788000001", "amount": 1500, "name": "Jane Doe" }
  ]
}
```

Never resubmit a job that is still `QUEUED` or `PROCESSING`, or one that failed with
`Provider status not confirmed within 24 hours` — it may still be paid. Ask
operations first.

## 5. Backend checklist

There are **no new commands to call**. The work is only in how your backend handles a
failed payout:

- [ ] **Detect it.** When you read a job (`DSB_STATUS_4E5F`, `WDR_STATUS_7G8H`, or the
      `batch.completed` / `withdrawal.completed` webhook), check whether `failReason`
      contains `Insufficient Funds`. Match on that phrase, not the full message.
- [ ] **Handle per recipient.** A batch can end `PARTIALLY_FAILED`. Update each job
      separately; do not mark the whole batch as paid or as failed.
- [ ] **Exclude it from auto-retry.** If you retry failed payouts automatically, skip this
      case; it keeps failing until the wallet is topped up.
- [ ] **Alert a person.** Send an alert or open a manual-review item with the `batchId`
      and the amount, so someone contacts operations.
- [ ] **Resubmit after top-up.** After operations confirms the top-up, send only the
      failed recipients, with a **new** `idempotencyKey`. A person can trigger this
      (for example a "resend" button) or a job can.
- [ ] **Guard against double payment.** Never resubmit a job that is `QUEUED`,
      `PROCESSING`, or failed with `Provider status not confirmed within 24 hours`.

If your backend already handles failed payouts properly, the minimum change is the
first, third and fourth items: detect `Insufficient Funds`, skip auto-retry, alert a
person.

## 6. Good practice

- **Tell operations before large payout runs** (salaries, end-of-month), with the
  date and expected total, so the wallet is funded in time.
- **Alert on `Insufficient Funds`** in your monitoring so it reaches a person quickly.
- **Keep your own ledger** of collected and paid-out amounts per `userPseudoId`; the
  service does not keep a per-tenant balance.
- **Reconcile** with `TNT_LSTBTCH_1A1B` and the job fields `amount`, `status`,
  `mtnRef` and `failReason`.

## 7. FAQ

**Can I check the wallet balance?** No. Balances are only visible to the operator.

**Can I move my collections into payouts myself?** No. Wallet transfers are an
operator action, so that payout funding stays under one controlled process.

**Do collections pay out automatically?** No. Collected money stays in the collection
wallet until the operator moves it.

**Does a failed payout cost anything?** No money is sent when KitovuPay refuses a
payout for insufficient funds.
