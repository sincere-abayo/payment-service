# Tenant Integration Guide — Disbursements, Withdrawals and Wallet Verification

How your backend pays out to Rwanda mobile money wallets (MTN MoMo, Airtel Money)
through the Payment Service, checks wallet holder names, and tracks every payout to
completion.

> What changed recently? See [TENANT_API_CHANGES_2026-12.md](TENANT_API_CHANGES_2026-12.md).
> Status handling in depth: [TENANT_DISBURSEMENT_STATUS_GUIDE.md](TENANT_DISBURSEMENT_STATUS_GUIDE.md).
> Where payout money comes from, fees, `autoCollect`: [TENANT_WALLET_FUNDING_GUIDE.md](TENANT_WALLET_FUNDING_GUIDE.md).
> Upgrading for balances and fees (12 Dec 2026): [TENANT_BACKEND_CHANGES_LEDGER_2026-12.md](TENANT_BACKEND_CHANGES_LEDGER_2026-12.md).

---

## 1. Overview

```
Your backend ──POST / (x-command)──▶ Payment Service ──▶ Provider ──▶ MTN MoMo / Airtel Money
     │                                   │              (KitovuPay or XentriPay)
     │◀── batch.completed webhook ───────┤   (optional, when your webhookUrl is set)
     │                                   │
     └── DSB_STATUS_4E5F (poll) ────────▶│   (recommended source of truth)
```

- **Disbursement** (`DSB_INIT_3C4D`): one request creates a **batch** with one payout
  job (`PAYOUT`) per recipient.
- **Withdrawal** (`WDR_INIT_5E6F`): one request creates a batch with exactly one
  payout job.
- Every payout is a **recipient** funded from the provider's merchant wallet. There
  is no sender phone and no separate charge/fee job: to pay a fee to someone, add
  them as another recipient.
- With KitovuPay, payouts are paid from **your disbursement balance**. A shortfall is
  moved automatically from your collection balance; if both are short the request
  is refused with HTTP 400 `Insufficient balance: …`. Alternatively, `autoCollect`
  collects the money from a payer's phone first. Each payout costs **400 RWF**,
  deducted from the recipient by default. See the
  [wallet funding guide](TENANT_WALLET_FUNDING_GUIDE.md).
- The provider (`kitovupay` or `xentry`) is chosen by the operator's routing
  configuration and pinned to the batch when it is created; it is returned as
  `provider` in lowercase.
- Jobs are processed asynchronously. The service confirms each result with the
  provider (first check after ~30 s, then exponential backoff up to every 30 min,
  hard deadline 24 h). You track progress by polling the status command; the
  completion webhook is a convenience.

**Base URLs**

| Environment | URL |
|---|---|
| Production | `https://payments.transpip.com` |
| Local dev  | `http://localhost:3000` |

All commands: `POST <base-url>/` with a JSON body.

---

## 2. Authentication

| Where | Name | Value |
|---|---|---|
| Header | `Content-Type` | `application/json` |
| Header | `x-api-key` | Service key (identifies this deployment) |
| Header | `x-command` | Command code, e.g. `DSB_INIT_3C4D` |
| Body   | `apiKey` | Your **tenant key** (identifies your tenant) |

No JWT is required for tenant commands. Call the service from your backend only;
never ship either key to a browser or mobile app.

**Success envelope**

```json
{ "success": true, "command": "DSB_INIT_3C4D", "data": { }, "timestamp": "2026-12-10T01:51:54.641Z" }
```

**Error envelope** (HTTP status matches the error)

```json
{ "success": false, "statusCode": 400, "message": "totalAmount must be a positive integer",
  "timestamp": "2026-12-10T01:51:54.641Z", "error": "Bad Request" }
```

---

## 3. Wallet verification — `WLT_VERIFY_3K4M`

Look up the registered holder name of a wallet before your user confirms a payout or
collection, so they can see who they are paying.

**Request body**

