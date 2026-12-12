# Tenant Application Integration Guideline

How to structure your application around the Payment Service. Request and response
details live in the command guides:

| Topic | Guide |
|---|---|
| Disbursements, withdrawals, wallet verification | [TENANT_DISBURSEMENT_GUIDE.md](TENANT_DISBURSEMENT_GUIDE.md) |
| Payout status and failure handling | [TENANT_DISBURSEMENT_STATUS_GUIDE.md](TENANT_DISBURSEMENT_STATUS_GUIDE.md) |
| How payouts are funded (balances, fees, `autoCollect`) | [TENANT_WALLET_FUNDING_GUIDE.md](TENANT_WALLET_FUNDING_GUIDE.md) |
| Backend changes for balances and fees (12 Dec 2026) | [TENANT_BACKEND_CHANGES_LEDGER_2026-12.md](TENANT_BACKEND_CHANGES_LEDGER_2026-12.md) |
| Recent changes | [TENANT_API_CHANGES_2026-12.md](TENANT_API_CHANGES_2026-12.md) |

## 1) Call the service from your backend only

1. Your frontend collects user input and sends it to your backend.
2. Your backend validates business rules and adds the keys.
3. Your backend calls the Payment Service `POST /`.

Why backend only:

- Your tenant `apiKey` and the service `x-api-key` must never reach a browser or
  mobile app.
- Your backend is the right place for idempotency, audit logging, retries and
  reconciliation.

## 2) Endpoint and protocol

- Method `POST`, path `/`, `Content-Type: application/json`
- The command is selected with the `x-command` header
- Production base URL: `https://payments.transpip.com`

## 3) Required headers and body

| Where | Name | Value |
|---|---|---|
| Header | `x-api-key` | Service key shared with you by operations |
| Header | `x-command` | Command code |
| Header | `Content-Type` | `application/json` |
| Body | `apiKey` | Your tenant API key |

No `Authorization` header is needed for tenant commands; your tenant is identified by
`apiKey`.

## 4) Tenant commands

| Command | Purpose | Key body fields |
|---|---|---|
| `WLT_VERIFY_3K4M` | Look up a wallet's registered holder name | `phone` |
| `COL_INIT_8A9B` | Request a payment from a customer | `idempotencyKey`, `userPseudoId`, `phone`, `amount`, `customerName` |
| `COL_STATUS_9C0D` | Collection status | `collectionId` |
| `DSB_QUOTE_6H7J` | Preview fees and amounts; creates nothing | Same as `DSB_INIT_3C4D` |
| `DSB_INIT_3C4D` | Pay one or more recipients | `idempotencyKey`, `userPseudoId`, `totalAmount`, `recipients[]` (`phone`, `amount`, `name`); optional `payoutFeeBearer`, `autoCollect`, `fundingPhone`, `fundingName`, `collectionFeeBearer` |
| `DSB_STATUS_4E5F` | Payout batch status | `batchId` |
| `WDR_INIT_5E6F` | Pay a single wallet (cash-out) | `idempotencyKey`, `userPseudoId`, `phone`, `amount`, `name`; optional `payoutFeeBearer` |
| `WDR_STATUS_7G8H` | Withdrawal status | `batchId` |
| `TNT_BTCHSTS_2C2D` | Batch status (short summary) | `batchId` |
| `TNT_LSTBTCH_1A1B` | List your batches | `limit`, `offset` |
| `LDG_BAL_1K2L` | Your collection and disbursement balances | — |
| `LDG_HIST_3M4N` | Your balance movements | `wallet`, `limit`, `before` |

Rules that apply across commands:

- Every payout is a **recipient** funded from the provider wallet. There is no sender
  phone and no charge receiver; to pay a fee, add the fee receiver as a recipient.
- On KitovuPay you have a **collection** and a **disbursement** balance. Collections
  credit collection (net of 3%). Payouts are paid from disbursement, and a shortfall
  is moved automatically from collection. If both are short, the request fails with
  HTTP 400 `Insufficient balance: …` and nothing is created. With `autoCollect` a
  payer funds the batch from their phone instead (see the
  [wallet funding guide](TENANT_WALLET_FUNDING_GUIDE.md)).
- Each KitovuPay payout costs **400 RWF**. By default the recipient pays it and
  receives `amount − 400`; send `payoutFeeBearer: "SENDER"` to pay it yourself.
- `totalAmount` must equal the sum of recipient amounts.
- Phone numbers may be sent as `07…`, `2507…` or `+2507…`.
- `provider` in responses is lowercase (`kitovupay`, `xentry`, `mtn`); compare it
  case-insensitively.
- With KitovuPay, recipient names are verified against the wallet's registered name
  and mismatched payouts are refused before money is sent (see the disbursement
  guide, §7).

## 5) Example: verify, then pay

