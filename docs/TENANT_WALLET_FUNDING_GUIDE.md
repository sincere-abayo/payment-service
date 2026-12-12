# Tenant Guide: How Payouts Are Funded

**Base URL:** `https://payments.transpip.com`

This guide covers payouts and withdrawals routed to KitovuPay (`provider: "kitovupay"`). It explains where the money comes from, the fees, and how to make one call that collects from a payer and then pays several people.

> **Upgrading an existing integration?** Start with
> [TENANT_BACKEND_CHANGES_LEDGER_2026-12.md](TENANT_BACKEND_CHANGES_LEDGER_2026-12.md).
>
> Related: [Disbursement & withdrawal guide](TENANT_DISBURSEMENT_GUIDE.md) ·
> [Payout status guide](TENANT_DISBURSEMENT_STATUS_GUIDE.md) ·
> [Application guideline](TENANT_APPLICATION_GUIDELINE.md)

---

## 1. Summary

- You have **two balances** with us:
  - **collection**: what you have collected;
  - **disbursement**: what is available for payouts.

  Check them with `LDG_BAL_1K2L`.
- A payout (`DSB_INIT_3C4D`) can be funded in two ways:
  - **From your balance** (`autoCollect: false`, the default). If your disbursement balance is short, the missing amount is **moved automatically** from your collection balance.
  - **Collect first** (`autoCollect: true`). We ask a `fundingPhone` to pay. Once the payer approves, the money is moved and every payout is sent, with no further calls from you.
- **Fees:**
  - **400 RWF per payout**, on any amount. By default it is deducted from what the recipient receives.
  - **3% per collection.** With `autoCollect`, the payer covers it by default.
- Use `DSB_QUOTE_6H7J` to see the exact figures before you send anything.

## 2. Fees

| Fee | Amount | Who pays by default | Options |
|---|---|---|---|
| Payout fee | 400 RWF per recipient | `payoutFeeBearer: "RECIPIENT"`: deducted from the recipient's amount | `"SENDER"`: your balance pays amount + 400 |
| Collection fee | 3% of the collected amount | `collectionFeeBearer: "PAYER"` (autoCollect only): the funding phone pays amount + 3% | — |

With `RECIPIENT`, every recipient amount must be **more than 400 RWF**.

### Worked example: 500 000 RWF to 3 people, payer covers 3%, recipients cover 400

| Recipient | You send | Fee | Recipient receives |
|---|---|---|---|
| 0781111111 | 200 000 | 400 | **199 600** |
| 0782222222 | 200 000 | 400 | **199 600** |
| 0733333333 | 100 000 | 400 | **99 600** |
| **Total** | **500 000** | 1 200 | 498 800 |

The funding phone is asked for **515 464 RWF**:
- 500 000 for the payouts;
- 15 464 collection fee.

Why not 515 000? The 3% is taken from the amount collected. 3% of 515 000 is 15 450, which leaves only 499 550, so 450 RWF short. We gross the amount up so that exactly 500 000 arrives.

## 3. Option A: pay from your balance (`autoCollect: false`)

```json
{
  "apiKey": "<YOUR_TENANT_API_KEY>",
  "idempotencyKey": "payroll-2026-12-31",
  "userPseudoId": "user-123",
  "totalAmount": 500000,
  "payoutFeeBearer": "RECIPIENT",
  "recipients": [
    { "phone": "0781111111", "amount": 200000 },
    { "phone": "0782222222", "amount": 200000 },
    { "phone": "0733333333", "amount": 100000 }
  ]
}
```

What happens:

1. We work out what this batch needs from your disbursement balance: 500 000 in this example.
2. If your disbursement balance is short, the difference is moved from your collection balance.
3. If both balances together are still not enough, the request is rejected with **HTTP 400** `Insufficient balance: …` and nothing is created or sent.
4. The cost of each payout is reserved straight away, so two batches cannot spend the same money.
5. If a payout fails, its reservation is returned to your disbursement balance.

## 4. Option B: collect first, then pay (`autoCollect: true`)

Use this when the person funding the payouts pays from their phone at the moment of sending, for example "pay 500 000 to these 3 people".

```json
{
  "apiKey": "<YOUR_TENANT_API_KEY>",
  "idempotencyKey": "payout-order-8841",
  "userPseudoId": "user-123",
  "totalAmount": 500000,
  "autoCollect": true,
  "fundingPhone": "0788111111",
  "fundingName": "Jean Mugabo",
  "collectionFeeBearer": "PAYER",
  "payoutFeeBearer": "RECIPIENT",
  "recipients": [
    { "phone": "0781111111", "amount": 200000 },
    { "phone": "0782222222", "amount": 200000 },
    { "phone": "0733333333", "amount": 100000 }
  ]
}
```

Response (abridged):