| Field | Type | Required | Rules |
|---|---|---|---|
| `apiKey` | string | ✅ | Your tenant key |
| `phone` | string | ✅ | Rwanda mobile number: `07…`, `2507…` or `+2507…` |
| `telecomProviderId` | string | ⬜ | `"63510"` MTN / `"63514"` Airtel; derived from the prefix when omitted (`078`/`079` MTN, `072`/`073` Airtel) |

```bash
curl -X POST https://payments.transpip.com/ \
  -H 'Content-Type: application/json' \
  -H 'x-api-key: <SERVICE_KEY>' \
  -H 'x-command: WLT_VERIFY_3K4M' \
  -d '{ "apiKey": "<TENANT_KEY>", "phone": "0781111111" }'
```

**Response `data`**

```json
{ "phone": "0781111111", "network": "mtn", "accountName": "Alice UWASE", "verified": true }
```

| HTTP | `message` | Meaning |
|---|---|---|
| 400 | `phone is required` | Missing phone |
| 400 | `KitovuPay requires a supported Rwanda mobile number or telecomProviderId (63510 MTN, 63514 Airtel).` | Not an MTN/Airtel Rwanda number |
| 400 | `Wallet could not be verified: …` | The provider found no wallet / no registered name |
| 400 | `Wallet verification is not available: KitovuPay is not configured.` | Contact operations |
| 502 | `Wallet verification is temporarily unavailable. Try again shortly.` | Provider outage; safe to retry |

Verification uses KitovuPay and works regardless of which provider handles your
payouts.

---

## 4. Disbursement — `DSB_INIT_3C4D`

**Request body**

| Field | Type | Required | Rules |
|---|---|---|---|
| `apiKey` | string | ✅ | Your tenant key |
| `idempotencyKey` | string | ✅ | Unique per batch attempt (see §9) |
| `userPseudoId` | string | ✅ | Your reference for the end user/order |
| `totalAmount` | int | ✅ | Positive integer; must equal the sum of recipient amounts |
| `recipients` | array | ✅ | Non-empty, see below |
| `payoutFeeBearer` | string | ⬜ | KitovuPay only. `"RECIPIENT"` (default): recipient receives `amount − 400`. `"SENDER"`: recipient receives `amount`, your balance pays `amount + 400`. `"PLATFORM"`: only when agreed with operations |
| `autoCollect` | boolean | ⬜ | KitovuPay only. `true`: collect the total from `fundingPhone` first, then pay. Default `false` (pay from your balance) |
| `fundingPhone` | string | with `autoCollect` | MTN/Airtel Rwanda number of the payer |
| `fundingName` | string | ⬜ | Payer name, up to 120 characters |
| `collectionFeeBearer` | string | ⬜ | With `autoCollect`. `"PAYER"` (default): payer pays total + 3%. `"PLATFORM"`: only when agreed with operations |

**Each recipient**

| Field | Type | Required | Rules |
|---|---|---|---|
| `phone` | string | ✅ | `07…`, `2507…` or `+2507…`; normalized to local `07…` |
| `amount` | int | ✅ | Positive integer (RWF). On KitovuPay with `payoutFeeBearer: "RECIPIENT"`, must be more than 400 |
| `name` | string | KitovuPay ⬜ / XentriPay ✅ | Recipient's registered wallet name — see §7 |
| `telecomProviderId` | string | ⬜ | `"63510"` MTN / `"63514"` Airtel; derived from the prefix when omitted |

**Removed fields.** `senderPhone` is no longer used and is ignored if sent.
`totalCharges`, `chargeReceiver` and `chargeReceiverName` are no longer supported: a
request with `totalCharges` other than `0`, or with `chargeReceiver`, is rejected with
`totalCharges/chargeReceiver are no longer supported: add the fee receiver as an entry in recipients`.

**Example**

