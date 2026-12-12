# Tenant Disbursement & Withdrawal Status and Failure Guide

How your backend tracks disbursement and withdrawal payouts to a final result,
and how to handle failures — for both providers (KitovuPay and XentriPay).

> Request formats are in [TENANT_DISBURSEMENT_GUIDE.md](TENANT_DISBURSEMENT_GUIDE.md).
> Wallet funding and `Insufficient Funds`: [TENANT_WALLET_FUNDING_GUIDE.md](TENANT_WALLET_FUNDING_GUIDE.md).
> Recent changes: [TENANT_API_CHANGES_2026-12.md](TENANT_API_CHANGES_2026-12.md) ·
> balances and fees: [TENANT_BACKEND_CHANGES_LEDGER_2026-12.md](TENANT_BACKEND_CHANGES_LEDGER_2026-12.md).

## 1. Status commands

| Command | Use for | Body |
|---|---|---|
| `DSB_STATUS_4E5F` | Any batch (disbursement or withdrawal) | `{ "apiKey", "batchId" }` |
| `WDR_STATUS_7G8H` | Withdrawals only | `{ "apiKey", "batchId" }` — the `batchId`, not the `jobId` |
| `TNT_BTCHSTS_2C2D` | Any batch, shorter summary | `{ "apiKey", "batchId" }` |

```bash
curl -X POST https://payments.transpip.com/ \
  -H 'Content-Type: application/json' \
  -H 'x-api-key: <SERVICE_KEY>' \
  -H 'x-command: DSB_STATUS_4E5F' \
  -d '{ "apiKey": "<TENANT_KEY>", "batchId": "<BATCH_ID>" }'
```

## 2. Batch contents

| Flow | Jobs in the batch | Terminal batch status |
|---|---|---|
| Disbursement (`DSB_INIT_3C4D`) | One `PAYOUT` per recipient | `COMPLETED` or `PARTIALLY_FAILED` |
| Withdrawal (`WDR_INIT_5E6F`) | One `PAYOUT` | `COMPLETED` when paid, `PARTIALLY_FAILED` when it fails |
| Disbursement with `autoCollect: true` (KitovuPay) | One `PAYOUT` per recipient, funded by a collection from `fundingPhone` | `COMPLETED`, `PARTIALLY_FAILED` or `FUNDING_FAILED` |

There are no charge jobs and no sender phone. Batches created before December 2026
may still contain a `CHARGE` job; treat it like any other job.

## 3. Status lifecycle

| Object | Status | Meaning | Your action |
|---|---|---|---|
| Job | `QUEUED` | Waiting for a worker | Keep polling |
| Job | `PROCESSING` | Sent to the provider; no final result yet | Keep polling; never retry |
| Job | `SUCCESS` | Provider confirmed the payout | Reconcile as paid |
| Job | `FAILED` | Rejected before sending, rejected by the provider, or not confirmed in 24 h | Read `failReason`; not paid |
| Batch | `AWAITING_FUNDING` | `autoCollect`: waiting for the payer to approve | Keep polling; never resubmit |
| Batch | `FUNDING_ON_HOLD` | `autoCollect`: paid, internal move awaiting an operations check | Keep polling; never resubmit |
| Batch | `FUNDING_FAILED` | `autoCollect`: payer did not pay; every job `FAILED`, **nothing sent** | Terminal. Ask the payer to retry with a new `idempotencyKey` |
| Batch | `PROCESSING` | At least one job is not terminal | Keep polling |
| Batch | `COMPLETED` | Every job succeeded | Finalize |
| Batch | `PARTIALLY_FAILED` | At least one job failed | Keep successes; handle failures only |

How provider results map to job status:

| Provider | `SUCCESS` when the provider reports | `FAILED` when the provider reports |
|---|---|---|
| KitovuPay | `APPROVED`, `SUCCESSFUL`, `SUCCESS`, `COMPLETED` | `REJECTED`, `FAILED`, `CANCELLED` |
| XentriPay | `COMPLETED`, `SUCCESSFUL` | `FAILED`, `REVERSED`, `REJECTED` |

Only `SUCCESS` proves payment. An accepted request or a provider reference does not.

## 4. Job fields

