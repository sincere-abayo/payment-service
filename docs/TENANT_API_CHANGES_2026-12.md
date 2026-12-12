# Payment Service — Tenant API Changes, December 2026

**Applies from:** 10 December 2026 (items 10–14: 12 December 2026) · **Base URL:** `https://payments.transpip.com`

This summarizes every change that affects tenant integrations. Items marked
**Action required** can break an existing integration; review them before your next
release.

## At a glance

| # | Change | Action required? |
|---|---|---|
| 1 | KitovuPay added as a provider for collections, disbursements and withdrawals | Only if you compare `provider` values |
| 2 | `provider` is now always lowercase | **Yes**, if you compare against `"XENTRY"` |
| 3 | Disbursements are recipients-only: no sender phone, no charge job | **Yes**, if you send `totalCharges` or `chargeReceiver` |
| 4 | `senderPhone`, `chargeReceiver`, `totalCharges` removed from responses and webhooks | Only if you read them |
| 5 | New command `WLT_VERIFY_3K4M` to look up a wallet's registered name | No (recommended) |
| 6 | KitovuPay verifies recipient names and refuses mismatched payouts | Recommended review |
| 7 | New job fields `sentName`, `registeredName`, `nameMatch` | No (additive) |
| 8 | Recipient `name` optional on KitovuPay | No |
| 9 | Clearer, faster failures for provider configuration problems | No |
| 10 | KitovuPay payouts are paid from your own balance; a short balance is refused with HTTP 400 | **Yes** |
| 11 | 400 RWF payout fee, deducted from the recipient by default; amounts ≤ 400 rejected | **Yes** |
| 12 | Job `amount` = what the recipient received; new `requestedAmount`, `providerFee`, `totalCharged` | **Yes**, if you reconcile on `amount` |
| 13 | New batch statuses `AWAITING_FUNDING`, `FUNDING_FAILED`, `FUNDING_ON_HOLD` | **Yes**: stop polling on `FUNDING_FAILED` |
| 14 | New `autoCollect` mode and commands `DSB_QUOTE_6H7J`, `LDG_BAL_1K2L`, `LDG_HIST_3M4N` | No (new features) |

---

## 1. KitovuPay is a new provider

Operations can now route collections, disbursements and withdrawals through
**KitovuPay** (MTN MoMo and Airtel Money, Rwanda) as well as XentriPay. Requests and
commands are unchanged; the provider used is returned in `provider`.

What differs on KitovuPay:

- **Collections:** `providerRef` is KitovuPay's transaction ID (a UUID, e.g.
  `edb525bc-a89e-4efb-a0d4-f8b87bf97725`) instead of a XentriPay `Ref…` id. The payer
  name sent to the provider is the wallet's registered holder name; `customerName` is
  a fallback. `customerEmail` is ignored.
- **Payouts:** `mtnRef` holds KitovuPay's transaction ID when it returns one,
  otherwise the service's 7-digit KitovuPay reference (e.g. `2335107`).
- **Failure messages** start with `KitovuPay:` / `KitovuPay disbursement rejected:` /
  `KitovuPay collection rejected:` instead of `XentriPay:`.

Payments already in progress keep the provider they started with.

## 2. `provider` is lowercase everywhere — **action required if you compare it**

`DSB_STATUS_4E5F`, `WDR_STATUS_7G8H`, `TNT_BTCHSTS_2C2D`, `TNT_LSTBTCH_1A1B` and
withdrawal replays previously returned `"XENTRY"` / `"KITOVUPAY"`. All tenant
responses now return lowercase (`"xentry"`, `"kitovupay"`, `"mtn"`), matching the
initiation and collection commands.

**Do:** compare `provider` case-insensitively.

## 3. Disbursements are recipients-only — **action required if you send charges**

Every payout is now a recipient, funded from the provider wallet.

| Field (in `DSB_INIT_3C4D`) | Before | Now |
|---|---|---|
| `senderPhone` | Required | Ignored if sent |
| `totalCharges` | Required, ≥ 1; created a separate charge payout | **Rejected** unless `0` or omitted |
| `chargeReceiver` | Required | **Rejected** if sent |
| `chargeReceiverName` | Optional | Ignored |