```bash
curl -X POST https://payments.transpip.com/ \
  -H 'Content-Type: application/json' \
  -H 'x-api-key: <SERVICE_KEY>' \
  -H 'x-command: DSB_INIT_3C4D' \
  -d '{
    "apiKey": "<TENANT_KEY>",
    "idempotencyKey": "payout_order_8812_1",
    "userPseudoId": "user_abc123",
    "totalAmount": 2000,
    "payoutFeeBearer": "RECIPIENT",
    "recipients": [
      { "phone": "0781111111", "amount": 1000, "name": "Alice Uwase" },
      { "phone": "0731234567", "amount": 1000, "name": "Jean Uwimana" }
    ]
  }'
```

**Response `data`** (KitovuPay, paid from your balance)

```json
{
  "batchId": "303789da-7c93-4ba9-9b60-99c9e3faec54",
  "status": "PROCESSING",
  "provider": "kitovupay",
  "jobCount": 2,
  "autoCollect": false,
  "payoutFeeBearer": "RECIPIENT",
  "payoutFeePerRecipient": 400,
  "totalAmount": 2000,
  "totalPayoutFees": 800,
  "recipientsReceive": 1200,
  "tenantDisbursementDebit": 2000,
  "platformPaysPayoutFees": 0,
  "recipients": [
    { "phone": "0781111111", "requestedAmount": 1000, "payoutFee": 400, "receives": 600 },
    { "phone": "0731234567", "requestedAmount": 1000, "payoutFee": 400, "receives": 600 }
  ],
  "balances": { "currency": "RWF", "collection": 3000, "disbursement": 0, "total": 3000 },
  "message": "Batch accepted. 2 payouts queued, 2000 RWF held from your disbursement balance."
}
```

With `autoCollect: true` the batch starts as `AWAITING_FUNDING`, the response adds
`fundingCollectionId` and `funding: { payerPays, collectionFee, … }`, and the payouts
start once the payer approves. See the
[wallet funding guide](TENANT_WALLET_FUNDING_GUIDE.md), §4. XentriPay batches return
only `batchId`, `status`, `provider`, `jobCount` and `message`.

**Preview first.** `DSB_QUOTE_6H7J` takes the same body (without `idempotencyKey` and
`userPseudoId`), creates nothing, and returns the same breakdown plus your balances
or the payer's amount. Show it to your user before they confirm.

`jobCount` is the number of recipients. Sending the same `idempotencyKey` again
returns the original batch (`"message": "Idempotent replay: returning existing batch …"`)
instead of paying twice.

---

## 5. Withdrawal — `WDR_INIT_5E6F`

A single payout to one wallet (cash-out).

**Request body**

| Field | Type | Required | Rules |
|---|---|---|---|
| `apiKey` | string | ✅ | Your tenant key |
| `idempotencyKey` | string | ✅ | 8–200 characters: letters, numbers, `_` or `-` |
| `userPseudoId` | string | ✅ | Up to 200 characters |
| `phone` | string | ✅ | MTN (`078`/`079`) or Airtel (`072`/`073`) Rwanda number |
| `amount` | int | ✅ | Positive integer, up to the deployment maximum (default 10,000,000 RWF) |
| `name` | string | KitovuPay ⬜ / XentriPay ✅ | Registered wallet name, up to 120 characters — see §7 |
| `telecomProviderId` | string | ⬜ | `"63510"` / `"63514"`; derived from the prefix when omitted |
| `payoutFeeBearer` | string | ⬜ | KitovuPay only; same values as for disbursements. Default `"RECIPIENT"` |

On KitovuPay a withdrawal is paid from your balance like a disbursement (automatic
shortfall move, HTTP 400 `Insufficient balance: …` when both balances are short).

```bash
curl -X POST https://payments.transpip.com/ \
  -H 'Content-Type: application/json' \
  -H 'x-api-key: <SERVICE_KEY>' \
  -H 'x-command: WDR_INIT_5E6F' \
  -d '{
    "apiKey": "<TENANT_KEY>",
    "idempotencyKey": "withdraw_user42_20261210_1",
    "userPseudoId": "user_42",
    "phone": "0781111111",
    "amount": 5000,
    "name": "Alice Uwase"
  }'
```

**Response `data`**

