# Tenant Disbursement Status and Failure Guide

This guide explains how a tenant application tracks XentriPay disbursement jobs,
detects final success or failure, and handles provider rejection details.

## 1. Tenant status contract

Use the tenant backend—not browser or mobile code—to call the Payment Service.

- Production base URL: `https://payments.transpip.com`
- Method and path: `POST /`
- Command: `DSB_STATUS_4E5F`
- Required header service key: `x-api-key`
- Required tenant key: `apiKey` in the JSON request body

```bash
curl -X POST https://payments.transpip.com/ \
  -H 'Content-Type: application/json' \
  -H 'x-api-key: <SERVICE_KEY>' \
  -H 'x-command: DSB_STATUS_4E5F' \
  -d '{
    "apiKey": "<TENANT_KEY>",
    "batchId": "<BATCH_ID>"
  }'
```

The `TNT_BTCHSTS_2C2D` command is an alias with the same request and response.

## Withdrawal / cashout

Use `WDR_INIT_5E6F` to create one recipient `PAYOUT`, and
`WDR_STATUS_7G8H` to read it. Configure `withdraw: "xentry"` through
`ADM_SETRTE_5I7K` before using the XentriPay route. The withdrawal-specific route
does not change normal disbursement routing.

KitovuPay can also be selected for disbursement or withdrawal by setting the
corresponding routing field to `"kitovupay"`. Configure its merchant API
credentials and this service's public callback URL with `ADM_SETKTV_1A2B` first.
KitovuPay currently supports Rwanda MTN and Airtel mobile money payouts. The
recipient name is required. Provider callbacks trigger a status lookup; they do
not directly mark a withdrawal complete.

For example, keep the default and Collection provider unchanged while routing
both payout flows through KitovuPay:

```json
{
  "default": "xentry",
  "collection": "mtn",
  "disbursement": "kitovupay",
  "withdraw": "kitovupay"
}
```

```bash
curl -X POST https://payments.transpip.com/ \
  -H 'Content-Type: application/json' \
  -H 'x-api-key: <SERVICE_KEY>' \
  -H 'x-command: WDR_INIT_5E6F' \
  -d '{
    "apiKey": "<TENANT_KEY>",
    "idempotencyKey": "withdrawal-20261007-001",
    "userPseudoId": "user_abc123",
    "phone": "0781111111",
    "amount": 5000,
    "name": "Alice Uwase"
  }'
```

`name` is mandatory for XentriPay and must be the recipient's registered wallet
name. `telecomProviderId` is optional and is derived from the phone number when
omitted (`078`/`079` → `63510` MTN Mobile Money, `072`/`073` → `63514` Airtel
Money); send it explicitly only when you need to override the derived network.
XentriPay accepts the payout as pending and requires the authorized business
user to confirm its OTP; acceptance is not payment confirmation. Poll
`WDR_STATUS_7G8H` using its returned `batchId` until the single job is `SUCCESS`
or `FAILED`.

### Name mismatch is retried up to twice by the service

If XentriPay rejects the payout because the submitted `name` differs from the
wallet's registered name (`Correct Registered name is : ...`), the Payment
Service resubmits the same payout up to two times with the provider-validated
name from `validatedRecipientName`. During those resubmissions the job stays
`QUEUED` / `PROCESSING` — a tenant never sees a `FAILED` status for the first
two mismatches, and `failReason` stays `null`.

Only if the corrected attempt fails again does the job become `FAILED`, with the
final rejection in `failReason` and the registered name in
`validatedRecipientName`. Tenants should still send the registered name up
front; the automatic retry is a safety net, not a substitute for correct data.

### Withdrawal lifecycle is the same as disbursement

Withdrawals use the exact same durable batch, job processing, XentriPay status
polling, terminal-status rules, failure details, and tenant completion webhook
as disbursements. Use the same polling and reconciliation behavior described in
this guide. The only structural difference is the job count:

