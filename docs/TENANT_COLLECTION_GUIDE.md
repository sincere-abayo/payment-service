# Tenant Collection Guide

How your backend requests a mobile money payment from a customer (MTN MoMo or
Airtel Money, Rwanda) and confirms it.

> What changed recently? See [TENANT_API_CHANGES_2026-12.md](TENANT_API_CHANGES_2026-12.md).

Collections use the same command endpoint and authentication as the rest of the
service:

```http
POST /
Content-Type: application/json
x-api-key: <SERVICE_KEY>
x-command: COL_INIT_8A9B
```

Your tenant key goes in the body as `apiKey`. Call the service from your backend only.

## 1. How a collection works

1. You call `COL_INIT_8A9B`. The service accepts it immediately (`QUEUED`).
2. The service sends the request to the provider routed for collections
   (`kitovupay` or `xentry`); the customer receives a Mobile Money prompt on their
   phone and approves it with their PIN.
3. The service confirms the result with the provider (first check after ~30 s,
   then exponential backoff up to every 30 min, and immediately when the provider
   sends a callback).
4. The collection becomes `SUCCESS` or `FAILED`; you poll `COL_STATUS_9C0D` and/or
   receive a `collection.completed` webhook.

Do not grant value until the status is `SUCCESS`.

## 2. Optional: show the payer's registered name — `WLT_VERIFY_3K4M`

```json
{ "apiKey": "<TENANT_KEY>", "phone": "0781111111" }
```

Returns `{ "phone": "0781111111", "network": "mtn", "accountName": "Alice UWASE", "verified": true }`.
Use it to let your customer confirm the number before the prompt is sent. Full
details and errors are in the disbursement guide, §3.

## 3. Initiate — `COL_INIT_8A9B`

```json
{
  "apiKey": "<TENANT_KEY>",
  "idempotencyKey": "collection-order-8812-1",
  "userPseudoId": "customer-123",
  "phone": "0781111111",
  "amount": 500,
  "customerName": "Alice Uwase",
  "customerEmail": "alice@example.com"
}
```

| Field | Required | Rules |
|---|---|---|
| `idempotencyKey` | ✅ | Unique per collection attempt; repeating it returns the original collection |
| `userPseudoId` | ✅ | Your reference for the customer/order |
| `phone` | ✅ | `07…`, `2507…` or `+2507…`; normalized to `07…` |
| `amount` | ✅ | Whole number, at least 100 RWF |
| `customerName` | ⬜ | Payer's name (see below) |
| `customerEmail` | ⬜ | Valid email; used by XentriPay, ignored by KitovuPay |

**Payer name.** With KitovuPay the service looks up the wallet's registered holder
name and sends that to the provider, so `customerName` is only a fallback. With
XentriPay `customerName` is sent as given. If no name is available at all, your
`userPseudoId` is used — so always send a real `customerName` when you have one.

**Response `data`**

```json
{
  "collectionId": "938af9e1-31c8-49ce-9f68-9b2c7c59b234",
  "status": "QUEUED",
  "provider": "kitovupay",
  "userPseudoId": "customer-123",
  "phone": "0781111111",
  "amount": 500,
  "message": "Collection accepted and queued for processing."
}
```

`QUEUED` only means the request was accepted; the provider is contacted a moment
later. A configuration problem therefore shows up in the status, not here.

## 4. Check status — `COL_STATUS_9C0D`

```json
{ "apiKey": "<TENANT_KEY>", "collectionId": "938af9e1-31c8-49ce-9f68-9b2c7c59b234" }
```

**Response `data`**

```json
{
  "collectionId": "938af9e1-31c8-49ce-9f68-9b2c7c59b234",
  "status": "SUCCESS",
  "provider": "kitovupay",
  "userPseudoId": "customer-123",
  "phone": "0781111111",
  "amount": 500,
  "providerRef": "edb525bc-a89e-4efb-a0d4-f8b87bf97725",
  "failReason": null,
  "createdAt": "2026-12-09T19:26:03.514Z",
  "updatedAt": "2026-12-09T19:27:35.049Z"
}
```

| Status | Meaning | Your action |
| --- | --- | --- |
| `QUEUED` | Accepted, not yet sent to the provider | Keep polling |
| `PROCESSING` | Prompt sent; waiting for the customer or the next confirmation check | Keep polling; do not retry |
| `SUCCESS` | Provider confirmed the payment | Grant value |
| `FAILED` | Customer declined, provider rejected, or not confirmed within 24 h | Read `failReason`; do not grant value |

`providerRef` is the provider's own transaction reference: a UUID for KitovuPay,
a `Ref…` id for XentriPay. `provider` is always lowercase.

Typical `failReason` values:

```text
KitovuPay: <provider reason>                                ← customer declined / provider failure
KitovuPay collection rejected: <provider message>
Provider status not confirmed within 24 hours (providerRef: …)
KitovuPay returned a non-JSON response (HTTP 403, …) …       ← operations issue, contact support
```

A customer who approves late may take a few minutes to show `SUCCESS`, because
confirmation checks become less frequent over time.

## 5. Completion webhook

When the collection reaches `SUCCESS` or `FAILED`, the service POSTs once to your
`webhookUrl`:

```json
{
  "event": "collection.completed",
  "collectionId": "938af9e1-31c8-49ce-9f68-9b2c7c59b234",
  "tenantId": "<your tenant id>",
  "userPseudoId": "customer-123",
  "phone": "0781111111",
  "amount": 500,
  "status": "SUCCESS",
  "provider": "kitovupay",
  "providerRef": "edb525bc-a89e-4efb-a0d4-f8b87bf97725",
  "failReason": null,
  "timestamp": "2026-12-09T19:27:35.100Z"
}
```

- The webhook is **not signed**: respond `2xx` quickly, then confirm with
  `COL_STATUS_9C0D` before granting value.
- Delivery is retried up to 5 times with exponential backoff from 30 s, then
  dropped — polling remains your source of truth.
- Handle duplicates idempotently using `collectionId`.