```json
{
  "batchId": "b9d318d6-b548-454b-b917-1df57aeae4ed",
  "status": "PROCESSING",
  "provider": "kitovupay",
  "jobId": "f399426b-872a-4291-81e1-cacb3ca96d87",
  "phone": "0781111111",
  "amount": 5000,
  "recipientName": "Alice Uwase",
  "telecomProviderId": "63510",
  "requestedAmount": 5000,
  "payoutFeeBearer": "RECIPIENT",
  "providerFee": 400,
  "totalChargedToTenant": 5000,
  "amountToRecipient": 4600,
  "balances": { "currency": "RWF", "collection": 0, "disbursement": 12000, "total": 12000 },
  "message": "Withdrawal accepted and queued for processing."
}
```

Here `amount` is the amount you requested; the recipient gets `amountToRecipient`.

Track it with `WDR_STATUS_7G8H` using the **`batchId`** (not the `jobId`). Re-sending
the same `idempotencyKey` with the same details returns the original withdrawal;
with different details it fails with HTTP 409
`idempotencyKey is already bound to different withdrawal details`.

---

## 6. Status — `DSB_STATUS_4E5F`, `WDR_STATUS_7G8H`, `TNT_BTCHSTS_2C2D`, `TNT_LSTBTCH_1A1B`

**Request body:** `{ "apiKey": "<TENANT_KEY>", "batchId": "<batchId>" }`

`DSB_STATUS_4E5F` reads any of your batches; `WDR_STATUS_7G8H` reads withdrawals only
(other batch ids return 404 `Withdrawal not found`).

**Response `data`**

```json
{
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
      "phone": "0781111111",
      "requestedAmount": 1000,
      "amount": 600,
      "providerFee": 400,
      "totalCharged": 1000,
      "type": "PAYOUT",
      "status": "SUCCESS",
      "mtnRef": "2335107",
      "recipientName": "Alice Uwase",
      "validatedRecipientName": "Alice Marie UWASE",
      "sentName": "Alice Uwase",
      "registeredName": "Alice Marie UWASE",
      "nameMatch": true,
      "telecomProviderId": "63510",
      "failReason": null
    },
    {
      "jobId": "b1a2f403-04a0-4187-8e41-5069ca168861",
      "phone": "0791111111",
      "requestedAmount": 1000,
      "amount": 600,
      "providerFee": 400,
      "totalCharged": 1000,
      "type": "PAYOUT",
      "status": "FAILED",
      "mtnRef": null,
      "recipientName": "Alice Uwase",
      "validatedRecipientName": "Jean UWIMANA",
      "sentName": "Alice Uwase",
      "registeredName": "Jean UWIMANA",
      "nameMatch": false,
      "telecomProviderId": "63510",
      "failReason": "Recipient name mismatch: \"Alice Uwase\" does not match the wallet's registered holder \"Jean UWIMANA\". Payout not sent; check the phone number or send the registered name."
    }
  ],
  "createdAt": "2026-12-10T01:51:54.641Z",
  "updatedAt": "2026-12-10T01:52:27.059Z"
}
```

The failed job's 1 000 RWF was returned to your disbursement balance. `autoCollect`
batches also include `"autoCollect": true` and
`funding: { collectionId, phone, status, payerPays, collectionFee, collectionFeeBearer, failReason }`.

**Batch fields added for KitovuPay:** `providerFee` (sum of payout fees),
`totalChargedToTenant` (what the batch cost your balance), `payoutFeeBearer`.

**Job fields**