A request that still sends a charge fails with HTTP 400:

```text
totalCharges/chargeReceiver are no longer supported: add the fee receiver as an entry in recipients
```

**Migrate** by moving the fee into `recipients` and including it in `totalAmount`:

```diff
 {
   "apiKey": "<TENANT_KEY>",
   "idempotencyKey": "payout_order_8812_1",
   "userPseudoId": "user_abc123",
-  "senderPhone": "0788000000",
-  "totalAmount": 1000,
-  "totalCharges": 50,
-  "chargeReceiver": "0789000000",
-  "chargeReceiverName": "Jean Bizimana",
+  "totalAmount": 1050,
   "recipients": [
-    { "phone": "0781111111", "amount": 1000, "name": "Alice Uwase" }
+    { "phone": "0781111111", "amount": 1000, "name": "Alice Uwase" },
+    { "phone": "0789000000", "amount": 50,   "name": "Jean Bizimana" }
   ]
 }
```

The initiation message is now `Batch accepted. N payouts queued.` and `jobCount`
equals the number of recipients. Withdrawals (`WDR_INIT_5E6F`) are unchanged for
callers.

## 4. Removed response fields

`senderPhone`, `chargeReceiver` and `totalCharges` no longer appear in
`DSB_STATUS_4E5F`, `WDR_STATUS_7G8H`, `TNT_BTCHSTS_2C2D`, `TNT_LSTBTCH_1A1B` or the
`batch.completed` / `withdrawal.completed` webhooks. Batches created before this
change may still contain a job with `"type": "CHARGE"`; new batches only contain
`PAYOUT` jobs.

## 5. New command: `WLT_VERIFY_3K4M`

Look up a wallet's registered holder name before your user confirms a payment.

```json
// request
{ "apiKey": "<TENANT_KEY>", "phone": "0781111111" }

// response data
{ "phone": "0781111111", "network": "mtn", "accountName": "Alice UWASE", "verified": true }
```

Errors: 400 when the number is not MTN/Airtel Rwanda or no wallet is found
(`Wallet could not be verified: …`); 502 when verification is temporarily
unavailable. See the disbursement guide, §3.

**Recommended:** show `accountName` to your user, let them confirm, and send that
confirmed name as the recipient `name`.

## 6. Name check on KitovuPay payouts

Before each KitovuPay disbursement or withdrawal payout, the service looks up the
wallet's registered name. If you sent `name` and it does not match, the job fails
**before any money is sent**:

```text
Recipient name mismatch: "Alice Uwase" does not match the wallet's registered holder "Jean UWIMANA". Payout not sent; check the phone number or send the registered name.
```

Matching is tolerant: case, accents, punctuation, word order, extra registered given
names and small typos are ignored; at least two of your words (or your only word)
must appear in the registered name. `"Abayo Sincere"` matches
`"Sincere Aime Margot ABIREBEYE ABAYO"`; `"Alice Uwase"` does not match
`"Noel IMANISHIMWE"`.

Mismatched jobs are not retried automatically. Other jobs in the same batch are
unaffected (the batch ends `PARTIALLY_FAILED`). XentriPay name handling is unchanged.

## 7. New job fields

Every job in `DSB_STATUS_4E5F`, `WDR_STATUS_7G8H`, `TNT_BTCHSTS_2C2D` and the
completion webhooks now includes:

| Field | Meaning |
|---|---|
| `sentName` | The name you submitted, or `null` |
| `registeredName` | The wallet's registered holder name from the provider, or `null` |
| `nameMatch` | `true` / `false`, or `null` when either name is missing |

`recipientName` and `validatedRecipientName` are still returned unchanged. On
KitovuPay, `recipientName` now always keeps the name you sent and the verified name
is in `validatedRecipientName` / `registeredName`.

## 8. Recipient `name` is optional on KitovuPay

For KitovuPay disbursements and withdrawals, `name` may be omitted; the service pays
the wallet's verified holder and skips the name check. `name` remains **required**
for XentriPay. Sending a confirmed name is still recommended, because it is what
catches a wrong phone number.