```json
{
  "batchId": "0c4b8e06-…",
  "status": "AWAITING_FUNDING",
  "autoCollect": true,
  "fundingCollectionId": "ac035010-…",
  "totalAmount": 500000,
  "totalPayoutFees": 1200,
  "recipientsReceive": 498800,
  "funding": { "collectionFeeBearer": "PAYER", "payerPays": 515464, "collectionFee": 15464 },
  "recipients": [
    { "phone": "0781111111", "requestedAmount": 200000, "payoutFee": 400, "receives": 199600 }
  ],
  "message": "0788111111 will be asked to approve 515464 RWF; the 3 payouts start automatically once it is paid."
}
```

Batch status:

| Status | Meaning |
|---|---|
| `AWAITING_FUNDING` | Waiting for the funding phone to approve the payment |
| `PROCESSING` | Paid; payouts are being sent |
| `COMPLETED` / `PARTIALLY_FAILED` | Final. Check each job, as for any batch |
| `FUNDING_FAILED` | The payer did not pay (declined, timed out, insufficient funds). **No payout was sent.** Every job is `FAILED` with the reason. |
| `FUNDING_ON_HOLD` | Paid, but our internal transfer needs a manual check by operations. Payouts start once it is confirmed. Do **not** resubmit. |

You get **one** `batch.completed` webhook at the end, including when funding fails. No separate `collection.completed` webhook is sent for the funding collection.

If some payouts fail after funding, their money goes back to your **disbursement balance**, not to the payer. You can resend it to the corrected recipients with `autoCollect: false`. If the funding collection succeeds but a later step is refused, the collected money stays in your **collection balance**.

## 5. Preview: `DSB_QUOTE_6H7J`

`DSB_QUOTE_6H7J` takes the same body as `DSB_INIT_3C4D`; `idempotencyKey` and `userPseudoId` are not needed. It creates nothing. It returns:
- the fee breakdown;
- what each recipient receives;
- for `autoCollect: true`, what the payer pays;
- for `autoCollect: false`, your balances and how much would be moved from collection.

Show these figures to your user before they confirm.

## 6. Balances and history

| Command | Body | Returns |
|---|---|---|
| `LDG_BAL_1K2L` | `{ "apiKey" }` | `{ currency: "RWF", collection, disbursement, total }` |
| `LDG_HIST_3M4N` | `{ "apiKey", "wallet"?: "COLLECTION"\|"DISBURSEMENT", "limit"?: 1-200, "before"?: ISO date }` | `{ entries: [...] }`, newest first |

Entry reasons:

| Reason | Meaning |
|---|---|
| `COLLECTION_RECEIVED` | A successful collection, net of the 3% fee |
| `TRANSFER_OUT` / `TRANSFER_IN` | Money moved from collection to disbursement |
| `TRANSFER_REVERSAL` | A refused move was returned to collection |
| `PAYOUT_HOLD` | A payout's cost reserved |
| `PAYOUT_REFUND` | A failed payout's reservation returned |
| `OPENING_BALANCE` / `ADJUSTMENT` | Entries posted by operations |

Ordinary collections (`COL_INIT_8A9B`) credit your collection balance with the amount **minus 3%**.

## 7. Withdrawals

`WDR_INIT_5E6F` works like Option A for one recipient:
- it is paid from your balance, with an automatic shortfall move;
- `payoutFeeBearer` defaults to `RECIPIENT`, so a 5 000 RWF withdrawal delivers 4 600.

The response includes `providerFee`, `totalChargedToTenant` and `amountToRecipient`.

## 8. Backend checklist

- [ ] Read `requestedAmount`, `providerFee` and `amount` (= what the recipient received) on each job, from `DSB_STATUS_4E5F` or the webhook.
- [ ] Match jobs to your records on `requestedAmount` (the amount you sent), not `amount`.
- [ ] Handle the new batch statuses `AWAITING_FUNDING`, `FUNDING_FAILED` and `FUNDING_ON_HOLD`; `FUNDING_FAILED` is terminal.
- [ ] With `payoutFeeBearer: "RECIPIENT"`, block recipient amounts of 400 RWF or less.
- [ ] Treat HTTP 409 `…unknown outcome…` as "contact operations", not as retryable.
- [ ] Treat HTTP 400 `Insufficient balance` as "top up first", not as a retryable error.
- [ ] On `FUNDING_FAILED`, ask the payer to try again with a **new** `idempotencyKey`.
- [ ] Never resubmit a batch that is `AWAITING_FUNDING`, `PROCESSING` or `FUNDING_ON_HOLD`.

## 9. FAQ

**Can the platform cover the fees instead?** `payoutFeeBearer: "PLATFORM"` and `collectionFeeBearer: "PLATFORM"` are available only when agreed with operations, and only while the platform's own balance can cover them.

**How long does the payer have to approve?** The mobile-money prompt follows the operator's usual timeout. A collection with no answer is failed after 24 hours, which makes the batch `FUNDING_FAILED`.

**Does a failed payout cost me the 400?** No. The whole reservation, including the fee, is returned to your disbursement balance.