| Field | Meaning |
|---|---|
| `requestedAmount` | The amount you sent for this recipient. Match your records on this |
| `amount` | What was sent to the recipient (`requestedAmount − 400` with `RECIPIENT`) |
| `providerFee` | Payout fee for this job (`0` on XentriPay and older batches) |
| `totalCharged` | What this job cost your balance |
| `type` | `PAYOUT` (batches created before December 2026 may also show a `CHARGE` job) |
| `status` | `QUEUED`, `PROCESSING`, `SUCCESS` or `FAILED` |
| `mtnRef` | Provider reference (historical name). KitovuPay: its transaction ID when returned, otherwise the service's 7-digit KitovuPay reference. XentriPay: its ref id |
| `sentName` | The name you submitted, or `null` |
| `registeredName` | The wallet's registered holder name reported by the provider, or `null` |
| `nameMatch` | `true`/`false` under the rules in §7, or `null` when either name is missing |
| `recipientName`, `validatedRecipientName` | Older equivalents of `sentName` / `registeredName`, kept for existing integrations |
| `failReason` | Explanation on `FAILED` jobs, `null` otherwise |

`TNT_BTCHSTS_2C2D` returns the same `jobs` data with a shorter batch summary.
`TNT_LSTBTCH_1A1B` (`{ "apiKey", "limit": 20, "offset": 0 }`, max `limit` 100) lists
your batches newest first with `batchId`, `status`, `provider`, `totalAmount`,
`jobCount`, `successCount`, `createdAt`, `updatedAt`.

**Status model**

```
Job:    QUEUED ──▶ PROCESSING ──▶ SUCCESS | FAILED            (terminal)
Batch:  PROCESSING ──▶ COMPLETED (all SUCCESS) | PARTIALLY_FAILED (≥ 1 FAILED)
autoCollect batch:
        AWAITING_FUNDING ──▶ PROCESSING ──▶ COMPLETED | PARTIALLY_FAILED
                         └─▶ FUNDING_FAILED   (payer did not pay; all jobs FAILED, nothing sent)
                         └─▶ FUNDING_ON_HOLD ──▶ PROCESSING | FUNDING_FAILED   (operations check)
```

Terminal batch statuses: `COMPLETED`, `PARTIALLY_FAILED`, `FUNDING_FAILED`.

Only `SUCCESS` means paid. Never treat `PROCESSING` or a provider reference as payment.

---

## 7. Recipient names and the name check

### KitovuPay (`provider: "kitovupay"`)

- `name` is **optional**. Before each payout the service looks up the wallet's
  registered holder name and pays using that name.
- When you **do** send `name` and the wallet is verified, the two must match or the
  job fails **before any money is sent**, with
  `failReason: "Recipient name mismatch: \"<your name>\" does not match the wallet's registered holder \"<registered name>\"…"`
  and `nameMatch: false`.
- Matching ignores case, accents, punctuation, word order and extra registered given
  names, and tolerates small typos. At least two of your words (or your only word)
  must appear in the registered name:

  | You sent | Registered name | Result |
  |---|---|---|
  | `Abayo Sincere` | `Sincere Aime Margot ABIREBEYE ABAYO` | match |
  | `Jean Uwimna` | `Jean UWIMANA` | match (typo tolerated) |
  | `Noel Uwase` | `Noel IMANISHIMWE` | **mismatch** (1 of 2 words) |
  | `Alice Uwase` | `Noel IMANISHIMWE` | **mismatch** |

- A mismatched job is never retried automatically. Confirm the phone number with your
  user, then submit a new batch with a new `idempotencyKey`.
- If the lookup is temporarily unavailable, the payout proceeds with your `name`
  (and fails with a clear error if you sent none).
- Omit `name` to skip the comparison and pay whoever holds the wallet — only do this
  when the number itself is trusted. Use `WLT_VERIFY_3K4M` to show the holder name
  to your user first.

### XentriPay (`provider: "xentry"`)

- `name` is **required** and must be the registered wallet name.
- If XentriPay rejects the name (`Correct Registered name is : …`), the service
  resubmits the payout up to two times with the registered name; the job only
  becomes `FAILED` if that also fails, with the registered name in
  `validatedRecipientName` / `registeredName`.
- XentriPay may hold payouts pending an operator OTP; such jobs stay `PROCESSING`.

---

## 8. Completion webhook (optional)

If your tenant has a `webhookUrl`, the service POSTs once when every job in a batch is
terminal. Disbursements send `batch.completed`; withdrawals send `withdrawal.completed`.