## 9. Faster failures for provider configuration problems

If the service cannot reach the KitovuPay API (for example a misconfiguration on our
side), affected payments now fail within seconds with a `failReason` beginning
`KitovuPay returned a non-JSON response …`, instead of staying `PROCESSING` for up to
24 hours. Nothing is sent to the customer in that case. Report these to operations;
do not resubmit until we confirm the fix.

---

## 10–14. Balances, payout fees and collect-then-pay (from 12 December 2026)

These changes affect KitovuPay payouts and withdrawals. The full list of backend
changes, with examples and code, is in
**[TENANT_BACKEND_CHANGES_LEDGER_2026-12.md](TENANT_BACKEND_CHANGES_LEDGER_2026-12.md)**.
In short:

- **10. Your own balance.** You have a **collection** and a **disbursement** balance
  (`LDG_BAL_1K2L`). Payouts are paid from disbursement; a shortfall is moved
  automatically from collection. If both are short, `DSB_INIT_3C4D` /
  `WDR_INIT_5E6F` fail at once with HTTP 400 `Insufficient balance: …` and nothing
  is created. Collections credit your balance net of 3%.
- **11. Payout fee.** Each payout costs 400 RWF. By default
  (`payoutFeeBearer: "RECIPIENT"`) the recipient receives `amount − 400`, and
  amounts ≤ 400 are rejected. Send `"SENDER"` to pay the fee from your balance
  instead.
- **12. Job amounts.** `requestedAmount` is what you sent, `amount` is what the
  recipient received, `providerFee` is the fee. Match on `requestedAmount`.
- **13. New statuses.** `AWAITING_FUNDING` and `FUNDING_ON_HOLD` (keep polling,
  never resubmit) and `FUNDING_FAILED` (terminal, nothing was paid).
- **14. New features.** `autoCollect: true` with a `fundingPhone` collects the
  total plus 3% from a payer, then pays every recipient automatically.
  `DSB_QUOTE_6H7J` previews fees and amounts; `LDG_HIST_3M4N` lists balance
  movements.

How the money flows: [TENANT_WALLET_FUNDING_GUIDE.md](TENANT_WALLET_FUNDING_GUIDE.md).

---

## Checklist for your next release

- [ ] Compare `provider` case-insensitively.
- [ ] Stop sending `senderPhone`, `totalCharges`, `chargeReceiver`, `chargeReceiverName`;
      send fees as recipients.
- [ ] Stop reading `senderPhone`, `chargeReceiver`, `totalCharges` from responses.
- [ ] Accept a UUID in collection `providerRef` and a 7-digit value or UUID in `mtnRef`.
- [ ] Handle `Recipient name mismatch` failures (show the registered name, confirm the number).
- [ ] Optionally call `WLT_VERIFY_3K4M` before payouts and collections.
- [ ] Optionally use `sentName` / `registeredName` / `nameMatch` in your UI and reconciliation.
- [ ] Alert on `Insufficient Funds` payout failures and tell operations before large payout runs.
- [ ] Handle HTTP 400 `Insufficient balance:` at request time; never retry it automatically.
- [ ] Show recipients `amount − 400` (or the quote's `receives`), or send `payoutFeeBearer: "SENDER"`.
- [ ] Block recipient amounts ≤ 400 when the recipient pays the fee.
- [ ] Match jobs on `requestedAmount`; treat `amount` as "recipient received".
- [ ] Treat `FUNDING_FAILED` as terminal; never resubmit `AWAITING_FUNDING` / `FUNDING_ON_HOLD`.

**Updated guides:**
[Backend changes for balances & fees](TENANT_BACKEND_CHANGES_LEDGER_2026-12.md) ·
[Disbursement & withdrawal](TENANT_DISBURSEMENT_GUIDE.md) ·
[Payout status](TENANT_DISBURSEMENT_STATUS_GUIDE.md) ·
[Wallet funding](TENANT_WALLET_FUNDING_GUIDE.md) ·
[Application guideline](TENANT_APPLICATION_GUIDELINE.md)
      