| Field | Meaning |
|---|---|
| `jobId` | This service's job id |
| `phone` | Wallet paid |
| `requestedAmount` | Amount you sent for this recipient (RWF). Match your records on this |
| `amount` | Amount sent to the recipient (RWF). On KitovuPay with `payoutFeeBearer: "RECIPIENT"` this is `requestedAmount − 400` |
| `providerFee` | Payout fee for this job (`0` on XentriPay and older batches) |
| `totalCharged` | What this job cost your balance (status commands only, not the webhook) |
| `type` | `PAYOUT` |
| `status` | `QUEUED` / `PROCESSING` / `SUCCESS` / `FAILED` |
| `mtnRef` | Provider reference (historical name). KitovuPay: its transaction ID when returned, otherwise the service's 7-digit KitovuPay reference. XentriPay: `Ref…` |
| `sentName` | Name you submitted, or `null` |
| `registeredName` | Wallet's registered holder name from the provider, or `null` |
| `nameMatch` | `true` / `false` when both names are known, else `null` |
| `recipientName`, `validatedRecipientName` | Older equivalents of `sentName` / `registeredName`, kept for compatibility |
| `telecomProviderId` | `63510` MTN / `63514` Airtel |
| `failReason` | Explanation on `FAILED` jobs, `null` otherwise |

Use `registeredName` / `validatedRecipientName` rather than parsing names out of
`failReason`.

**Batch fields (KitovuPay):** `providerFee`, `totalChargedToTenant`,
`payoutFeeBearer`; for `autoCollect` batches also `autoCollect: true` and
`funding: { collectionId, phone, status, payerPays, collectionFee, collectionFeeBearer, failReason }`.

**Money on failure (KitovuPay):** when a job fails, its whole `totalCharged`
(including the fee) is returned to your disbursement balance. You can see it as a
`PAYOUT_REFUND` entry in `LDG_HIST_3M4N`. When funding fails, nothing was taken from
your balance.

## 5. Failure reasons and what to do

| `failReason` starts with | Provider | Meaning | What to do |
|---|---|---|---|
| `Recipient name mismatch:` | KitovuPay | Your `name` doesn't match the wallet holder; **nothing was sent** | Confirm the number with your user; resubmit with the right number/name |
| `KitovuPay:` | KitovuPay | Provider reported a failure (reason included) | Review; resubmit only if the cause is fixed |
| `KitovuPay disbursement rejected: … Insufficient Funds` | KitovuPay | Provider wallet too low; **nothing was sent**; your balance was refunded | Contact operations; resubmit with a new `idempotencyKey` |
| `Funding collection failed or was not approved by the payer` | KitovuPay | `autoCollect` payer declined, timed out or lacked funds; batch `FUNDING_FAILED`; **nothing was sent** | Ask the payer to retry in a new batch with a new `idempotencyKey` |
| `KitovuPay disbursement rejected:` | KitovuPay | Provider refused the request | Review the message; contact operations if unclear |
| `KitovuPay returned a non-JSON response` | KitovuPay | Service-side configuration/network block; nothing was sent | Contact operations; do not resubmit until resolved |
| `XentriPay: payout rejected (Correct Registered name is : …)` | XentriPay | Name still wrong after the service's automatic retries | Update the beneficiary name from `registeredName` |
| `XentriPay: payout failed (Insufficient wallet balance.)` | XentriPay | Merchant wallet empty | Contact operations |
| `XentriPay: payout reversed` | XentriPay | Payout reversed by the provider | Contact operations |
| `Provider status not confirmed within 24 hours` | Both | Provider never gave a final answer | Contact operations before resubmitting — it may still have paid |

A short balance on **your** side is not a job failure: `DSB_INIT_3C4D` /
`WDR_INIT_5E6F` reject it up front with HTTP 400 `Insufficient balance: …`, and no
batch is created.

**Name handling differs by provider:**

- **KitovuPay** checks names *before* paying. A mismatch fails the job immediately
  and is **not** retried automatically. Omitting `name` skips the check and pays
  the wallet holder.
- **XentriPay** checks names when paying. On `Correct Registered name is : …` the
  service resubmits up to two times with the registered name; the job stays
  `QUEUED`/`PROCESSING` meanwhile and only becomes `FAILED` if that also fails.

## 6. Full terminal batch example (KitovuPay)