```http
POST /
x-api-key: <SERVICE_KEY>
x-command: WLT_VERIFY_3K4M
Content-Type: application/json

{ "apiKey": "<TENANT_KEY>", "phone": "0781111111" }
```

→ `{ "accountName": "Alice UWASE", "network": "mtn", "verified": true, … }` — show it
to your user and ask them to confirm.

```http
POST /
x-api-key: <SERVICE_KEY>
x-command: DSB_INIT_3C4D
Content-Type: application/json

{
  "apiKey": "<TENANT_KEY>",
  "idempotencyKey": "payout_order_8812_1",
  "userPseudoId": "user-92f1",
  "totalAmount": 1500,
  "recipients": [
    { "phone": "0781111111", "amount": 1000, "name": "Alice Uwase" },
    { "phone": "0731234567", "amount": 500, "name": "Jean Uwimana" }
  ]
}
```

→ `{ "batchId": "…", "status": "PROCESSING", "provider": "kitovupay", "jobCount": 2, "recipients": [ { "receives": 600, … }, { "receives": 100, … } ], … }`,
then poll `DSB_STATUS_4E5F` with the `batchId` until `COMPLETED`, `PARTIALLY_FAILED`
or `FUNDING_FAILED`. (With the default fee mode, the 500 RWF recipient receives 100.
Call `DSB_QUOTE_6H7J` first to show these figures to your user.)

## 6) What responses contain

- **Initiation** (`DSB_INIT_3C4D`, `WDR_INIT_5E6F`, `COL_INIT_8A9B`): an id
  (`batchId` / `collectionId`), the initial `status`, `provider` and a `message`.
  KitovuPay payouts also return the fee breakdown and your balances. Acceptance is
  never proof of payment.
- **Payout status**: batch `status`, `provider`, `totalAmount`, `providerFee`,
  `totalChargedToTenant`, and `jobs[]` with `status`, `requestedAmount` (what you
  sent), `amount` (what the recipient received), `providerFee`, `mtnRef`,
  `sentName`, `registeredName`, `nameMatch` and `failReason`.
- **Collection status**: `status`, `providerRef`, `failReason`.

Only a job or collection status of `SUCCESS` means money moved.

## 7) Error handling

| HTTP | Typical cause | Retry? |
|---|---|---|
| 400 | Invalid or missing fields, totals mismatch, removed charge fields, amount ≤ payout fee | No — fix the request |
| 400 | `Insufficient balance: …` | No — top up or use `autoCollect` |
| 401 | Missing/invalid `x-api-key`, missing/invalid/revoked tenant `apiKey` | No |
| 403 | Tenant account not active | No — contact operations |
| 404 | Batch, withdrawal or collection not found (or not yours) | No |
| 409 | Withdrawal `idempotencyKey` reused with different details | No — use a new key |
| 409 | Collection-to-disbursement move has an unknown outcome | No — contact operations |
| 502 / 5xx / network | Transient failure | Yes, with backoff and the **same** `idempotencyKey` |

Per-payout failures are reported inside the status response (`failReason`), not as
HTTP errors. A `failReason` containing `Insufficient Funds` means the provider
wallet is short (your balance is refunded): contact operations and resubmit with a **new**
`idempotencyKey` once confirmed — never retry it automatically.

## 8) Security and compliance checklist

- Keep `apiKey` and the service key in a secrets manager or server-side environment
  variables.
- Never expose keys in frontend code, browser storage or logs; redact them in logs.
- Use HTTPS only, with request timeouts (≥ 30 s) and a retry policy.
- Treat incoming webhooks as unsigned notifications: confirm with a status command
  before updating balances.

## 9) Go-live checklist

1. Backend-only integration is in place.
2. `idempotencyKey` generation is deterministic and collision-safe.
3. No request still sends `totalCharges` or `chargeReceiver`.
4. Recipient names come from your user's confirmation (ideally after `WLT_VERIFY_3K4M`).
5. Polling, partial-failure handling and daily reconciliation are implemented,
   including the `AWAITING_FUNDING`, `FUNDING_ON_HOLD` and `FUNDING_FAILED` statuses.
6. Users see what recipients actually receive (after the 400 RWF fee) before they
   confirm; recipient amounts ≤ 400 are blocked when the recipient pays the fee.
7. HTTP 400 `Insufficient balance` is shown as "top up first", never auto-retried.
8. Request/response logging is sanitized.
9. Alerting exists for failed batches, `Insufficient Funds` failures and webhook delivery issues.
10. Large payout runs are announced to operations in advance so the wallet is funded.
11. A runbook exists for key rotation and incidents.

## 10) Ownership model

- **Your frontend:** collects input and shows results (including the verified holder
  name).
- **Your backend:** all calls to the Payment Service, keys, idempotency, retries,
  polling and reconciliation.
- **Payment Service:** validation, name verification, fees, your balances, funding
  collections, queueing, provider calls and status confirmation.