| Flow | Jobs in the batch | Terminal batch result |
|---|---|---|
| Disbursement | One `PAYOUT` per recipient | `COMPLETED` or `PARTIALLY_FAILED` |
| Withdrawal | One `PAYOUT` | `COMPLETED` when paid, `PARTIALLY_FAILED` when the payout fails |

For both flows, `PROCESSING` is not payment confirmation. Treat the recipient
as paid only after its `PAYOUT` job reaches `SUCCESS`. A withdrawal failure has
the same `failReason` and `validatedRecipientName` fields as a failed
disbursement payout.

## 2. Status lifecycle

Each disbursement batch contains one `PAYOUT` job per recipient; a withdrawal
batch contains one `PAYOUT` job. Both use this same table. (Batches created before
charge jobs were removed may still show a `CHARGE` job.)

| Object | Status | Meaning | Tenant action |
|---|---|---|---|
| Job | `QUEUED` | Waiting for a worker | Keep polling |
| Job | `PROCESSING` | Submitted; XentriPay has not confirmed a final result | Keep polling; do not retry |
| Job | `SUCCESS` | XentriPay reported `COMPLETED` or `SUCCESSFUL` | Reconcile as paid |
| Job | `FAILED` | XentriPay reported `FAILED`, `REVERSED`, or `REJECTED`, or processing expired | Read `failReason`; do not treat as paid |
| Batch | `PROCESSING` | At least one job is not terminal | Keep polling |
| Batch | `COMPLETED` | Every job succeeded | Finalize the batch |
| Batch | `PARTIALLY_FAILED` | At least one job failed | Reconcile successful jobs and handle only failed jobs |

An accepted XentriPay request or a provider reference is not proof of payment.
Only the tenant-visible job status `SUCCESS` is proof that this service received a
terminal success status from XentriPay.

## 3. Status response fields

The important fields in each `jobs[]` item are:

| Field | Meaning |
|---|---|
| `jobId` | Payment Service customer reference sent to XentriPay |
| `type` | `PAYOUT` (`CHARGE` only on older batches) |
| `status` | Tenant-facing job status |
| `mtnRef` | Historical field name containing the provider reference |
| `recipientName` | Submitted name or provider-validated name after processing |
| `sentName` | The name you submitted, or `null` |
| `registeredName` | The wallet's registered holder name from the provider, or `null` |
| `nameMatch` | `true`/`false` when both names are known, else `null` |
| `validatedRecipientName` | Provider-returned registered name when available on a failure |
| `telecomProviderId` | Wallet network used for the payout (`63510` MTN, `63514` Airtel) |
| `failReason` | Provider or processing failure explanation; `null` on non-failed jobs |

### Successful example

```json
{
  "jobId": "ef9875a2-563e-4129-885d-baf11c5128f6",
  "phone": "0785988465",
  "amount": 500,
  "type": "PAYOUT",
  "status": "SUCCESS",
  "mtnRef": "Ref42FCC70F46DD",
  "recipientName": "IMANISHIMWE Noel",
  "validatedRecipientName": null,
  "failReason": null
}
```

### Rejected or failed example

XentriPay statuses `REJECTED`, `FAILED`, and `REVERSED` are all returned to the
tenant as `FAILED` because they are terminal and the recipient must not be treated
as paid.

```json
{
  "jobId": "fb747e44-f4de-4116-b81e-ac9be7a31f38",
  "phone": "0789262977",
  "amount": 300,
  "type": "PAYOUT",
  "status": "FAILED",
  "mtnRef": "Ref1B39C6556501",
  "recipientName": "Fils Iradukunda",
  "validatedRecipientName": "Fils IRADUKUNDA",
  "failReason": "XentriPay: payout rejected (Correct Registered name is : Fils IRADUKUNDA)"
}
```

The service retains the most useful explanation XentriPay supplies in
`statusMessage`, `reason`, or `message`. If XentriPay sends no detailed explanation,
`failReason` still identifies the terminal result, for example
`XentriPay: payout rejected`.

Other possible processing failures include:

```text
XentriPay: payout failed (Insufficient wallet balance.)
XentriPay: payout reversed
Provider status not confirmed within 24 hours (providerRef: Ref...)
```

Do not parse a name from `failReason`. Use `validatedRecipientName` when it is
present.

## 4. Full terminal batch example

```json
{
  "success": true,
  "command": "DSB_STATUS_4E5F",
  "data": {
    "batchId": "303789da-7c93-4ba9-9b60-99c9e3faec54",
    "status": "PARTIALLY_FAILED",
    "provider": "xentry",
    "totalAmount": 1300,
    "jobs": [
      {
        "jobId": "job-success",
        "phone": "0785988465",
        "amount": 1000,
        "type": "PAYOUT",
        "status": "SUCCESS",
        "mtnRef": "Ref-success",
        "recipientName": "IMANISHIMWE Noel",
        "validatedRecipientName": null,
        "failReason": null
      },
      {
        "jobId": "job-rejected",
        "phone": "0789262977",
        "amount": 300,
        "type": "PAYOUT",
        "status": "FAILED",
        "mtnRef": "Ref-rejected",
        "recipientName": "Fils Iradukunda",
        "validatedRecipientName": "Fils IRADUKUNDA",
        "failReason": "XentriPay: payout rejected (Correct Registered name is : Fils IRADUKUNDA)"
      }
    ]
  }
}
```

## 5. Completion webhook

When a tenant has a `webhookUrl`, the Payment Service sends `batch.completed` only
after every job is `SUCCESS` or `FAILED`. Each webhook job includes the same
`status`, `failReason`, and `validatedRecipientName` fields as the status command.

```json
{
  "event": "batch.completed",
  "batchId": "303789da-7c93-4ba9-9b60-99c9e3faec54",
  "status": "PARTIALLY_FAILED",
  "jobs": [
    {
      "jobId": "job-rejected",
      "status": "FAILED",
      "validatedRecipientName": "Fils IRADUKUNDA",
      "failReason": "XentriPay: payout rejected (Correct Registered name is : Fils IRADUKUNDA)"
    }
  ]
}
```

The outgoing tenant webhook is currently unsigned. Treat it as a notification,
respond with `2xx` quickly, and confirm its contents using `DSB_STATUS_4E5F` before
changing financial records.

## 6. Required tenant behavior

1. Poll while the batch is `PROCESSING`. A 5–10 second interval is reasonable at
   first; increase it to 30–60 seconds for longer-running batches.
2. Never retry a `QUEUED` or `PROCESSING` job. It may still complete and a retry
   could create a second payout attempt.
3. Stop polling at `COMPLETED` or `PARTIALLY_FAILED`.
4. On `PARTIALLY_FAILED`, retain all successful jobs. Never resubmit them.
5. Inspect each failed job's `failReason` and `validatedRecipientName`.
6. A name-mismatch rejection is already resubmitted once by the Payment Service
   with the registered name; if that job still ends up `FAILED`, review the
   beneficiary data instead of resubmitting unchanged.
7. If the data can be corrected, submit only the failed recipient in a new batch
   with a new `idempotencyKey`.
8. Escalate wallet, provider configuration, reversal, and unexplained rejection
   failures to operations rather than retrying automatically.

## 7. Suggested tenant-side decision logic

```js
function classifyBatch(batch) {
  if (batch.status === 'PROCESSING') {
    return { action: 'POLL_AGAIN' };
  }

  const succeeded = batch.jobs.filter((job) => job.status === 'SUCCESS');
  const failed = batch.jobs.filter((job) => job.status === 'FAILED');

  return {
    action: failed.length === 0 ? 'COMPLETE' : 'REVIEW_FAILURES',
    succeeded,
    failed: failed.map((job) => ({
      jobId: job.jobId,
      phone: job.phone,
      reason: job.failReason,
      correctedName: job.validatedRecipientName,
    })),
  };
}
```

Persist `batchId`, `jobId`, `status`, `mtnRef`, and `failReason` for reconciliation.
Do not store either API key in tenant frontend code or application logs.