```json
{
  "success": true,
  "command": "DSB_STATUS_4E5F",
  "data": {
    "batchId": "f21d9a7a-b712-4ae4-bdce-d25a0e27b1a2",
    "status": "PARTIALLY_FAILED",
    "provider": "kitovupay",
    "isWithdraw": false,
    "totalAmount": 2000,
    "providerFee": 800,
    "totalChargedToTenant": 2000,
    "payoutFeeBearer": "RECIPIENT",
    "userPseudoId": "user_abc123",
    "jobs": [
      {
        "jobId": "20120961-8656-4015-bb08-01452bb76e89",
        "phone": "0781111111", "requestedAmount": 1000, "amount": 600, "providerFee": 400,
        "totalCharged": 1000, "type": "PAYOUT", "status": "SUCCESS",
        "mtnRef": "2335107",
        "recipientName": "Alice Uwase", "validatedRecipientName": "Alice Marie UWASE",
        "sentName": "Alice Uwase", "registeredName": "Alice Marie UWASE", "nameMatch": true,
        "telecomProviderId": "63510", "failReason": null
      },
      {
        "jobId": "b1a2f403-04a0-4187-8e41-5069ca168861",
        "phone": "0791111111", "requestedAmount": 1000, "amount": 600, "providerFee": 400,
        "totalCharged": 1000, "type": "PAYOUT", "status": "FAILED",
        "mtnRef": null,
        "recipientName": "Alice Uwase", "validatedRecipientName": "Jean UWIMANA",
        "sentName": "Alice Uwase", "registeredName": "Jean UWIMANA", "nameMatch": false,
        "telecomProviderId": "63510",
        "failReason": "Recipient name mismatch: \"Alice Uwase\" does not match the wallet's registered holder \"Jean UWIMANA\". Payout not sent; check the phone number or send the registered name."
      }
    ],
    "createdAt": "2026-12-10T01:51:54.641Z",
    "updatedAt": "2026-12-10T01:52:27.059Z"
  },
  "timestamp": "2026-12-10T01:52:38.094Z"
}
```

## 7. Completion webhook

When your tenant has a `webhookUrl`, the service sends one webhook after every job
is terminal: `batch.completed` for disbursements, `withdrawal.completed` for
withdrawals. It carries `batchId`, `tenantId`, `userPseudoId`, `isWithdraw`,
`status`, `totalAmount`, `providerFee`, `totalChargedToTenant`, `payoutFeeBearer`
and the same `jobs[]` fields as `DSB_STATUS_4E5F` except `totalCharged`.
`autoCollect` batches add `autoCollect`, `fundingCollectionId`, `fundingAmount`,
`fundingFee` and `collectionFeeBearer`; their `status` can be `FUNDING_FAILED`, and
no separate `collection.completed` webhook is sent for the funding payment.

The webhook is unsigned. Respond `2xx` quickly and confirm with the status command
before changing financial records. Delivery is retried up to 5 times, then dropped.

## 8. Required tenant behavior

1. Poll while the batch is `PROCESSING`, `AWAITING_FUNDING` or `FUNDING_ON_HOLD`:
   every 5–10 s at first, then 30–60 s.
2. Never retry a `QUEUED` or `PROCESSING` job; it may still complete.
3. Stop polling at `COMPLETED`, `PARTIALLY_FAILED` or `FUNDING_FAILED`.
4. On `PARTIALLY_FAILED`, keep the successful jobs and never resubmit them.
5. For each failed job, read `failReason`, `registeredName` and `nameMatch`.
6. Resubmit only after fixing the cause, only the failed recipients, in a new batch
   with a new `idempotencyKey`.
7. Escalate wallet, configuration, reversal and 24-hour-timeout failures to
   operations instead of retrying.
8. Reconcile on `requestedAmount`; record `amount` as what the recipient received.

```js
function classifyBatch(batch) {
  if (['PENDING', 'PROCESSING', 'AWAITING_FUNDING', 'FUNDING_ON_HOLD'].includes(batch.status)) {
    return { action: 'POLL_AGAIN' };
  }
  if (batch.status === 'FUNDING_FAILED') {
    return { action: 'ASK_PAYER_TO_RETRY', reason: batch.funding?.failReason ?? batch.jobs[0]?.failReason };
  }
  const failed = batch.jobs.filter((job) => job.status === 'FAILED');
  return {
    action: failed.length === 0 ? 'COMPLETE' : 'REVIEW_FAILURES',
    succeeded: batch.jobs.filter((job) => job.status === 'SUCCESS'),
    failed: failed.map((job) => ({
      jobId: job.jobId,
      phone: job.phone,
      requestedAmount: job.requestedAmount,
      reason: job.failReason,
      sentName: job.sentName,
      registeredName: job.registeredName,
      nameMismatch: job.nameMatch === false,
    })),
  };
}
```

Persist `batchId`, `jobId`, `status`, `mtnRef` and `failReason` for reconciliation.
Never put either API key in frontend code or logs.