```json
{
  "event": "batch.completed",
  "batchId": "f21d9a7a-b712-4ae4-bdce-d25a0e27b1a2",
  "tenantId": "<your tenant id>",
  "userPseudoId": "user_abc123",
  "isWithdraw": false,
  "status": "PARTIALLY_FAILED",
  "totalAmount": 2000,
  "providerFee": 800,
  "totalChargedToTenant": 2000,
  "payoutFeeBearer": "RECIPIENT",
  "jobs": [ { "jobId": "…", "phone": "0781111111", "requestedAmount": 1000, "amount": 600,
              "providerFee": 400, "type": "PAYOUT",
              "status": "SUCCESS", "mtnRef": "2335107", "recipientName": "Alice Uwase",
              "validatedRecipientName": "Alice Marie UWASE", "sentName": "Alice Uwase",
              "registeredName": "Alice Marie UWASE", "nameMatch": true,
              "telecomProviderId": "63510", "failReason": null } ],
  "timestamp": "2026-12-10T01:52:27.100Z"
}
```

- `status` can also be `FUNDING_FAILED` for an `autoCollect` batch whose payer did
  not pay. `autoCollect` batches add `autoCollect`, `fundingCollectionId`,
  `fundingAmount`, `fundingFee` and `collectionFeeBearer`. No separate
  `collection.completed` webhook is sent for the funding payment.
- The webhook is **not signed**. Respond `2xx` quickly and confirm with the status
  command before changing financial records.
- Delivery is retried up to 5 times with exponential backoff from 30 s, then
  dropped — polling must remain your source of truth.

---

## 9. Errors

**Validation (HTTP 400)**

| `message` |
|---|
| `idempotencyKey is required` / `userPseudoId is required` |
| `totalAmount must be a positive integer` |
| `totalAmount (1500) must equal sum of recipient amounts (1000)` |
| `recipients must be a non-empty array` |
| `recipients[0] must include phone and positive integer amount` |
| `recipients[0].name is required for Xentry disbursements and must match the recipient's registered wallet account name` |
| `totalCharges/chargeReceiver are no longer supported: add the fee receiver as an entry in recipients` |
| `name is required for Xentry withdrawals and must match the recipient's registered wallet account name` |
| `phone must be a supported Rwandan mobile-money number` (withdrawal) |
| `amount exceeds the maximum withdrawal of … RWF` |
| `Insufficient balance: this payout needs … RWF; you have … RWF in disbursement and … RWF in collection. …` (KitovuPay; nothing created, do not auto-retry) |
| `recipients[0].amount must be more than the 400 RWF payout fee, which is deducted from it (payoutFeeBearer RECIPIENT)` |
| `payoutFeeBearer must be RECIPIENT, SENDER or PLATFORM` / `collectionFeeBearer must be PAYER or PLATFORM` |
| `payoutFeeBearer PLATFORM is not available right now: …` / `collectionFeeBearer PLATFORM is not available right now: …` |
| `autoCollect must be true or false` / `fundingPhone is required` / `fundingPhone must be a Rwandan MTN or Airtel mobile-money number` |
| `autoCollect is only available when disbursements are routed to KitovuPay` |
| `Could not move … RWF from collection to disbursement: …` (retry later with the same `idempotencyKey`) |

**Auth / access**

| HTTP | `message` |
|---|---|
| 401 | `Missing x-api-key header` / `Invalid x-api-key header` |
| 401 | `Missing apiKey in payload` / `Invalid or revoked Tenant API key` |
| 403 | `Tenant account is not active` |
| 404 | `Batch not found` / `Withdrawal not found` |
| 409 | `idempotencyKey is already bound to different withdrawal details` |
| 409 | `Moving … RWF from collection to disbursement has an unknown outcome; …` (contact operations, do not retry) |

**Per-job failures** appear in `failReason`, not as HTTP errors. Examples:

```text
Recipient name mismatch: "…" does not match the wallet's registered holder "…". Payout not sent; …
KitovuPay: <provider reason>
KitovuPay disbursement rejected: <provider message>
KitovuPay disbursement rejected: KitovuPay HTTP 400: Insufficient Funds …   ← provider wallet short; contact operations
Funding collection failed or was not approved by the payer   ← autoCollect batch, FUNDING_FAILED
KitovuPay returned a non-JSON response (HTTP 403, …). Check the KitovuPay baseUrl …   ← operations issue
XentriPay: payout rejected (Correct Registered name is : …)
XentriPay: payout failed (Insufficient wallet balance.)
Provider status not confirmed within 24 hours (providerRef: …)
```

Escalate wallet-balance, configuration and unexplained provider failures to
operations rather than retrying automatically.

---

## 10. Best practices

1. **Idempotency.** Derive `idempotencyKey` from your business object
   (e.g. `payout_<orderId>_<attempt>`). Retrying with the same key never pays twice;
   use a new key only to intentionally create a new batch.
2. **Verify, then pay.** Call `WLT_VERIFY_3K4M` and show the holder name to your user
   before they confirm; send the confirmed name as `name`.
3. **Poll with backoff.** Every 5–10 s for the first minute, then 30–60 s while
   `PROCESSING`, `AWAITING_FUNDING` or `FUNDING_ON_HOLD`; stop at `COMPLETED`,
   `PARTIALLY_FAILED` or `FUNDING_FAILED`.
4. **Partial failure.** Keep successful jobs; re-submit only `FAILED` recipients, after
   fixing the cause, in a new batch with a new `idempotencyKey`.
5. **Never retry a `QUEUED` or `PROCESSING` job** — it may still complete.
6. **Compare `provider` case-insensitively** and store `batchId`, `jobId`, `status`,
   `mtnRef` and `failReason` for reconciliation.
7. **Reconcile daily** with `TNT_LSTBTCH_1A1B`, match jobs on `requestedAmount`, and
   check your balances with `LDG_BAL_1K2L` / `LDG_HIST_3M4N`.
8. **Show fees before confirming.** Call `DSB_QUOTE_6H7J` and show each recipient's
   `receives` (and the payer's `payerPays` with `autoCollect`).

```js
async function call(command, body) {
  const res = await fetch('https://payments.transpip.com/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': SERVICE_KEY, 'x-command': command },
    body: JSON.stringify({ apiKey: TENANT_KEY, ...body }),
  });
  const json = await res.json();
  if (!json.success) throw new Error(json.message);
  return json.data;
}

async function waitForBatch(batchId, { timeoutMs = 24 * 3600_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let delay = 5_000;
  while (Date.now() < deadline) {
    const batch = await call('DSB_STATUS_4E5F', { batchId });
    if (['COMPLETED', 'PARTIALLY_FAILED', 'FUNDING_FAILED'].includes(batch.status)) return batch;
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 1.5, 60_000);
  }
  throw new Error('batch did not reach a terminal state in time');
}
```

---

## 11. Command cheat-sheet

| Command | Purpose |
|---|---|
| `WLT_VERIFY_3K4M` | Look up a wallet's registered holder name |
| `DSB_QUOTE_6H7J` | Preview fees, amounts received and balances; creates nothing |
| `DSB_INIT_3C4D` | Create a payout batch (one payout per recipient), optionally `autoCollect` |
| `DSB_STATUS_4E5F` | Batch status with per-job detail |
| `WDR_INIT_5E6F` | Create a single withdrawal payout |
| `WDR_STATUS_7G8H` | Withdrawal status (by `batchId`) |
| `TNT_BTCHSTS_2C2D` | Batch status (shorter summary, same jobs) |
| `TNT_LSTBTCH_1A1B` | List your batches |
| `LDG_BAL_1K2L` | Your collection and disbursement balances |
| `LDG_HIST_3M4N` | Your balance movements, newest first |
| `COL_INIT_8A9B` / `COL_STATUS_9C0D` | Collections — see the collection guide |
