# Payment Service — Backend Developer Documentation

> Complete technical reference for backend engineers working on the command-based NestJS payment service.

> Implementation status (December 2026): Auth, admin tenant management, provider routing, collections, disbursements (recipients-only), withdrawals, wallet-name verification, provider callbacks/status polling and outbound tenant webhooks are live. Providers: **KitovuPay** (live in production for collection, disbursement and withdrawal), **XentriPay**, and **MTN direct** (transfer execution still partial).
>
> Tenant-facing docs (in `docs/`): `TENANT_APPLICATION_GUIDELINE.md`, `TENANT_DISBURSEMENT_GUIDE.md`, `TENANT_DISBURSEMENT_STATUS_GUIDE.md`, `TENANT_WALLET_FUNDING_GUIDE.md`, the change log `TENANT_API_CHANGES_2026-12.md`, and the upgrade guide for balances and fees `TENANT_BACKEND_CHANGES_LEDGER_2026-12.md`.

---

## Table of Contents

1. [System Overview](#1-system-overview)
2. [Architecture](#2-architecture)
3. [Project Structure](#3-project-structure)
4. [Tech Stack](#4-tech-stack)
5. [Environment Setup](#5-environment-setup)
6. [Database Schema](#6-database-schema)
7. [Command Pattern](#7-command-pattern)
8. [Authentication & Security](#8-authentication--security)
9. [API Reference — All Commands](#9-api-reference--all-commands)
10. [Disbursement Flow](#10-disbursement-flow)
11. [Queue & Worker System](#11-queue--worker-system)
12. [Webhook & Callback System](#12-webhook--callback-system)
13. [MTN MoMo Integration](#13-mtn-momo-integration)
14. [Admin Module](#14-admin-module)
15. [Error Handling](#15-error-handling)
16. [Docker & Deployment](#16-docker--deployment)
17. [Kubernetes](#17-kubernetes)
18. [Security Checklist](#18-security-checklist)
19. [Development Workflow](#19-development-workflow)
20. [Postman & Testing](#20-postman--testing)

---

## 1. System Overview

This platform is a **multi-tenant payment middleware** that sits between client applications (tenant apps) and Rwanda mobile money providers (KitovuPay, XentriPay, MTN direct). Businesses integrate once via API key and use the platform to collect from customers and pay out to wallets.

### What it does

- **Collections:** requests a Mobile Money payment from a customer (`COL_INIT_8A9B`)
- **Disbursements:** splits a batch into one payout job per recipient (`DSB_INIT_3C4D`) — recipients only; no sender phone and no charge job
- **Withdrawals:** single-recipient payout batches (`WDR_INIT_5E6F`)
- **Wallet verification:** looks up a wallet's registered holder name (`WLT_VERIFY_3K4M`) and, on KitovuPay, refuses payouts whose tenant-supplied name does not match
- Routes each flow to the provider chosen by `ADM_SETRTE_5I7K` and pins it per batch/collection
- Confirms results through provider callbacks and status polling
- Notifies the tenant app of final results via webhook

### Key design decisions

| Decision   | Choice                                    | Reason                                               |
| ---------- | ----------------------------------------- | ---------------------------------------------------- |
| API style  | Single endpoint, command-based            | Uniform security, easier versioning, no route sprawl |
| Framework  | NestJS (TypeScript)                       | Modular, DI-first, enterprise-grade                  |
| DB ORM     | Prisma + PostgreSQL                       | Type-safe queries, migrations, schema-as-code        |
| Queue      | BullMQ + Redis                            | Reliable async job processing with retries           |
| Auth       | JWT + TOTP 2FA (admin), API Key (tenants) | Layered security per actor type                      |
| Deployment | Docker + Kubernetes                       | Scalable, zero-downtime deploys                      |

---

## 2. Architecture

### High-level flow

```
Tenant App
  │
  │  POST /  { x-command, x-api-key (common), Authorization?, apiKey? }
  ▼
API Gateway (NestJS MasterController)
  │
  ├── MasterGuard  →  common x-api-key validate  →  JWT/API key validate per command  →  Role check
  │
  ├── CommandRegistry.resolve(x-command)
  │
  ▼
Command Handler (inside feature module)
  │
  ├── [Auth]         ADM_LOGIN_*, ADM_VERIFY2FA_*
  ├── [Admin]        ADM_REGTNT_*, ADM_GETTNT_*, ADM_UPDTNT_*, ADM_APPROV_*, ADM_REVTNT_*, ADM_GENKEY_*, ADM_REVKEY_*, ADM_REGKEY_*,
  │                  ADM_GETRTE_*/ADM_SETRTE_*, ADM_GETKTV_*/ADM_SETKTV_*, ADM_GETXTR_*/ADM_SETXTR_*, ADM_GETMTN_*/ADM_SETMTN_*
  ├── [Tenant]       TNT_LSTBTCH_*, TNT_BTCHSTS_*
  ├── [Collection]   COL_INIT_*, COL_STATUS_*, WLT_VERIFY_*
  └── [Disbursement] DSB_INIT_*, DSB_STATUS_*, WDR_INIT_*, WDR_STATUS_*
        │
        ▼
    DisbursementService
        │
        ├── Store batch in DB (status: PROCESSING, provider pinned)
        ├── Create one DisbursementJob (PAYOUT) per recipient
        └── Enqueue jobs → BullMQ "disbursement"
              │
              ▼
          DisbursementProcessor (Worker)
              │
              ├── Pick job from queue
              ├── PaymentProviderService.transferWithProvider() → pinned provider (kitovupay | xentry | mtn)
              │     └── KitovuPay: verify wallet name → refuse on mismatch → submit payout
              ├── Final status via provider callback (→ status lookup) or status poll
              └── Update job status → WebhookService.dispatchBatchWebhook()
                        │
                        ▼
                  WebhookService
                        │
                        ├── Build payload { batch, jobs[] }
                        ├── POST to tenant webhookUrl
                        └── Retry with exponential backoff on failure
```

### Module dependency graph

```
AppModule
  ├── ConfigModule (global)
  ├── ThrottlerModule (global)
  ├── BullModule (global)
  ├── PrismaModule (global)
  ├── QueueModule            (queues: disbursement, collection, webhook)
  ├── PaymentProviderModule  (routing, KitovuPay, XentriPay, MTN providers + configs)
  ├── AuthModule      → MasterModule, PrismaModule, JwtModule
  ├── AdminModule     → MasterModule, PrismaModule, PaymentProviderModule
  ├── TenantModule    → MasterModule, PrismaModule
  ├── DisbursementModule → MasterModule, PrismaModule, QueueModule, PaymentProviderModule, WebhookModule
  ├── CollectionModule   → MasterModule, PrismaModule, QueueModule, PaymentProviderModule, WebhookModule
  ├── WebhookModule   → PrismaModule, QueueModule, PaymentProviderModule
  └── MasterModule    ← (loaded last)
```

---

## 3. Project Structure

```
/project-root
│
├── src/
│   ├── main.ts                           # Entrypoint: helmet, CORS, Swagger, pipes
│   ├── app.module.ts                     # Root module wiring
│   │
│   ├── master/
│   │   ├── command.registry.ts           # Map<code, CommandDefinition>
│   │   ├── master.controller.ts          # POST / — single endpoint
│   │   └── master.module.ts
│   │
│   ├── auth/
│   │   ├── auth.service.ts               # Login, JWT, 2FA logic
│   │   ├── auth.commands.ts              # Registers ADM_LOGIN_*, ADM_VERIFY2FA_*
│   │   └── auth.module.ts
│   │
│   ├── admin/
│   │   ├── admin.service.ts              # Tenant mgmt, API key ops, audit log
│   │   ├── admin.commands.ts             # Registers ADM_APPROV_*, ADM_REVOKE_*, etc.
│   │   └── admin.module.ts
│   │
│   ├── tenant/
│   │   ├── tenant.service.ts             # Batch queries, status lookups per tenant
│   │   ├── tenant.commands.ts            # Registers TNT_* commands
│   │   └── tenant.module.ts
│   │
│   ├── disbursement/
│   │   ├── disbursement.service.ts       # Batch + withdrawal creation (recipients-only)
│   │   ├── disbursement.processor.ts     # BullMQ worker — submits payouts, polls status
│   │   ├── disbursement.commands.ts      # Registers DSB_* and WDR_* commands
│   │   ├── job-names.ts                  # sentName / registeredName / nameMatch output fields
│   │   └── name-mismatch-retry.service.ts # XentriPay name-mismatch resubmission
│   │
│   ├── collection/
│   │   ├── collection.service.ts         # COL_INIT / COL_STATUS
│   │   ├── collection.processor.ts       # Worker — initiates collections, polls status
│   │   ├── collection.commands.ts
│   │   └── wallet-verification.commands.ts # WLT_VERIFY_3K4M
│   │
│   ├── payment/
│   │   ├── payment-provider.service.ts   # Provider registry + "is configured" checks
│   │   ├── provider-routing.service.ts   # ADM_SETRTE routing (collection/disbursement/withdraw)
│   │   ├── kitovupay/
│   │   │   ├── kitovupay-config.service.ts # DB-backed baseUrl/apiKey/apiSecret/callbackUrl
│   │   │   ├── kitovupay.helper.ts       # Signed HTTP client (collect, payout, status, number verification)
│   │   │   ├── kitovupay.provider.ts     # collect()/transfer() + name check
│   │   │   └── name-match.ts             # Fuzzy name comparison
│   │   ├── xentry-pay/                   # XentriPay client/provider/config
│   │   └── mtn/                          # MTN direct client/provider/config
│   │
│   ├── webhook/
│   │   ├── webhook.service.ts            # Tenant webhook dispatch + delivery
│   │   ├── webhook.processor.ts          # Worker for the "webhook" queue
│   │   ├── webhook.xentry.controller.ts  # POST /webhooks/providers/xentripay
│   │   ├── webhook.kitovupay.controller.ts            # POST /webhooks/providers/kitovupay/disbursement
│   │   ├── webhook.kitovupay-collection.controller.ts # POST /webhooks/providers/kitovupay/collection
│   │   └── webhook.controller.ts         # POST /mtn-callback
│   │
│   ├── queue/
│   │   ├── queue.module.ts               # BullMQ queue registration
│   │   └── queue.constants.ts            # Queue + job name constants
│   │
│   └── common/
│       ├── enums/
│       │   └── role.enum.ts              # Role.ADMIN | Role.TENANT
│       ├── guards/
│       │   └── master.guard.ts           # JWT + API key + role enforcement
│       ├── pipes/
│       │   └── validation.pipe.ts
│       ├── filters/
│       │   └── exception.filter.ts       # Global error shape
│       └── interceptors/
│           └── logging.interceptor.ts    # Per-command request logs
│
├── prisma/
│   ├── schema.prisma                     # Full DB schema
│   └── seed.ts                           # Seeds initial admin account
│
├── k8s/
│   ├── namespace.yaml
│   ├── deployment.yaml
│   ├── service.yaml
│   ├── ingress.yaml                      # TLS + nginx rate limiting
│   ├── configmap.yaml
│   ├── secrets.yaml
│   └── hpa.yaml                          # Auto-scale 2 → 10 pods
│
├── postman/
│   └── collection.json
│
├── Dockerfile                            # Multi-stage, non-root user
├── docker-compose.yml                    # API + PostgreSQL + Redis
├── docker-entrypoint.sh                  # migrate → seed → start
├── .env.example
└── package.json
```

---

## 4. Tech Stack

| Layer              | Technology                                   | Version |
| ------------------ | -------------------------------------------- | ------- |
| Runtime            | Node.js                                      | 20 LTS  |
| Framework          | NestJS                                       | ^10     |
| Language           | TypeScript                                   | ^5      |
| Database           | PostgreSQL                                   | 16      |
| ORM                | Prisma                                       | ^5      |
| Queue              | BullMQ                                       | ^5      |
| Cache/Queue broker | Redis                                        | 7       |
| Auth               | JWT (`@nestjs/jwt`) + bcrypt + otplib (TOTP) | latest  |
| HTTP security      | helmet, compression, throttler               | latest  |
| Docs               | Swagger (`@nestjs/swagger`)                  | latest  |
| Container          | Docker (multi-stage)                         | latest  |
| Orchestration      | Kubernetes                                   | 1.28+   |

### Key packages

```json
{
  "dependencies": {
    "@nestjs/common": "^10",
    "@nestjs/core": "^10",
    "@nestjs/config": "^3",
    "@nestjs/jwt": "^10",
    "@nestjs/swagger": "^7",
    "@nestjs/throttler": "^5",
    "@nestjs/bullmq": "^10",
    "@prisma/client": "^5",
    "bullmq": "^5",
    "bcrypt": "^5",
    "otplib": "^12",
    "qrcode": "^1",
    "helmet": "^7",
    "compression": "^1",
    "class-validator": "^0.14",
    "class-transformer": "^0.5",
    "axios": "^1"
  },
  "devDependencies": {
    "prisma": "^5",
    "typescript": "^5",
    "@types/node": "^20",
    "@types/bcrypt": "^5",
    "ts-node": "^10"
  }
}
```

---

## 5. Environment Setup

### Local development

```bash
# 1. Clone and install
git clone <repo>
cd project-root
npm install

# 2. Configure environment
cp .env.example .env
# Fill in all values in .env

# 3. Start infrastructure (PostgreSQL + Redis)
docker-compose up postgres redis -d

# 4. Run migrations
npx prisma migrate dev

# 5. Seed admin account
npx ts-node prisma/seed.ts

# 6. Start dev server
npm run start:dev

# Swagger docs available at:
# http://localhost:3000/docs
```

### Environment variables reference

| Variable               | Required | Description                                                        |
| ---------------------- | -------- | ------------------------------------------------------------------ |
| `NODE_ENV`             | yes      | `development` \| `production`                                      |
| `PORT`                 | no       | Default `3000`                                                     |
| `COMMON_X_API_KEY`     | yes      | Shared header key required for every command request (`x-api-key`) |
| `DATABASE_URL`         | yes      | PostgreSQL connection string                                       |
| `REDIS_HOST`           | yes      | Redis hostname                                                     |
| `REDIS_PORT`           | yes      | Default `6379`                                                     |
| `REDIS_PASSWORD`       | yes      | Redis auth password                                                |
| `JWT_SECRET`           | yes      | Min 32 chars, random string                                        |
| `JWT_EXPIRES_IN`       | no       | Default `8h`                                                       |
| _(provider settings)_  | no       | Provider credentials are **not read from env** — configure them in the DB via `ADM_SETKTV_1A2B`, `ADM_SETXTR_1P3R`, `ADM_SETMTN_9X1Z` and route them via `ADM_SETRTE_5I7K` |
| `KITOVUPAY_NAME_CHECK` | no       | `off` disables the KitovuPay recipient-name mismatch check (default on) |
| `KITOVUPAY_USER_AGENT` | no       | Overrides the browser-style `User-Agent` sent to KitovuPay (its CDN rejects non-browser agents) |
| `WITHDRAW_MAX_AMOUNT_RWF` | no    | Maximum single withdrawal, default `10000000` |
| `ADMIN_EMAIL`          | yes      | Initial admin email (seed)                                         |
| `ADMIN_PASSWORD`       | yes      | Initial admin password (seed)                                      |
| `ALLOWED_ORIGINS`      | no       | Comma-separated CORS origins                                       |
| `THROTTLE_TTL`         | no       | Rate limit window ms, default `60000`                              |
| `THROTTLE_LIMIT`       | no       | Max requests per window, default `60`                              |
| `RUN_SEED`             | no       | `true` to seed on Docker start                                     |

---

## 6. Database Schema

### Entity relationship summary

```
Admin ──────────────── AdminAction
  (1)                     (many)

TenantApp ──────────── ApiKey
  (1)                   (many)
  │
  ├──────────────────── DisbursementBatch
  │                         (many)
  │                           │
  │                           ├──── DisbursementJob (many)
  │                           └──── WebhookLog (one per batch)
  │
  ├──────────────────── Collection (many)
  │                           └──── WebhookLog (one per collection)
  │
  └──────────────────── WebhookLog (many)
```

### Models

#### `Admin`

| Field              | Type          | Notes                             |
| ------------------ | ------------- | --------------------------------- |
| `id`               | UUID PK       |                                   |
| `email`            | String unique |                                   |
| `passwordHash`     | String        | bcrypt, cost factor 12            |
| `twoFactorSecret`  | String?       | TOTP secret, nullable until setup |
| `twoFactorEnabled` | Boolean       | Default false                     |
| `lastLoginAt`      | DateTime?     |                                   |

#### `AdminAction` (audit log)

| Field        | Type            | Notes                      |
| ------------ | --------------- | -------------------------- |
| `id`         | UUID PK         |                            |
| `adminId`    | UUID FK → Admin |                            |
| `action`     | String          | e.g. `APPROVED_TENANT`     |
| `targetType` | String          | e.g. `TenantApp`, `ApiKey` |
| `targetId`   | String          | ID of affected record      |
| `note`       | String?         | Optional reason            |

#### `TenantApp`

| Field        | Type          | Notes                                       |
| ------------ | ------------- | ------------------------------------------- |
| `id`         | UUID PK       |                                             |
| `name`       | String        |                                             |
| `email`      | String unique |                                             |
| `webhookUrl` | String?       | Where to POST results                       |
| `status`     | Enum          | `PENDING \| ACTIVE \| SUSPENDED \| REVOKED` |

#### `ApiKey`

| Field       | Type                | Notes                   |
| ----------- | ------------------- | ----------------------- |
| `id`        | UUID PK             |                         |
| `tenantId`  | UUID FK → TenantApp |                         |
| `key`       | String unique       | SHA-256 hash of raw key |
| `status`    | Enum                | `ACTIVE \| REVOKED`     |
| `revokedAt` | DateTime?           |                         |

> **Important:** The raw API key is shown only once on creation. Only the SHA-256 hash is stored.

#### `DisbursementBatch`

| Field            | Type                | Notes                                                            |
| ---------------- | ------------------- | ---------------------------------------------------------------- |
| `id`             | UUID PK             |                                                                  |
| `tenantId`       | UUID FK → TenantApp |                                                                  |
| `idempotencyKey` | String?             | Unique per tenant                                                |
| `provider`       | Enum                | Provider pinned at creation (`KITOVUPAY \| XENTRY \| MTN \| ITEC`) |
| `userPseudoId`   | String              | End-user within the tenant app                                   |
| `isWithdraw`     | Boolean             | `true` for `WDR_INIT_5E6F` batches                               |
| `totalAmount`    | Int                 | Sum of all recipient amounts (RWF)                               |
| `senderPhone`    | String?             | **Deprecated** — `null` on new batches; historical data only     |
| `totalCharges`   | Int                 | **Deprecated** — `0` on new batches                              |
| `chargeReceiver` | String?             | **Deprecated** — `null` on new batches                           |
| `status`         | Enum                | `PENDING \| PROCESSING \| COMPLETED \| PARTIALLY_FAILED`         |

#### `DisbursementJob`

| Field        | Type                        | Notes                                       |
| ------------ | --------------------------- | ------------------------------------------- |
| `id`         | UUID PK                     |                                             |
| `batchId`    | UUID FK → DisbursementBatch |                                             |
| `phone`      | String                      | Recipient phone number                      |
| `amount`     | Int                         | Amount for this transfer                    |
| `jobType`    | Enum                        | `PAYOUT` (`CHARGE` only on batches created before Dec 2026) |
| `status`     | Enum                        | `QUEUED \| PROCESSING \| SUCCESS \| FAILED` |
| `mtnRef`     | String?                     | Provider reference (KitovuPay transactionId or 7-digit externalId; XentriPay ref) |
| `recipientName` | String?                  | Name sent by the tenant (XentriPay may overwrite it with its validated name) |
| `validatedRecipientName` | String?         | Registered holder name from the provider (KitovuPay verification or XentriPay mismatch) |
| `telecomProviderId` | String?              | `63510` MTN / `63514` Airtel |
| `kitovuExternalId` | String? unique        | 7-digit KitovuPay externalId used for status lookups |
| `nameRetryCount` | Int                     | XentriPay name-mismatch resubmissions used (max 2) |
| `failReason` | String?                     | Error message if failed                     |

#### `Collection`

| Field              | Type       | Notes |
| ------------------ | ---------- | ----- |
| `id`               | UUID PK    | Returned as `collectionId` |
| `tenantId`         | UUID FK    | |
| `idempotencyKey`   | String?    | Unique per tenant |
| `provider`         | Enum       | Pinned at creation |
| `userPseudoId`, `phone`, `amount` | | Phone stored as `07…` |
| `status`           | Enum       | `QUEUED \| PROCESSING \| SUCCESS \| FAILED` |
| `mtnRef`           | String?    | Provider reference, returned to tenants as `providerRef` (KitovuPay: transactionId UUID) |
| `kitovuExternalId` | String? unique | 6-digit KitovuPay externalId used for status lookups and callbacks |
| `failReason`       | String?    | |

#### `WebhookLog`

| Field           | Type                        | Notes                                      |
| --------------- | --------------------------- | ------------------------------------------ |
| `id`            | UUID PK                     |                                            |
| `batchId`       | UUID? FK → DisbursementBatch | Unique — at most one webhook per batch    |
| `collectionId`  | UUID? FK → Collection       | Unique — at most one webhook per collection |
| `tenantId`      | UUID FK → TenantApp         |                                            |
| `url`           | String                      | Tenant webhook URL at time of send         |
| `payload`       | Json                        | Full payload sent                          |
| `status`        | Enum                        | `PENDING \| SUCCESS \| FAILED \| RETRYING` |
| `attempts`      | Int                         | Retry counter                              |
| `lastAttemptAt` | DateTime?                   |                                            |

---

## 7. Command Pattern

### How it works

Every API request hits `POST /`. The `x-command` header determines what gets executed.

```
POST /
Headers:
  x-command: ADM_LOGIN_1A2B
  x-api-key: <COMMON_X_API_KEY>        ← required for every command
  Authorization: Bearer <jwt>          ← required for commands with requiresJwt=true
Body:
  {
    "apiKey": "raw_tenant_key",        ← tenant-only commands in next phase
    ...
  }
```

### Command definition interface

```typescript
interface CommandDefinition {
  code: string; // e.g. "DSB_INIT_3C4D"
  description: string; // shown in Swagger
  roles: Role[]; // [Role.ADMIN] or [Role.TENANT]
  requiresJwt: boolean; // enforce Bearer token
  requiresApiKey: boolean; // enforce API key
  handler: (payload: any, context: CommandContext) => Promise<any>;
}

interface CommandContext {
  tenantId?: string; // resolved from API key
  adminId?: string; // resolved from JWT
  userId?: string; // userPseudoId from payload/JWT
  role: Role;
  ip: string;
}
```

### Command naming convention

```
{MDL}_{ACTN}_{HASH}

MDL   = 3-letter module code  (ADM, DSB, TNT, WBH)
ACTN  = action abbreviation   (LOGIN, INIT, APPROV, REVOKE)
HASH  = 4-char unique code    (1A2B, 3C4D, ...)
```

### Registering a command

Each feature module implements `OnModuleInit` and registers its commands:

```typescript
@Injectable()
export class MyCommands implements OnModuleInit {
  constructor(
    private readonly registry: CommandRegistry,
    private readonly myService: MyService,
  ) {}

  onModuleInit() {
    this.registry.register({
      code: "MDL_ACTN_XXXX",
      description: "Does something useful",
      roles: [Role.ADMIN],
      requiresJwt: true,
      requiresApiKey: false,
      handler: async (payload, context) => {
        return this.myService.doSomething(payload, context);
      },
    });
  }
}
```

### Response envelope

Every command returns the same shape:

```json
{
  "success": true,
  "command": "DSB_INIT_3C4D",
  "data": { ... },
  "timestamp": "2025-01-01T00:00:00.000Z"
}
```

Error shape:

```json
{
  "success": false,
  "statusCode": 401,
  "message": "Invalid or expired token",
  "timestamp": "2025-01-01T00:00:00.000Z"
}
```

---

## 8. Authentication & Security

### Security layers (in order of execution)

```
Request
  │
  ├── 1. Helmet (security headers)
  ├── 2. CORS (POST only, whitelisted origins)
  ├── 3. Rate limiter (60 req/min per IP)
  ├── 4. MasterGuard
  │       ├── a. Resolve command from registry
  │       ├── b. Validate common x-api-key header (all commands)
  │       ├── c. JWT validation (if requiresJwt)
  │       ├── d. Tenant API key validation from body (tenant commands, next phase)
  │       └── e. Role check (command.roles includes request role?)
  ├── 5. ValidationPipe (DTO whitelist + transform)
  └── 6. Command handler
```

### Admin authentication flow

```
Step 1 — ADM_LOGIN_1A2B
  POST /
  Headers: { x-api-key: <COMMON_X_API_KEY>, x-command: ADM_LOGIN_1A2B }
  Body: { email, password }
  → Returns: { requires2FA: true, preAuthToken }   (if 2FA enabled)
  → Returns: { requires2FA: false, accessToken }   (if no 2FA)

Step 2 — ADM_VERIFY2FA_2C3D  (only if 2FA enabled)
  POST /
  Headers: { x-api-key: <COMMON_X_API_KEY>, x-command: ADM_VERIFY2FA_2C3D }
  Body: { preAuthToken, totpCode }
  → Returns: { accessToken }

All subsequent admin calls:
  POST /
  Headers: x-api-key: <COMMON_X_API_KEY>
           Authorization: Bearer <accessToken>
           x-command: ADM_*
```

### Tenant authentication flow

```
Tenant flows are planned for next phase. They will require both keys:

  POST /
  Headers: {
    x-api-key: <COMMON_X_API_KEY>,
    x-command: DSB_INIT_3C4D
  }
  Body: {
    apiKey: "raw_tenant_api_key",
    userPseudoId: "user_123",
    ...command-specific fields
  }

No JWT needed for tenant flows — tenant apiKey identifies tenant while common x-api-key authorizes service access.
```

### API key lifecycle

```
1. Admin registers tenant    → TenantApp created (status: PENDING)
2. Admin approves tenant     → TenantApp status: ACTIVE
3. System auto-generates key → Raw key shown ONCE to admin
                             → SHA-256 hash stored in DB
4. Admin shares key with tenant
5. Admin can revoke key      → ApiKey status: REVOKED
6. Admin can regenerate key  → Old key revoked, new key created
```

### JWT token types

| Token          | Purpose                              | Expiry            | Payload                           |
| -------------- | ------------------------------------ | ----------------- | --------------------------------- |
| Pre-auth token | Between login steps when 2FA enabled | 5 min             | `{ sub, role, step: 'pre-auth' }` |
| Access token   | Full admin session                   | 8h (configurable) | `{ sub, role: 'ADMIN' }`          |

### Security headers (via helmet)

- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `X-XSS-Protection: 1; mode=block`
- `Strict-Transport-Security` (HSTS)
- `Content-Security-Policy`

---

## 9. API Reference — All Commands

### Auth commands

| Code                  | Roles | JWT | API Key           | Description                     |
| --------------------- | ----- | --- | ----------------- | ------------------------------- |
| `ADM_LOGIN_1A2B`      | ADMIN | ✗   | ✓ (common header) | Email + password login          |
| `ADM_VERIFY2FA_2C3D`  | ADMIN | ✗   | ✓ (common header) | Verify TOTP to get access token |
| `ADM_SETUP2FA_3E4F`   | ADMIN | ✓   | ✓ (common header) | Generate 2FA secret + QR code   |
| `ADM_CONFIRM2FA_4G5H` | ADMIN | ✓   | ✓ (common header) | Confirm 2FA setup               |

#### `ADM_LOGIN_1A2B`

```json
// Request body
{ "email": "admin@example.com", "password": "StrongPass123!" }

// Response (2FA enabled)
{ "requires2FA": true, "preAuthToken": "eyJ..." }

// Response (2FA disabled)
{ "requires2FA": false, "accessToken": "eyJ..." }
```

#### `ADM_VERIFY2FA_2C3D`

```json
// Request body
{ "preAuthToken": "eyJ...", "totpCode": "123456" }

// Response
{ "accessToken": "eyJ..." }
```

---

### Admin commands

| Code               | Roles | JWT | API Key           | Description                       |
| ------------------ | ----- | --- | ----------------- | --------------------------------- |
| `ADM_REGTNT_5I6J`  | ADMIN | ✓   | ✓ (common header) | Register new tenant app           |
| `ADM_LSTTNT_3U4V`  | ADMIN | ✓   | ✓ (common header) | List all tenants with details     |
| `ADM_DASHST_8D9E`  | ADMIN | ✓   | ✓ (common header) | Dashboard statistics (date-aware) |
| `ADM_REPORT_0F1G`  | ADMIN | ✓   | ✓ (common header) | Reports with date filters         |
| `ADM_GETTNT_2A3B`  | ADMIN | ✓   | ✓ (common header) | Get tenant with API key metadata  |
| `ADM_UPDTNT_4C5D`  | ADMIN | ✓   | ✓ (common header) | Update tenant profile data        |
| `ADM_APPROV_6K7L`  | ADMIN | ✓   | ✓ (common header) | Approve pending tenant            |
| `ADM_SUSPTNT_7M8N` | ADMIN | ✓   | ✓ (common header) | Suspend active tenant             |
| `ADM_REVTNT_8O9P`  | ADMIN | ✓   | ✓ (common header) | Permanently revoke tenant         |
| `ADM_GENKEY_9Q0R`  | ADMIN | ✓   | ✓ (common header) | Generate API key for tenant       |
| `ADM_REVKEY_1S2T`  | ADMIN | ✓   | ✓ (common header) | Revoke an API key                 |
| `ADM_REGKEY_6E7F`  | ADMIN | ✓   | ✓ (common header) | Regenerate tenant API key         |
| `ADM_GETRTE_3E5G`  | ADMIN | ✓   | ✓ (common header) | Get payment provider routing      |
| `ADM_SETRTE_5I7K`  | ADMIN | ✓   | ✓ (common header) | Set payment provider routing      |
| `ADM_GETXTR_7M9O`  | ADMIN | ✓   | ✓ (common header) | Get Xentry Pay settings           |
| `ADM_SETXTR_1P3R`  | ADMIN | ✓   | ✓ (common header) | Set Xentry Pay settings           |
| `ADM_GETMTN_5T7V`  | ADMIN | ✓   | ✓ (common header) | Get MTN MoMo direct API settings  |
| `ADM_SETMTN_9X1Z`  | ADMIN | ✓   | ✓ (common header) | Set MTN MoMo direct API settings  |
| `ADM_GETKTV_3C4D`  | ADMIN | ✓   | ✓ (common header) | Get KitovuPay settings            |
| `ADM_SETKTV_1A2B`  | ADMIN | ✓   | ✓ (common header) | Set KitovuPay settings            |
| `ADM_WLTXFR_7K2M`  | ADMIN | ✓   | ✓ (common header) | KitovuPay wallet transfer: collection → disbursement |
| `ADM_WLTBAL_4P8Q`  | ADMIN | ✓   | ✓ (common header) | KitovuPay collection + disbursement wallet balances |

#### `ADM_SETRTE_5I7K` — provider routing

Chooses which provider handles collections, disbursements and withdrawals (applies
without restart to new requests; in-flight batches/collections keep their pinned
provider). Supported codes: `mtn`, `xentry`, `kitovupay` — KitovuPay supports all
three flows. `collection`, `disbursement` and `withdraw` may be `null` to fall back
to `default`.

```json
// Request body (send all four fields)
{ "default": "xentry", "collection": "kitovupay", "disbursement": "kitovupay", "withdraw": "kitovupay" }

// Response
{ "default": "xentry", "collection": "kitovupay", "disbursement": "kitovupay", "withdraw": "kitovupay" }
```

> If the stored routing still holds the legacy `itec` value (shared database from the
> arvash deployment), `DSB_INIT_3C4D` fails fast with a clear error until you run
> `ADM_SETRTE_5I7K`.

#### `ADM_SETKTV_1A2B` — KitovuPay settings

Configure the gateway URL, API key, API secret and this service's public callback
URL. Only the fields sent are changed. `baseUrl` and `callbackUrl` must be HTTPS.

| Environment | `baseUrl` |
|---|---|
| UAT | `https://gateway.uat.kitovupay.com` (default) |
| Production | `https://gateway.kitovupay.com` (the server's IP must be allowlisted by KitovuPay) |

```json
{
  "baseUrl": "https://gateway.kitovupay.com",
  "apiKey": "<KITOVUPAY_API_KEY>",
  "apiSecret": "<KITOVUPAY_API_SECRET>",
  "callbackUrl": "https://payments.transpip.com/webhooks/providers/kitovupay/disbursement",
  "collectionWalletId": "<COLLECTION wallet app ID>",
  "disbursementWalletId": "<DISBURSEMENT wallet app ID>",
  "merchantId": "<24-char KitovuPay merchant ID>"
}
```

`collectionWalletId` / `disbursementWalletId` are the wallet app IDs from the KitovuPay
merchant profile (service_category `COLLECTION` and `DISBURSEMENT`). They are only
needed for `ADM_WLTXFR_7K2M` and `ADM_WLTBAL_4P8Q` and must be different.
`merchantId` is the 24-character merchant ID from the KitovuPay merchant portal; it is
only needed for `ADM_WLTBAL_4P8Q`.

Set `callbackUrl` to the **disbursement** callback. Collections derive their callback
by replacing the trailing `/disbursement` with `/collection`
(`…/webhooks/providers/kitovupay/collection`). Settings are read from the DB on every
request, so changes apply immediately.

How the integration talks to KitovuPay (`src/payment/kitovupay/`):

| Operation | Endpoint | Notes |
|---|---|---|
| Collection | `POST /merchant-transaction/merchant/collection/mobile_money` | 6-digit `externalId` (`Collection.kitovuExternalId`) |
| Payout | `POST /merchant-transaction/merchant/disbursement/mobile_money` | 7-digit `externalId` (`DisbursementJob.kitovuExternalId`) |
| Status | `GET /merchant-transaction/payment/:externalId` | `x-api-key` only; returns `PENDING` / `APPROVED` / `REJECTED` … |
| Number verification | `POST /merchant-transaction/number_verification` | Registered holder name for MTN/Airtel wallets |

- POST requests are signed: `x-api-timestamp` (ms) and `x-api-signature` =
  HMAC-SHA256(apiSecret, compact JSON `{"method":"POST","path":"…","body":{…}}`).
- Every request sends a browser-style `User-Agent` and `Accept: application/json`
  (KitovuPay's CloudFront rejects non-browser agents; override with
  `KITOVUPAY_USER_AGENT`).
- MTN numbers are sent as `250` + 9 digits, Airtel as the 9-digit national number.
- **Name verification:** before each collection and payout the wallet's registered
  name is looked up (best effort — a lookup outage falls back to the tenant's
  name). Collections send the verified name as `sender_account_name`. Payouts send it
  as `recipient_account_name` and, when the tenant also sent `name`, compare the two
  with `name-match.ts`; a mismatch throws `KitovuPayNameMismatchError` and the job
  fails before submission (not retried). Disable with `KITOVUPAY_NAME_CHECK=off`.
- **Fail-fast:** a non-JSON response below 5xx (wrong `baseUrl`, CDN/IP block) is a
  definitive client error, so the collection/payout fails immediately with
  `KitovuPay returned a non-JSON response (HTTP …)`. Non-JSON 5xx stays retryable.
- Callbacks are unsigned, so they only trigger an authenticated status lookup; they
  never settle a payment directly. KitovuPay statuses map as
  `APPROVED/SUCCESSFUL/SUCCESS/COMPLETED` → `SUCCESS`, `REJECTED/FAILED/CANCELLED` → `FAILED`.
- `mtnRef` keeps KitovuPay's `transactionId` from initiation; it falls back to the
  externalId only when no transactionId was returned.

#### `ADM_WLTXFR_7K2M` — KitovuPay wallet transfer (collection → disbursement)

Moves available balance from the KitovuPay **COLLECTION** wallet to the
**DISBURSEMENT** wallet, e.g. to top up the payout float from collected funds. This is
the only route supported; the wallet IDs always come from `ADM_SETKTV_1A2B` settings
and cannot be passed in the request.

```json
// Request
{
  "amount": 50000,                                              // required, whole RWF > 0
  "narration": "Transfer from collection to disbursement wallet" // optional (this is the default)
}

// Response
{
  "route": "COLLECTION_TO_DISBURSEMENT",
  "fromWalletId": "<collectionWalletId>",
  "toWalletId": "<disbursementWalletId>",
  "amount": 50000,
  "narration": "Transfer from collection to disbursement wallet",
  "transactionId": null,
  "status": "completed",
  "message": "Wallet Funds Transfer Transaction Completed Successfully",
  "balances": {
    "collection":   { "before": 655, "after": 155 },
    "disbursement": { "before": 824, "after": 1324 }
  }
}
```

- KitovuPay's production response has **no transaction ID** (verified 2026-12-10:
  `{ success, message, amount, from_wallet_balance_before/after,
  to_wallet_balance_before/after }`), so `transactionId` is normally `null`. Match
  transfers to the KitovuPay portal by amount and time; the full raw response is
  kept in the `admin_actions` note.
- `balances` are KitovuPay's wallet balances before/after the transfer (`null` if
  KitovuPay omits them) — a quick way to check the remaining collection balance.

- Calls `POST /wallet-funds-transfer-transaction/merchant/wallet-funds-transfer`
  (signed like every other KitovuPay POST).
- Synchronous and **never retried automatically** — KitovuPay takes no idempotency key.
  Only one transfer runs at a time per instance; a concurrent call gets
  `Another wallet transfer is in progress…`.
- A 4xx / `success:false` (e.g. `INSUFFICIENT_WALLET_BALANCE`) returns
  `KitovuPay wallet transfer rejected/failed: …` — nothing moved.
- A 5xx, timeout or network error returns `…outcome is unknown…`: check balances in
  the KitovuPay merchant portal **before** retrying.
- Every attempt is written to `admin_actions` (`KITOVUPAY_WALLET_TRANSFER`,
  `…_FAILED`, `…_UNKNOWN`) with amount, route and transactionId.
- **Balance:** only the collection wallet's *available* balance can be moved. KitovuPay
  deducts its collection fee before crediting the wallet, so collecting 1 000 RWF
  leaves less than 1 000 available — transfer a little less than you collected.
  Too little gives `KitovuPay HTTP 400: Insufficient Funds in From Wallet`.
- **Firewall:** KitovuPay's CloudFront WAF ("Perimeter Security … matched a malicious
  signature", HTTP 403 HTML) initially blocked this endpoint for our merchant key.
  KitovuPay whitelisted it on 2026-12-10. If the 403 page ever returns (new server IP,
  new key), ask KitovuPay to whitelist the endpoint again — changing the request body
  does not help.

#### `ADM_WLTBAL_4P8Q` — KitovuPay wallet balances

Read-only snapshot of both KitovuPay wallets. Use it before a transfer, or before a
large payout run, to check the disbursement wallet can cover it.

```json
// Request (body optional)
{ "toDate": "2026-12-10" }   // YYYY-MM-DD; default = today in Africa/Kigali

// Response
{
  "toDate": "2026-12-10",
  "currency": "RWF",
  "collection": {
    "walletId": "<collectionWalletId>",
    "available": 155, "current": 155, "pending": 0,
    "pendingSettlement": 0, "rejected": 0, "error": null
  },
  "disbursement": {
    "walletId": "<disbursementWalletId>",
    "available": 1324, "current": 1324, "pending": 0,
    "pendingSettlement": 0, "rejected": 0, "error": null
  }
}
```

- `available` is what can be spent (paid out, or transferred with `ADM_WLTXFR_7K2M`).
  `current` also includes amounts not yet cleared; `pending` is reserved/clearing.
- Calls `POST /merchant-transaction-report/ind-merchant-balance-toDatesMerchantAPI` once
  per wallet (`wallet_type` `COLLECTION` / `DISBURSEMENT`, the stored wallet IDs and
  `merchantId`). Wallet IDs cannot be passed in the request.
- The two wallets are queried independently: if one call fails, that wallet comes back
  with its figures `null` and `error` set, and the other wallet is still returned.
- Needs `merchantId`, `collectionWalletId` and `disbursementWalletId` set via
  `ADM_SETKTV_1A2B`; otherwise it returns a 400 naming the missing setting.
- Each check is written to `admin_actions` as `CHECKED_KITOVUPAY_WALLET_BALANCES`.
- If KitovuPay's firewall returns the 403 "Perimeter Security" page for this endpoint,
  ask KitovuPay to whitelist it, as was done for the wallet transfer.

#### `ADM_SETXTR_1P3R` — Xentry (XentriPay) settings

```json
// Request body (all fields optional; omitted fields keep current values)
{
  "baseUrl": "https://merchant.test.xentripay.com",
  "apiKey": "xent_live_xxxxxxxxxxxxxxxxxxxx",
  "webhookSecret": "whsec_xxxxxxxxxxxxxxxxxxxx"
}

// Response — secrets are masked (`***` + last 4 chars)
{ "baseUrl": "https://merchant.test.xentripay.com", "apiKey": "***xxxx", "webhookSecret": "***xxxx" }
```

> **Secrets are never returned in full.** All provider GET/SET commands
> (`ADM_GETXTR/SETXTR`, `ADM_GETMTN/SETMTN`, `ADM_GETKTV/SETKTV`) return API keys,
> secrets, MTN `apiUser`/`subscriptionKey` and webhook secrets as `***` + last 4
> characters. Sending a masked value (anything starting with `***`) back in a SET
> request is ignored and keeps the stored secret, so a dashboard can round-trip the
> form safely.

#### `ADM_SETMTN_9X1Z` — MTN MoMo direct settings

```json
// Request body (all fields optional; environment must be sandbox|production)
{
  "baseUrl": "https://sandbox.momodeveloper.mtn.com",
  "subscriptionKey": "uuid",
  "apiUser": "uuid",
  "apiKey": "uuid",
  "environment": "sandbox",
  "callbackUrl": "https://api.example.com/webhooks/providers/mtn"
}
```

#### `ADM_REGTNT_5I6J`

```json
// Request body
{
  "name": "Acme Payments Ltd",
  "email": "tech@acme.com",
  "webhookUrl": "https://acme.com/payment-callback"
}

// Response
{
  "id": "uuid",
  "name": "Acme Payments Ltd",
  "status": "PENDING"
}
```

#### `ADM_GENKEY_9Q0R`

```json
// Request body
{ "tenantId": "uuid" }

// Response — raw key shown ONCE, never again
{
  "apiKeyId": "uuid",
  "rawKey": "momo_live_xxxxxxxxxxxxxxxxxxxx",
  "warning": "Store this key securely. It will not be shown again."
}
```

---

### Tenant commands

| Code               | Roles  | JWT | API Key                           | Description               |
| ------------------ | ------ | --- | --------------------------------- | ------------------------- |
| `TNT_LSTBTCH_1A1B` | TENANT | ✗   | ✓ (common header + body `apiKey`) | List tenant's own batches |
| `TNT_BTCHSTS_2C2D` | TENANT | ✗   | ✓ (common header + body `apiKey`) | Get batch + job statuses  |
| `WLT_VERIFY_3K4M`  | TENANT | ✗   | ✓ (common header + body `apiKey`) | Wallet registered-name lookup (KitovuPay) |
| `COL_INIT_8A9B`    | TENANT | ✗   | ✓ (common header + body `apiKey`) | Initiate a collection     |
| `COL_STATUS_9C0D`  | TENANT | ✗   | ✓ (common header + body `apiKey`) | Collection status         |

All tenant responses return `provider` in lowercase. Request/response details for
tenants live in the tenant guides listed at the top of this document.

#### `TNT_BTCHSTS_2C2D`

```json
// Request body
{ "apiKey": "momo_live_xxx", "batchId": "uuid" }

// Response
{
  "batchId": "uuid",
  "status": "PARTIALLY_FAILED",
  "provider": "kitovupay",
  "totalAmount": 200,
  "userPseudoId": "user_abc123",
  "jobs": [
    { "jobId": "uuid", "phone": "07XXXXXXXX", "amount": 100, "type": "PAYOUT", "status": "SUCCESS",
      "mtnRef": "2335107", "recipientName": "Alice Uwase", "validatedRecipientName": "Alice Marie UWASE",
      "sentName": "Alice Uwase", "registeredName": "Alice Marie UWASE", "nameMatch": true, "failReason": null },
    { "jobId": "uuid", "phone": "07XXXXXXXX", "amount": 100, "type": "PAYOUT", "status": "FAILED",
      "mtnRef": null, "recipientName": "Alice Uwase", "validatedRecipientName": "Jean UWIMANA",
      "sentName": "Alice Uwase", "registeredName": "Jean UWIMANA", "nameMatch": false,
      "failReason": "Recipient name mismatch: \"Alice Uwase\" does not match the wallet's registered holder \"Jean UWIMANA\". Payout not sent; …" }
  ],
  "createdAt": "…",
  "updatedAt": "…"
}
```

---

### Disbursement commands

| Code              | Roles  | JWT | API Key                           | Description                   |
| ----------------- | ------ | --- | --------------------------------- | ----------------------------- |
| `DSB_INIT_3C4D`   | TENANT | ✗   | ✓ (common header + body `apiKey`) | Initiate a disbursement batch |
| `DSB_STATUS_4E5F` | TENANT | ✗   | ✓ (common header + body `apiKey`) | Get batch status by ID        |
| `WDR_INIT_5E6F`   | TENANT | ✗   | ✓ (common header + body `apiKey`) | Initiate a single withdrawal  |
| `WDR_STATUS_7G8H` | TENANT | ✗   | ✓ (common header + body `apiKey`) | Withdrawal status (by `batchId`) |
| `DSB_QUOTE_6H7J`  | TENANT | ✗   | ✓ (common header + body `apiKey`) | Preview fees / funding amount (creates nothing) |
| `LDG_BAL_1K2L`    | TENANT | ✗   | ✓ (common header + body `apiKey`) | Tenant ledger balances (collection, disbursement) |
| `LDG_HIST_3M4N`   | TENANT | ✗   | ✓ (common header + body `apiKey`) | Tenant ledger entries (optional `wallet`, `limit`, `before`) |

#### `DSB_INIT_3C4D` — Main payment command

```json
// Request body
{
  "apiKey": "momo_live_xxxxxxxxxxxxxxxxxxxx",
  "idempotencyKey": "idem_20261210_0001",
  "userPseudoId": "user_abc123",
  "totalAmount": 3000,
  "recipients": [
    { "phone": "0781111111", "amount": 2000, "name": "Alice Uwase", "telecomProviderId": "63510" },
    { "phone": "0731234567", "amount": 1000 }
  ]
}

// Validation rules:
// - idempotencyKey is required and unique per tenant (replay returns the existing batch)
// - sum(recipients[].amount) must equal totalAmount; recipients[] min 1 item
// - senderPhone is ignored; totalCharges != 0 or chargeReceiver → 400
//   "totalCharges/chargeReceiver are no longer supported: add the fee receiver as an entry in recipients"
// - recipients[].name: required for XentriPay; optional for KitovuPay (verified + compared when sent)
// - recipients[].telecomProviderId is optional; derived from the prefix
//   (078/079 -> 63510 MTN, 072/073 -> 63514 Airtel)
// - fails fast if the routed provider (ADM_SETRTE_5I7K) has no credentials configured
//
// KitovuPay only (see "Tenant ledger & funded payouts" below):
// - autoCollect (bool, default false)
//     false: paid from the tenant's DISBURSEMENT ledger balance; a shortfall is moved
//            automatically from the tenant's COLLECTION balance (real wallet transfer).
//            Not enough in both → 400 "Insufficient balance: …", nothing is created.
//     true:  fundingPhone (required) is asked to pay; payouts start once it is paid.
//            Batch status AWAITING_FUNDING → PROCESSING (or FUNDING_FAILED).
// - payoutFeeBearer: RECIPIENT (default; 400 deducted from each amount, amount must be > 400)
//                    | SENDER (tenant pays amount + 400) | PLATFORM (platform pays the 400)
// - collectionFeeBearer (autoCollect only): PAYER (default; payer pays amount + 3%, grossed up)
//                    | PLATFORM (payer pays the amount; platform tops up the 3%)
// - fundingName (optional): payer name for the funding collection

// Response
{
  "batchId": "uuid",
  "status": "PROCESSING",
  "provider": "kitovupay",
  "jobCount": 2,
  "message": "Batch accepted. 2 payouts queued."
}
```

#### `DSB_QUOTE_6H7J` — Price a batch first

Same body as `DSB_INIT_3C4D` (no `idempotencyKey`/`userPseudoId` needed). Returns the
fee breakdown, what each recipient receives and, for `autoCollect: true`, what the
funding phone pays. For `autoCollect: false` it also returns the tenant's balances and
how much would be moved from collection to disbursement. KitovuPay fees only.

#### `WDR_INIT_5E6F` — Single withdrawal

Body: `apiKey`, `idempotencyKey` (8–200 chars `[A-Za-z0-9_-]`), `userPseudoId`,
`phone` (072/073/078/079), `amount` (≤ `WITHDRAW_MAX_AMOUNT_RWF`), optional `name`
(required for XentriPay) and `telecomProviderId`. Creates a batch with
`isWithdraw: true`, one `PAYOUT` job, and `senderPhone`/`chargeReceiver` `null`.
Replaying the key with different details → 409.

#### `COL_INIT_8A9B` — Collection

Body: `apiKey`, `idempotencyKey`, `userPseudoId`, `phone`, `amount` (≥ 100),
optional `customerName`, `customerEmail`. Returns `collectionId` with status
`QUEUED`; `CollectionProcessor` initiates it with the pinned provider and polls status
(30 s → 30 min backoff, 24 h deadline). KitovuPay sends the verified wallet name as
the payer name, falling back to `customerName`, then `userPseudoId`.

#### `WLT_VERIFY_3K4M` — Wallet verification

Body: `apiKey`, `phone`, optional `telecomProviderId`. Returns
`{ phone, network, accountName, verified: true }`. Requires KitovuPay to be
configured (independent of routing). 400 for unsupported numbers / unknown wallets,
502 when KitovuPay is unavailable.

---

### Tenant ledger & funded payouts (KitovuPay)

KitovuPay has one collection wallet and one disbursement wallet for the whole
platform. The ledger (`ledger_accounts`, `ledger_entries`) splits them into accounts
per owner (`ownerKey` = tenant ID or `PLATFORM`) and per wallet (`COLLECTION`,
`DISBURSEMENT`). Entries are append-only and idempotent on
`(account, reason, reference)`.

**Invariant:** for each wallet, the sum of all accounts equals the KitovuPay
balance (disbursement: plus payouts still in flight). `ADM_LDGREC_7S8T` shows the
difference.

| Event | Ledger effect |
|---|---|
| KitovuPay collection SUCCESS (any `COL_INIT_8A9B` or funding collection) | tenant COLLECTION + (gross − ceil(gross × 3%)) |
| autoCollect with `collectionFeeBearer: PLATFORM` | PLATFORM COLLECTION − fee, tenant COLLECTION + fee |
| Wallet transfer collection → disbursement | owner COLLECTION − amount (before the call); owner DISBURSEMENT + amount on success; reversed on a 4xx; UNKNOWN on timeout/5xx |
| Payout queued | tenant DISBURSEMENT − `totalCharged` (`PAYOUT_HOLD`); PLATFORM DISBURSEMENT − 400 when `payoutFeeBearer: PLATFORM` |
| Payout FAILED | hold refunded (`PAYOUT_REFUND`) |
| `ADM_WLTXFR_7K2M` | a PLATFORM transfer (needs PLATFORM COLLECTION balance) |

Per payout (fee 400): `amount` = what is sent to KitovuPay = what the recipient
receives; `requestedAmount` = what the tenant asked; `providerFee` = 400;
`totalCharged` = tenant DISBURSEMENT debit. KitovuPay debits amount + 400 from the
wallet, so RECIPIENT sends `requested − 400` and charges `requested`.

Collection gross-up (PAYER): smallest `gross` with `gross − ceil(gross × bps / 10000) ≥ need`.
Example: 500 000 needed → payer pays 515 464 (fee 15 464), not 515 000 (which would
leave 499 550).

**autoCollect flow:** DSB_INIT creates a `Collection` (idempotencyKey
`batch-funding:<key>`) linked by `disbursement_batches.fundingCollectionId`, the batch
(`AWAITING_FUNDING`) and its jobs (`QUEUED`, not enqueued). When the collection
settles, `WebhookService.dispatchCollectionWebhook` → `FundingService.onCollectionSettled`:
SUCCESS → credit + queue `fund-batch`; FAILED → batch `FUNDING_FAILED`, jobs FAILED,
`batch.completed` webhook. The `fund-batch` job transfers `totalCharged` (reference
`batch:<id>`), holds every job and queues the payouts. An unknown transfer outcome →
`FUNDING_ON_HOLD` until `ADM_LDGXFR_9V1W` resolves it. Funding collections do not send
a `collection.completed` webhook; the tenant follows the batch.

Admin commands:

| Code | Purpose |
|---|---|
| `ADM_LDGBAL_5R6S` | `{ ownerKey }` (tenant ID or `PLATFORM`) → balances + recent entries |
| `ADM_LDGREC_7S8T` | Ledger vs KitovuPay balances, in-flight payouts, open transfers |
| `ADM_LDGADJ_8T9U` | `{ ownerKey, wallet, amount (±), reason: OPENING_BALANCE\|ADJUSTMENT, reference, note }` — idempotent on `reference` |
| `ADM_LDGXFR_9V1W` | `{ transferId, outcome: COMPLETED\|FAILED, note }` — resolve an UNKNOWN transfer (resumes or fails an on-hold batch) |
| `ADM_SETFEE_2W3X` | `{ payoutFee?, collectionFeeBps? }` — empty body reads the current fees |

**Go-live:** the ledger starts empty. Before tenants pay out on KitovuPay, post the
current wallet balances with `ADM_LDGADJ_8T9U` (`OPENING_BALANCE`) to `PLATFORM` and/or
to the tenants who own them, then check `ADM_LDGREC_7S8T` shows a difference of 0.

---

## 10. Disbursement Flow

> Status: live. Batch intake, queue processing, provider transfers, callback updates, and webhook delivery are implemented.

> Provider behavior: each batch is pinned to the routed provider (`ADM_SETRTE_5I7K`).
> A provider rejection fails the job immediately (no optimistic success). When the
> provider accepts a payout as pending, the job stays `PROCESSING` until a provider
> callback (XentriPay: HMAC-verified and applied; KitovuPay: unsigned, triggers an
> authenticated status lookup) or the status-poll fallback (30s → 30min backoff)
> confirms the final status. Jobs still unconfirmed after 24 hours are marked `FAILED`.

### Step-by-step

```
1. DSB_INIT_3C4D received
   └── MasterGuard validates API key → resolves tenantId
   └── DisbursementService.initiateBatch(payload, context)

2. DisbursementService.initiateBatch()
   └── Validate idempotencyKey and return existing batch on duplicate key
   └── Reject totalCharges/chargeReceiver; ignore senderPhone
   └── Validate: sum(amounts) === totalAmount; names required only for XentriPay
   └── Create DisbursementBatch (status: PROCESSING, provider pinned, senderPhone/chargeReceiver null)
   └── Create one DisbursementJob per recipient (type: PAYOUT)
   └── Enqueue jobs into BullMQ queue "disbursement"
   └── Return { batchId, status: PROCESSING, provider, jobCount }

3. DisbursementProcessor (worker) picks job from queue
   └── Claim job → PROCESSING (KitovuPay: allocate 7-digit kitovuExternalId)
   └── PaymentProviderService.transferWithProvider() — pinned provider
       ├── KitovuPay: verify wallet name; mismatch → job FAILED, nothing sent
       ├── Provider rejected the transfer → job FAILED (XentriPay name mismatch → resubmit, max 2)
       ├── Provider accepted as pending   → keep PROCESSING + schedule status poll
       └── Provider returned terminal     → job SUCCESS immediately
   └── Store mtnRef and validatedRecipientName (KitovuPay verified name)

4. Final status arrives via either:
   ├── XentriPay webhook POST /webhooks/providers/xentripay (HMAC over raw body, idempotent)
   ├── KitovuPay callback POST /webhooks/providers/kitovupay/disbursement (→ status lookup)
   └── Status-poll fallback (30s → 30min backoff, 24h deadline → FAILED)
   └── Updates job terminal status
   └── Checks: are all jobs in terminal state?
       ├── Yes → update batch status (COMPLETED or PARTIALLY_FAILED)
       │         → trigger WebhookService.dispatchBatchWebhook(batchId)
       └── No  → wait for remaining callbacks/polls
```

### Batch status transitions

```
PENDING → PROCESSING → COMPLETED
                     → PARTIALLY_FAILED

autoCollect (KitovuPay):
AWAITING_FUNDING → PROCESSING → COMPLETED / PARTIALLY_FAILED
                 → FUNDING_FAILED   (collection failed / transfer refused)
                 → FUNDING_ON_HOLD  (transfer outcome unknown; ADM_LDGXFR_9V1W)
```

### Job status transitions

```
QUEUED → PROCESSING → SUCCESS
                    → FAILED
```

### Amount validation rule

```typescript
// In DisbursementService — enforced before any DB write
const recipientTotal = payload.recipients.reduce((s, r) => s + r.amount, 0);
if (recipientTotal !== payload.totalAmount) {
  throw new BadRequestException(
    `totalAmount (${payload.totalAmount}) must equal sum of recipient amounts (${recipientTotal})`,
  );
}
```

---

## 11. Queue & Worker System

> Status: live. Queue registration and processor execution are implemented.

### Queue setup

```typescript
// queue.constants.ts
export const DISBURSEMENT_QUEUE = "disbursement";
export const JOB_PROCESS_TRANSFER = "process-transfer";
```

### Job payload

```typescript
interface DisbursementJobPayload {
  jobId: string; // DisbursementJob.id
  batchId: string;
  tenantId: string;
  phone: string;
  amount: number;
  jobType: "PAYOUT" | "CHARGE"; // CHARGE only for legacy batches
  recipientName?: string;
  telecomProviderId?: string;
  nameRetryCount?: number;
  isWithdraw?: boolean;
}
```

### Worker configuration

```typescript
@Processor(DISBURSEMENT_QUEUE, {
  concurrency: 5,       // process 5 jobs in parallel
})
export class DisbursementProcessor {
  @Process(JOB_PROCESS_TRANSFER)
  async handleTransfer(job: Job<DisbursementJobPayload>) { ... }
}
```

### BullMQ retry policy

```typescript
// Applied when enqueuing
const jobOptions = {
  attempts: 3,
  backoff: {
    type: "exponential",
    delay: 2000, // 2s, 4s, 8s
  },
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 50 },
};
```

### Queue monitoring

Use **Bull Board** for a web UI to inspect queues in development:

```typescript
// Add to app.module.ts in development
import { BullBoardModule } from "@bull-board/nestjs";
import { BullMQAdapter } from "@bull-board/api/bullMQAdapter";
```

---

## 12. Webhook & Callback System

> Status: live. Provider callback endpoints and tenant webhook dispatch are implemented.

### Provider callback endpoints (inbound, public, not behind `x-command`)

| Endpoint | Provider | Handling |
|---|---|---|
| `POST /webhooks/providers/xentripay` | XentriPay | HMAC-verified over the raw body; applied idempotently |
| `POST /webhooks/providers/kitovupay/disbursement` | KitovuPay payouts | Unsigned; finds the job by 7-digit `externalId` and enqueues a status lookup |
| `POST /webhooks/providers/kitovupay/collection` | KitovuPay collections | Unsigned; finds the collection by 6-digit `externalId` (also accepts `external_transaction_id` / `reference_id`) and enqueues a status lookup |
| `POST /mtn-callback` | MTN direct | See below |

### When tenants are notified

Tenant webhooks are still sent, **once**, only when the result is final:

| Event | Sent when | Built by |
|---|---|---|
| `batch.completed` | Every job of a disbursement batch is `SUCCESS`/`FAILED` | `dispatchBatchWebhook` (also sets batch `COMPLETED`/`PARTIALLY_FAILED`) |
| `withdrawal.completed` | The withdrawal's job is terminal | `dispatchBatchWebhook` (`isWithdraw: true`) |
| `collection.completed` | The collection is `SUCCESS`/`FAILED` | `dispatchCollectionWebhook` |

No webhook is sent for intermediate states (`QUEUED`, `PROCESSING`), and nothing is
sent when the tenant has no `webhookUrl`. `WebhookLog` is unique per batch/collection,
so a result is delivered at most once (a delivery that exhausted its retries is not
re-sent automatically). Payloads are **unsigned** and sent with only
`Content-Type: application/json`; the `fetch` has no timeout yet.

### MTN callback endpoint

MTN posts transaction results to the callback URL configured via `ADM_SETMTN_9X1Z` (`callbackUrl`). This is a separate, public endpoint (not behind `x-command`) that receives raw MTN callbacks.

```
POST /mtn-callback
Body (from MTN):
{
  "externalId": "disbursement-job-uuid",
  "status": "SUCCESSFUL" | "FAILED",
  "reason": "...",
  "financialTransactionId": "mtn-ref-xxx"
}
```

### Webhook payload sent to tenant

After all jobs resolve, the system POSTs to the tenant's `webhookUrl`:

```json
{
  "event": "batch.completed",
  "batchId": "uuid",
  "tenantId": "uuid",
  "userPseudoId": "user_abc123",
  "isWithdraw": false,
  "status": "COMPLETED",
  "totalAmount": 3000,
  "jobs": [
    {
      "jobId": "uuid",
      "phone": "0781111111",
      "amount": 2000,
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
    }
  ],
  "timestamp": "2026-12-10T00:00:00.000Z"
}
```

Collection payload (`collection.completed`): `collectionId`, `tenantId`,
`userPseudoId`, `phone`, `amount`, `status`, `provider`, `providerRef`,
`failReason`, `timestamp`.

### Retry logic

```
Attempt 1 → immediately
Attempt 2 → queued retry with exponential backoff (base 30s)
Attempt 3 → queued retry with exponential backoff
Attempt 4 → queued retry with exponential backoff
Attempt 5 → queued retry with exponential backoff

After 5 failed attempts → WebhookLog.status = FAILED
```

The tenant app must respond with HTTP `200` to acknowledge receipt. Any other status code triggers a retry.

---

## 13. MTN MoMo Integration

> Status: partial. Current transfer call is a service stub; full MTN API/token integration is next.

### API flow

```
1. Get access token
   POST https://sandbox.momodeveloper.mtn.com/disbursement/token/
   Headers: Authorization: Basic base64(apiUser:apiKey)
            Ocp-Apim-Subscription-Key: subscriptionKey
   → { access_token, token_type, expires_in }

2. Initiate transfer
   POST https://sandbox.momodeveloper.mtn.com/disbursement/v1_0/transfer
   Headers: Authorization: Bearer <access_token>
            X-Reference-Id: <uuid>   ← this is your externalId = jobId
            X-Target-Environment: sandbox | production
            Ocp-Apim-Subscription-Key: subscriptionKey
   Body: {
     "amount": "2000",
     "currency": "RWF",
     "externalId": "<jobId>",
     "payee": { "partyIdType": "MSISDN", "partyId": "07XXXXXXXX" },
     "payerMessage": "Salary disbursement",
     "payeeNote": "Payment from Acme"
   }
   → 202 Accepted (async)

3. MTN sends callback to the configured callbackUrl (ADM_SETMTN_9X1Z) when done
   (or poll GET /disbursement/v1_0/transfer/{referenceId} for status)
```

### Token caching

The MTN access token expires in ~1 hour. Cache it in Redis:

```typescript
// The MTN provider caches token in Redis with TTL = expires_in - 60s buffer
const cachedToken = await this.redis.get("mtn:access_token");
if (cachedToken) return cachedToken;

const token = await this.fetchNewToken();
await this.redis.set(
  "mtn:access_token",
  token.access_token,
  "EX",
  token.expires_in - 60,
);
return token.access_token;
```

### Environments

| Environment | Base URL                                |
| ----------- | --------------------------------------- |
| Sandbox     | `https://sandbox.momodeveloper.mtn.com` |
| Production  | `https://proxy.momoapi.mtn.com`         |

Set `MTN_ENVIRONMENT=sandbox` for development and testing.

---

## 14. Admin Module

### What admin can do

| Action             | Command            | Effect                                       |
| ------------------ | ------------------ | -------------------------------------------- |
| Register tenant    | `ADM_REGTNT_5I6J`  | Creates TenantApp (PENDING)                  |
| List tenants       | `ADM_LSTTNT_3U4V`  | Returns paginated tenant details             |
| Dashboard stats    | `ADM_DASHST_8D9E`  | Returns KPI counters for a date range        |
| Reports            | `ADM_REPORT_0F1G`  | Returns trends and top tenants by date range |
| Get tenant + keys  | `ADM_GETTNT_2A3B`  | Returns tenant details with API key metadata |
| Update tenant      | `ADM_UPDTNT_4C5D`  | Updates name/email/webhook/status            |
| Approve tenant     | `ADM_APPROV_6K7L`  | Status → ACTIVE, logs action                 |
| Suspend tenant     | `ADM_SUSPTNT_7M8N` | Status → SUSPENDED, logs action              |
| Revoke tenant      | `ADM_REVTNT_8O9P`  | Status → REVOKED, all keys revoked           |
| Generate API key   | `ADM_GENKEY_9Q0R`  | Creates ApiKey, returns raw key once         |
| Revoke API key     | `ADM_REVKEY_1S2T`  | Status → REVOKED                             |
| Regenerate API key | `ADM_REGKEY_6E7F`  | Revokes active keys and creates a new key    |

Planned admin commands:

| Action         | Command             | Effect                            |
| -------------- | ------------------- | --------------------------------- |
| View batches   | `ADM_LSTBTCH_5W6X`  | All batches across all tenants    |
| View audit log | `ADM_AUDITLOG_7Y8Z` | All admin actions with timestamps |

### Audit log

Every admin action writes to `AdminAction`:

```typescript
await this.prisma.adminAction.create({
  data: {
    adminId: context.adminId,
    action: "APPROVED_TENANT",
    targetType: "TenantApp",
    targetId: tenantId,
    note: "Verified business documents",
  },
});
```

---

## 15. Error Handling

### HTTP status codes

| Status | Meaning                                                  |
| ------ | -------------------------------------------------------- |
| 200    | Command executed successfully                            |
| 400    | Bad request — invalid payload or business rule violation |
| 401    | Unauthorized — missing/invalid JWT or API key            |
| 403    | Forbidden — valid credentials but insufficient role      |
| 404    | Unknown command code                                     |
| 429    | Rate limit exceeded                                      |
| 500    | Internal server error                                    |

### Error response shape

```json
{
  "success": false,
  "statusCode": 400,
  "message": {
    "statusCode": 400,
    "message": ["totalAmount must equal sum of recipient amounts"],
    "error": "Bad Request"
  },
  "timestamp": "2025-01-01T00:00:00.000Z"
}
```

### Common errors

| Error                          | Cause                       | Fix                                        |
| ------------------------------ | --------------------------- | ------------------------------------------ |
| `Unknown command: X`           | Invalid `x-command` header  | Check command code spelling                |
| `Missing Bearer token`         | JWT required, not provided  | Add `Authorization: Bearer <token>` header |
| `Invalid or expired token`     | JWT expired or wrong secret | Re-authenticate                            |
| `Invalid or revoked  API key`  | Bad API key in body         | Check `apiKey` field                       |
| `Tenant account is not active` | Tenant suspended/pending    | Contact admin                              |
| `Insufficient permissions`     | Wrong role for command      | Check command roles                        |
| `totalAmount must equal sum`   | Payload math error          | Sum recipients matches totalAmount         |
| `totalCharges/chargeReceiver are no longer supported…` | Tenant still sends charge fields | Move the fee into `recipients` |
| `KitovuPay is selected but not configured…` | Routed to KitovuPay without credentials | Run `ADM_SETKTV_1A2B` |
| `KitovuPay returned a non-JSON response (HTTP 403…)` (job `failReason`) | Wrong `baseUrl` or server IP not allowlisted | Fix `ADM_SETKTV_1A2B` / ask KitovuPay to allowlist |
| `KitovuPay collectionWalletId and disbursementWalletId are not configured…` | `ADM_WLTXFR_7K2M` / `ADM_WLTBAL_4P8Q` before wallet IDs set | Set them via `ADM_SETKTV_1A2B` |
| `KitovuPay merchantId is not configured…` | `ADM_WLTBAL_4P8Q` before `merchantId` set | Set it via `ADM_SETKTV_1A2B` |
| `KitovuPay wallet transfer outcome is unknown…` | 5xx/timeout on wallet transfer | Check portal balances before retrying |
| `KitovuPay wallet transfer rejected: KitovuPay HTTP 400: Insufficient Funds in From Wallet` | Collection wallet's available balance < amount | Collect first / transfer a smaller amount |
| `…HTTP 403, text/html … Error from cloudfront … Request Blocked … Perimeter Security` | KitovuPay WAF blocking the endpoint for this key/IP | Ask KitovuPay to whitelist it (body changes don't help) |
| `Recipient name mismatch: …` (job `failReason`) | Tenant name ≠ wallet holder (KitovuPay) | Tenant confirms number/name and resubmits |

---

## 16. Docker & Deployment

### Multi-stage Dockerfile summary

```
Stage 1 (builder):
  node:20-alpine
  → npm ci
  → prisma generate
  → npm run build
  → npm ci --only=production

Stage 2 (production):
  node:20-alpine
  → copy: node_modules, dist, prisma, package.json
  → user: nestjs (uid 1001, non-root)
  → EXPOSE 3000
  → HEALTHCHECK GET /health
  → ENTRYPOINT: docker-entrypoint.sh
```

### docker-entrypoint.sh

```bash
#!/bin/sh
npx prisma migrate deploy          # run pending migrations
[ "$RUN_SEED" = "true" ] && node dist/prisma/seed.js
exec node dist/main.js
```

### Local stack with docker-compose

```bash
# Start everything
docker-compose up -d

# View logs
docker-compose logs -f api

# Run migrations manually
docker-compose exec api npx prisma migrate deploy

# Rebuild after code change
docker-compose up -d --build api
```

Services started by `docker-compose up`:

| Service    | Port | Notes                 |
| ---------- | ---- | --------------------- |
| `api`      | 3000 | NestJS app            |
| `postgres` | 5432 | PostgreSQL 16         |
| `redis`    | 6379 | Redis 7 with password |

---

## 17. Kubernetes

### Apply all manifests

```bash
# Create namespace first
kubectl apply -f k8s/namespace.yaml

# Apply secrets (fill in base64 values first)
kubectl apply -f k8s/secrets.yaml
kubectl apply -f k8s/configmap.yaml

# Deploy
kubectl apply -f k8s/deployment.yaml
kubectl apply -f k8s/service.yaml
kubectl apply -f k8s/ingress.yaml
kubectl apply -f k8s/hpa.yaml

# Check status
kubectl get pods -n momo
kubectl get svc -n momo
kubectl logs -f deployment/momo-api -n momo
```

### Manifest summary

| File              | Purpose                                               |
| ----------------- | ----------------------------------------------------- |
| `namespace.yaml`  | Isolates all resources under `momo` namespace         |
| `deployment.yaml` | 2 replicas, rolling update, non-root, resource limits |
| `service.yaml`    | ClusterIP, routes port 80 → 3000                      |
| `ingress.yaml`    | TLS via cert-manager, nginx rate limiting (30 rps)    |
| `configmap.yaml`  | Non-secret env vars                                   |
| `secrets.yaml`    | Sensitive env vars (base64 encoded)                   |
| `hpa.yaml`        | Auto-scale 2 → 10 pods on CPU 70% / memory 80%        |

### Secrets best practice

Never commit real values to `secrets.yaml`. Use one of:

- **Kubernetes Sealed Secrets** — encrypt secrets before committing
- **HashiCorp Vault** — external secret injection
- **AWS Secrets Manager** + External Secrets Operator
- **Doppler** / **Infisical** for secret sync

---

## 18. Security Checklist

### Application level

- [x] Helmet security headers on all responses
- [x] CORS restricted to `POST` only and whitelisted origins
- [x] Rate limiting: 60 requests/min per IP (configurable)
- [x] JWT with short expiry (8h) and pre-auth token (5min) for 2FA step
- [x] TOTP 2FA for admin login (otplib)
- [x] API keys hashed (SHA-256) before storage — raw key shown once only
- [x] Passwords hashed with bcrypt (cost factor 12)
- [x] DTO whitelist — unknown fields stripped by ValidationPipe
- [x] No stack traces exposed in production responses
- [x] Admin action audit log for all sensitive operations

### Infrastructure level

- [x] Docker: non-root user (uid 1001), read-only filesystem
- [x] Docker: dropped all Linux capabilities
- [x] K8s: `runAsNonRoot: true`, `allowPrivilegeEscalation: false`
- [x] K8s: resource limits (CPU + memory) on all containers
- [x] K8s: TLS enforced at ingress (cert-manager + Let's Encrypt)
- [x] K8s: rate limiting at nginx ingress level (30 rps)
- [x] Redis: password-protected
- [x] Secrets: never committed — use sealed secrets or external manager

### Things to add before production

- [ ] Request signing for MTN callbacks (validate `X-Callback-Signature` header)
- [ ] IP allowlist for MTN callback endpoint
- [ ] Refresh token rotation for admin sessions
- [x] Idempotency key on `DSB_INIT_3C4D` to prevent duplicate batches
- [ ] PII field encryption for phone numbers at rest (Prisma middleware)
- [ ] Centralized logging (Datadog / ELK / Loki)
- [ ] Alerting on FAILED batches and webhook retries exhausted

---

## 19. Development Workflow

### Scripts

```bash
npm run start:dev        # watch mode
npm run build            # compile TypeScript → dist/
npm run start:prod       # run compiled dist/main.js

npx prisma migrate dev   # create + apply migration
npx prisma migrate deploy # apply migrations in production
npx prisma studio        # visual DB browser at localhost:5555
npx prisma generate      # regenerate Prisma client after schema change
npx ts-node prisma/seed.ts  # seed admin account
```

### Adding a new command

1. Add handler method to the relevant service
2. Register it in `*.commands.ts` → `onModuleInit()`
3. Add command to API reference table in this doc
4. Add request/response example to Postman collection
5. Swagger auto-updates from registry on next start

### Adding a new module

1. `nest g module src/mymodule`
2. Create `mymodule.service.ts` and `mymodule.commands.ts`
3. Implement `OnModuleInit` in commands class
4. Import `MasterModule` and `PrismaModule` in `mymodule.module.ts`
5. Add module to `app.module.ts` imports (before `MasterModule`)

---

## 20. Postman & Testing

### Postman collection structure

```
MTN MoMo Disbursement Platform
  ├── Auth
  │   ├── ADM_LOGIN_1A2B
  │   ├── ADM_VERIFY2FA_2C3D
  │   ├── ADM_SETUP2FA_3E4F
  │   └── ADM_CONFIRM2FA_4G5H
  ├── Admin
  │   ├── ADM_REGTNT_5I6J
  │   ├── ADM_LSTTNT_3U4V
  │   ├── ADM_DASHST_8D9E
  │   ├── ADM_REPORT_0F1G
  │   ├── ADM_GETTNT_2A3B
  │   ├── ADM_UPDTNT_4C5D
  │   ├── ADM_APPROV_6K7L
  │   ├── ADM_SUSPTNT_7M8N
  │   ├── ADM_REVTNT_8O9P
  │   ├── ADM_GENKEY_9Q0R
  │   ├── ADM_REVKEY_1S2T
  │   └── ADM_REGKEY_6E7F
  ├── Providers - Routing
  │   ├── ADM_GETRTE_3E5G
  │   └── ADM_SETRTE_5I7K
  ├── Providers - Credentials
  │   ├── ADM_GETKTV_3C4D
  │   ├── ADM_SETKTV_1A2B
  │   ├── ADM_WLTXFR_7K2M
  │   ├── ADM_WLTBAL_4P8Q
  │   ├── ADM_GETXTR_7M9O
  │   ├── ADM_SETXTR_1P3R
  │   ├── ADM_GETMTN_5T7V
  │   └── ADM_SETMTN_9X1Z
  ├── Collection
  │   ├── WLT_VERIFY_3K4M
  │   ├── COL_INIT_8A9B
  │   └── COL_STATUS_9C0D
  ├── Disbursement
  │   ├── DSB_INIT_3C4D
  │   ├── DSB_STATUS_4E5F
  │   ├── WDR_INIT_5E6F
  │   └── WDR_STATUS_7G8H
  └── Tenant
      ├── TNT_LSTBTCH_1A1B
      └── TNT_BTCHSTS_2C2D
```

Regenerate after adding commands:

```bash
npm run docs:generate-postman -- --base-url=http://localhost:3000 \
  --output=postman/Payment-Service-Postman_collection.json
```

### Automated smoke test (providers + XentriPay webhook)

```bash
# app must be running (see section 2)
BASE_URL=http://127.0.0.1:3100 bash scripts/smoke-provider-test.sh
```

Covers: routing/credential commands, provider pinning on `DSB_INIT_3C4D`,
pending → poll, signed webhook accept / duplicate / tampered / raw-byte
mismatch, batch completion, and the explicit-FAILED (no optimistic success)
path when Xentry rejects a transfer.

### Postman environment variables

```
baseUrl         = http://localhost:3000
serviceApiKey   = COMMON_X_API_KEY value
adminAccessToken = (set after login/2FA)
preAuthToken    = (set after step 1 of 2FA login)
tenantApiKey    = (set after admin generates key)
tenantId        = (set after tenant registration)
apiKeyId        = (set after key generation)
batchId         = (set after DSB_INIT)
```

### Postman auto-capture token (test script)

Add to `ADM_LOGIN_1A2B` Tests tab:

```javascript
const res = pm.response.json();
if (res.data.accessToken) {
  pm.environment.set("adminAccessToken", res.data.accessToken);
}
if (res.data.preAuthToken) {
  pm.environment.set("preAuthToken", res.data.preAuthToken);
}
```

### Testing the full flow end-to-end

```
1. ADM_LOGIN_1A2B         → get token
2. ADM_VERIFY2FA_2C3D     → get full access token (if 2FA on)
3. ADM_REGTNT_5I6J        → create tenant
4. ADM_GETTNT_2A3B        → verify tenant metadata
5. ADM_UPDTNT_4C5D        → update tenant profile (optional)
6. ADM_APPROV_6K7L        → approve tenant
7. ADM_GENKEY_9Q0R        → generate raw tenant API key
8. ADM_REGKEY_6E7F        → rotate tenant API key (optional)
9. ADM_SETKTV_1A2B        → configure KitovuPay (baseUrl, keys, disbursement callbackUrl)
10. ADM_SETRTE_5I7K       → route collection/disbursement/withdraw
11. WLT_VERIFY_3K4M       → look up a wallet's registered name
12. COL_INIT_8A9B → COL_STATUS_9C0D   → collection (approve the prompt on the phone)
13. DSB_INIT_3C4D → DSB_STATUS_4E5F   → payout batch (try one correct and one wrong name)
14. WDR_INIT_5E6F → WDR_STATUS_7G8H   → withdrawal (status by batchId)
15. TNT_LSTBTCH_1A1B / TNT_BTCHSTS_2C2D → tenant batch queries

Next-phase flow:
16. wire full MTN transfer integration (OAuth + requestToPay/transfer) on top of the DB-backed MTN settings
```

---

_Last updated: December 2026 — KitovuPay collection/disbursement/withdrawal live in production, recipients-only payouts, wallet-name verification and mismatch check, lowercase tenant `provider`; full MTN API integration planned._
