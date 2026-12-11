import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { OpenAPIObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';
import compression from 'compression';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { AdminCommands } from './admin/admin.commands';
import { AuthCommands } from './auth/auth.commands';
import { DisbursementCommands } from './disbursement/disbursement.commands';
import { CollectionCommands } from './collection/collection.commands';
import { TenantCommands } from './tenant/tenant.commands';
import { HttpExceptionFilter } from './common/filters/exception.filter';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import { CommandRegistry } from './master/command.registry';

const COMMAND_REQUEST_EXAMPLES: Record<string, Record<string, unknown>> = {
  ADM_LOGIN_1A2B: {
    email: 'admin@example.com',
    password: 'StrongPassword123!',
  },
  ADM_VERIFY2FA_2C3D: {
    preAuthToken: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
    totpCode: '123456',
  },
  ADM_SETUP2FA_3E4F: {},
  ADM_CONFIRM2FA_4G5H: {
    totpCode: '123456',
  },
  ADM_REGTNT_5I6J: {
    name: 'Acme Finance',
    email: 'ops@acme.example',
    webhookUrl: 'https://acme.example/momo/callback',
    status: 'APPROVE',
  },
  ADM_LSTTNT_3U4V: {
    limit: 50,
    offset: 0,
    status: 'ACTIVE',
    q: 'acme',
  },
  ADM_DASHST_8D9E: {
    fromDate: '2026-03-01T00:00:00.000Z',
    toDate: '2026-03-31T23:59:59.999Z',
  },
  ADM_REPORT_0F1G: {
    fromDate: '2026-03-01T00:00:00.000Z',
    toDate: '2026-03-31T23:59:59.999Z',
  },
  ADM_GETTNT_2A3B: {
    tenantId: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
  },
  ADM_UPDTNT_4C5D: {
    tenantId: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
    name: 'Acme Finance Rwanda',
    webhookUrl: 'https://acme.example/momo/new-callback',
    status: 'ACTIVE',
  },
  ADM_APPROV_6K7L: {
    tenantId: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
  },
  ADM_SUSPTNT_7M8N: {
    tenantId: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
    reason: 'Compliance investigation',
  },
  ADM_REVTNT_8O9P: {
    tenantId: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
    reason: 'Contract terminated',
  },
  ADM_GENKEY_9Q0R: {
    tenantId: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
  },
  ADM_REVKEY_1S2T: {
    apiKeyId: '2f88951a-cfad-46d8-bbb9-6753cf925554',
    reason: 'Key rotation',
  },
  ADM_REGKEY_6E7F: {
    tenantId: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
    reason: 'Routine key rotation',
  },
  DSB_INIT_3C4D: {
    apiKey: 'momo_live_xxxxxxxxxxxxxxxxxxxx',
    idempotencyKey: 'idem_20260403_0001',
    userPseudoId: 'user_abc123',
    totalAmount: 35000,
    // KitovuPay: autoCollect=false pays from your ledger balance (a disbursement
    // shortfall is moved from your collection balance automatically).
    // autoCollect=true + fundingPhone collects first, then pays out.
    autoCollect: false,
    payoutFeeBearer: 'RECIPIENT', // RECIPIENT (default) | SENDER | PLATFORM
    recipients: [
      { phone: '0781111111', amount: 2000, name: 'Alice Uwase', telecomProviderId: '63510' },
      { phone: '0782222222', amount: 3000 },
      { phone: '0783333333', amount: 10000 },
      { phone: '0784444444', amount: 15000 },
      { phone: '0785555555', amount: 5000 },
    ],
  },
  DSB_QUOTE_6H7J: {
    apiKey: 'momo_live_xxxxxxxxxxxxxxxxxxxx',
    totalAmount: 500000,
    autoCollect: true,
    payoutFeeBearer: 'RECIPIENT',
    collectionFeeBearer: 'PAYER',
    recipients: [
      { phone: '0781111111', amount: 200000 },
      { phone: '0782222222', amount: 200000 },
      { phone: '0733333333', amount: 100000 },
    ],
  },
  LDG_BAL_1K2L: {
    apiKey: 'momo_live_xxxxxxxxxxxxxxxxxxxx',
  },
  LDG_HIST_3M4N: {
    apiKey: 'momo_live_xxxxxxxxxxxxxxxxxxxx',
    wallet: 'DISBURSEMENT',
    limit: 50,
  },
  DSB_STATUS_4E5F: {
    apiKey: 'momo_live_xxxxxxxxxxxxxxxxxxxx',
    batchId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
  },
  WDR_INIT_5E6F: {
    apiKey: 'momo_live_xxxxxxxxxxxxxxxxxxxx',
    idempotencyKey: 'withdraw_20261007_0001',
    userPseudoId: 'user_abc123',
    phone: '0781111111',
    amount: 5000,
    name: 'Alice Uwase',
    // telecomProviderId is optional: 078/079 → 63510 (MTN), 072/073 → 63514 (Airtel)
  },
  WDR_STATUS_7G8H: {
    apiKey: 'momo_live_xxxxxxxxxxxxxxxxxxxx',
    batchId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
  },
  COL_INIT_8A9B: {
    apiKey: 'momo_live_xxxxxxxxxxxxxxxxxxxx',
    idempotencyKey: 'collection_20261007_0001',
    userPseudoId: 'user_abc123',
    phone: '0781111111',
    amount: 500,
    customerName: 'Alice Uwase',
    customerEmail: 'alice@example.com',
  },
  COL_STATUS_9C0D: {
    apiKey: 'momo_live_xxxxxxxxxxxxxxxxxxxx',
    collectionId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
  },
  WLT_VERIFY_3K4M: {
    apiKey: 'momo_live_xxxxxxxxxxxxxxxxxxxx',
    phone: '0781111111',
    // telecomProviderId is optional: 078/079 → 63510 (MTN), 072/073 → 63514 (Airtel)
  },
  TNT_LSTBTCH_1A1B: {
    apiKey: 'momo_live_xxxxxxxxxxxxxxxxxxxx',
    limit: 20,
    offset: 0,
  },
  TNT_BTCHSTS_2C2D: {
    apiKey: 'momo_live_xxxxxxxxxxxxxxxxxxxx',
    batchId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
  },
  ADM_LSTBTCH_0P1Q: {
    tenantId: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
    limit: 20,
    offset: 0,
  },
  ADM_GETRTE_3E5G: {},
  ADM_SETRTE_5I7K: {
    default: 'xentry',
    collection: 'mtn',
    disbursement: 'xentry',
    withdraw: 'xentry',
  },
  ADM_GETXTR_7M9O: {},
  ADM_SETXTR_1P3R: {
    baseUrl: 'https://merchant.test.xentripay.com',
    apiKey: 'xent_live_xxxxxxxxxxxxxxxxxxxx',
    webhookSecret: 'whsec_xxxxxxxxxxxxxxxxxxxx',
  },
  ADM_GETMTN_5T7V: {},
  ADM_SETMTN_9X1Z: {
    baseUrl: 'https://sandbox.momodeveloper.mtn.com',
    subscriptionKey: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
    apiUser: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
    apiKey: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
    environment: 'sandbox',
    callbackUrl: 'https://api.example.com/webhooks/providers/mtn',
  },
  ADM_GETKTV_3C4D: {},
  ADM_SETKTV_1A2B: {
    baseUrl: 'https://gateway.uat.kitovupay.com',
    apiKey: 'kitovu-api-key',
    apiSecret: 'kitovu-api-secret',
    callbackUrl: 'https://api.example.com/webhooks/providers/kitovupay/disbursement',
    collectionWalletId: 'your-collection-wallet-id',
    disbursementWalletId: 'your-disbursement-wallet-id',
    merchantId: 'your-24-char-merchant-id',
  },
  ADM_WLTXFR_7K2M: {
    amount: 50000,
    narration: 'Transfer from collection to disbursement wallet',
  },
  ADM_WLTBAL_4P8Q: {
    toDate: '2026-12-10',
  },
  ADM_LDGBAL_5R6S: {
    ownerKey: 'PLATFORM',
    limit: 20,
  },
  ADM_LDGREC_7S8T: {},
  ADM_LDGADJ_8T9U: {
    ownerKey: 'PLATFORM',
    wallet: 'COLLECTION',
    amount: 55,
    reason: 'OPENING_BALANCE',
    reference: 'opening-platform-collection',
    note: 'KitovuPay collection wallet balance when the ledger went live',
  },
  ADM_LDGXFR_9V1W: {
    transferId: 'c1d2e3f4-0000-4000-8000-000000000000',
    outcome: 'COMPLETED',
    note: 'Confirmed in the KitovuPay portal',
  },
  ADM_SETFEE_2W3X: {
    payoutFee: 400,
    collectionFeeBps: 300,
  },
};

const COMMAND_RESPONSE_EXAMPLES: Record<string, Record<string, unknown>> = {
  ADM_LOGIN_1A2B: {
    requires2FA: false,
    accessToken: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
  },
  ADM_VERIFY2FA_2C3D: {
    accessToken: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
  },
  ADM_SETUP2FA_3E4F: {
    secret: 'JBSWY3DPEHPK3PXP',
    qrCodeDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA...',
  },
  ADM_CONFIRM2FA_4G5H: {
    message: '2FA enabled successfully',
  },
  ADM_REGTNT_5I6J: {
    id: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
    name: 'Acme Finance',
    email: 'ops@acme.example',
    webhookUrl: 'https://acme.example/momo/callback',
    status: 'ACTIVE',
    createdAt: '2026-04-02T16:14:29.000Z',
    updatedAt: '2026-04-02T16:14:29.000Z',
  },
  ADM_LSTTNT_3U4V: {
    total: 1,
    limit: 50,
    offset: 0,
    items: [
      {
        id: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
        name: 'Acme Finance',
        email: 'ops@acme.example',
        webhookUrl: 'https://acme.example/momo/callback',
        status: 'ACTIVE',
        createdAt: '2026-04-02T16:14:29.000Z',
        updatedAt: '2026-04-03T03:10:00.000Z',
        apiKeys: [
          {
            id: '2f88951a-cfad-46d8-bbb9-6753cf925554',
            status: 'ACTIVE',
            createdAt: '2026-04-02T16:18:20.000Z',
            revokedAt: null,
          },
        ],
        batchSummary: {
          total: 3,
          completed: 3,
          partiallyFailed: 0,
          processing: 0,
        },
      },
    ],
  },
  ADM_DASHST_8D9E: {
    range: {
      from: '2026-03-01T00:00:00.000Z',
      to: '2026-03-31T23:59:59.999Z',
    },
    tenants: {
      total: 12,
      byStatus: {
        ACTIVE: 8,
        PENDING: 2,
        SUSPENDED: 1,
        REVOKED: 1,
      },
    },
    batches: {
      total: 42,
      totalAmount: 482000,
      totalCharges: 6300,
      byStatus: {
        COMPLETED: 40,
        PARTIALLY_FAILED: 1,
        PROCESSING: 1,
      },
    },
    jobs: {
      byStatus: {
        SUCCESS: { count: 251, totalAmount: 482000 },
      },
    },
    webhooks: {
      byStatus: {
        SUCCESS: 40,
        FAILED: 2,
      },
    },
  },
  ADM_REPORT_0F1G: {
    range: {
      from: '2026-03-01T00:00:00.000Z',
      to: '2026-03-31T23:59:59.999Z',
    },
    summary: {
      totalBatches: 42,
      totalJobs: 251,
      totalWebhooks: 42,
      totalAmount: 482000,
      totalCharges: 6300,
    },
    topTenants: [
      {
        tenantId: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
        name: 'Acme Finance',
        email: 'ops@acme.example',
        batchCount: 12,
        totalAmount: 162000,
        totalCharges: 1800,
      },
    ],
    daily: [
      {
        date: '2026-03-20',
        batches: 3,
        batchAmount: 40000,
        batchCharges: 500,
        successfulJobs: 18,
        failedJobs: 0,
        webhooksSuccess: 3,
        webhooksFailed: 0,
      },
    ],
  },
  ADM_GETTNT_2A3B: {
    id: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
    name: 'Acme Finance',
    email: 'ops@acme.example',
    webhookUrl: 'https://acme.example/momo/callback',
    status: 'ACTIVE',
    createdAt: '2026-04-02T16:14:29.000Z',
    updatedAt: '2026-04-02T16:18:20.000Z',
    apiKeys: [
      {
        id: '2f88951a-cfad-46d8-bbb9-6753cf925554',
        status: 'ACTIVE',
        createdAt: '2026-04-02T16:18:20.000Z',
        revokedAt: null,
      },
    ],
  },
  ADM_UPDTNT_4C5D: {
    id: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
    name: 'Acme Finance Rwanda',
    email: 'ops@acme.example',
    webhookUrl: 'https://acme.example/momo/new-callback',
    status: 'ACTIVE',
    createdAt: '2026-04-02T16:14:29.000Z',
    updatedAt: '2026-04-02T16:18:20.000Z',
  },
  ADM_APPROV_6K7L: {
    id: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
    status: 'ACTIVE',
    updatedAt: '2026-04-02T16:15:10.000Z',
  },
  ADM_SUSPTNT_7M8N: {
    id: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
    status: 'SUSPENDED',
    updatedAt: '2026-04-02T16:16:30.000Z',
  },
  ADM_REVTNT_8O9P: {
    id: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
    status: 'REVOKED',
    updatedAt: '2026-04-02T16:17:30.000Z',
  },
  ADM_GENKEY_9Q0R: {
    apiKeyId: '2f88951a-cfad-46d8-bbb9-6753cf925554',
    tenantId: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
    rawApiKey: 'momo_2f96f6458ec9b84d9f730f2d5d0268f9051df2e75f13ca1312e6cbbf4a97c7ab',
    createdAt: '2026-04-02T16:18:20.000Z',
  },
  ADM_REVKEY_1S2T: {
    id: '2f88951a-cfad-46d8-bbb9-6753cf925554',
    status: 'REVOKED',
    revokedAt: '2026-04-02T16:19:10.000Z',
  },
  ADM_REGKEY_6E7F: {
    apiKeyId: 'c6357cbc-cbe2-4f88-9a7a-5d831e8b5d9a',
    tenantId: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
    rawApiKey: 'momo_08b6d820a79824f65b58e3b41436fadf9d7806f6583fdcfadfdcc2e09ce7dc59',
    createdAt: '2026-04-02T16:20:20.000Z',
  },
  DSB_INIT_3C4D: {
    batchId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
    status: 'AWAITING_FUNDING',
    provider: 'kitovupay',
    jobCount: 3,
    autoCollect: true,
    fundingCollectionId: 'ac035010-bb99-4dbc-b5d4-39aff2398b35',
    payoutFeeBearer: 'RECIPIENT',
    payoutFeePerRecipient: 400,
    totalAmount: 500000,
    totalPayoutFees: 1200,
    recipientsReceive: 498800,
    tenantDisbursementDebit: 500000,
    platformPaysPayoutFees: 0,
    funding: {
      collectionFeeBearer: 'PAYER',
      collectionFeePercent: 3,
      payerPays: 515464,
      collectionFee: 15464,
      platformPaysCollectionFee: 0,
    },
    recipients: [
      { phone: '0781111111', requestedAmount: 200000, payoutFee: 400, receives: 199600 },
      { phone: '0782222222', requestedAmount: 200000, payoutFee: 400, receives: 199600 },
      { phone: '0733333333', requestedAmount: 100000, payoutFee: 400, receives: 99600 },
    ],
    message: '0788111111 will be asked to approve 515464 RWF; the 3 payouts start automatically once it is paid.',
  },
  DSB_QUOTE_6H7J: {
    provider: 'kitovupay',
    autoCollect: true,
    payoutFeeBearer: 'RECIPIENT',
    payoutFeePerRecipient: 400,
    totalAmount: 500000,
    totalPayoutFees: 1200,
    recipientsReceive: 498800,
    tenantDisbursementDebit: 500000,
    platformPaysPayoutFees: 0,
    funding: { collectionFeeBearer: 'PAYER', collectionFeePercent: 3, payerPays: 515464, collectionFee: 15464, platformPaysCollectionFee: 0 },
    recipients: [
      { phone: '0781111111', requestedAmount: 200000, payoutFee: 400, receives: 199600 },
    ],
  },
  LDG_BAL_1K2L: {
    currency: 'RWF',
    collection: 50000,
    disbursement: 100000,
    total: 150000,
  },
  LDG_HIST_3M4N: {
    entries: [
      { wallet: 'DISBURSEMENT', amount: -200000, balanceAfter: 300000, reason: 'PAYOUT_HOLD', reference: 'job-uuid', note: null, createdAt: '2026-12-12T10:00:00.000Z' },
    ],
  },
  DSB_STATUS_4E5F: {
    batchId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
    status: 'COMPLETED',
    provider: 'xentry',
    totalAmount: 35000,
    userPseudoId: 'user_abc123',
    jobs: [
      {
        jobId: 'job-1',
        phone: '0781111111',
        amount: 2000,
        type: 'PAYOUT',
        status: 'SUCCESS',
        mtnRef: 'xtr_9f2a1c',
        recipientName: 'Alice Uwase',
        validatedRecipientName: 'Alice UWASE',
        sentName: 'Alice Uwase',
        registeredName: 'Alice UWASE',
        nameMatch: true,
        failReason: null,
      },
    ],
    createdAt: '2026-04-03T00:00:00.000Z',
    updatedAt: '2026-04-03T00:00:20.000Z',
  },
  WDR_INIT_5E6F: {
    batchId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
    status: 'PROCESSING',
    provider: 'xentry',
    jobId: 'a1c83712-4d3d-49a3-bd33-891957b7c3d5',
    phone: '0781111111',
    amount: 5000,
    recipientName: 'Alice Uwase',
    telecomProviderId: '63510',
    requestedAmount: 5000,
    providerFee: 0,
    totalChargedToTenant: 5000,
    amountToRecipient: 5000,
    message: 'Withdrawal accepted. Xentry will keep it pending until the authorized business user confirms the OTP.',
  },
  WDR_STATUS_7G8H: {
    batchId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
    status: 'PROCESSING',
    provider: 'xentry',
    isWithdraw: true,
    totalAmount: 5000,
    jobs: [
      {
        jobId: 'a1c83712-4d3d-49a3-bd33-891957b7c3d5',
        phone: '0781111111',
        amount: 5000,
        type: 'PAYOUT',
        status: 'PROCESSING',
        mtnRef: 'Ref42FCC70F46DD',
        recipientName: 'Alice Uwase',
        validatedRecipientName: 'Alice UWASE',
        sentName: 'Alice Uwase',
        registeredName: 'Alice UWASE',
        nameMatch: true,
        telecomProviderId: '63510',
        failReason: null,
      },
    ],
  },
  COL_INIT_8A9B: {
    collectionId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
    status: 'QUEUED',
    provider: 'xentry',
    userPseudoId: 'user_abc123',
    phone: '0781111111',
    amount: 500,
    message: 'Collection accepted and queued for processing.',
  },
  WLT_VERIFY_3K4M: {
    phone: '0781111111',
    network: 'mtn',
    accountName: 'Alice Uwase',
    verified: true,
  },
  COL_STATUS_9C0D: {
    collectionId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
    status: 'SUCCESS',
    provider: 'xentry',
    userPseudoId: 'user_abc123',
    phone: '0781111111',
    amount: 500,
    providerRef: 'RefE1108D491A1C',
    failReason: null,
  },
  TNT_LSTBTCH_1A1B: {
    total: 1,
    limit: 20,
    offset: 0,
    items: [
      {
        batchId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
        status: 'COMPLETED',
        totalAmount: 35000,
        jobCount: 5,
        successCount: 5,
        createdAt: '2026-04-03T00:00:00.000Z',
        updatedAt: '2026-04-03T00:00:20.000Z',
      },
    ],
  },
  TNT_BTCHSTS_2C2D: {
    batchId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
    status: 'COMPLETED',
    totalAmount: 35000,
    userPseudoId: 'user_abc123',
    jobs: [
      {
        jobId: 'job-1',
        phone: '0781111111',
        amount: 2000,
        type: 'PAYOUT',
        status: 'SUCCESS',
        mtnRef: 'mock_job-1',
        validatedRecipientName: null,
        sentName: null,
        registeredName: null,
        nameMatch: null,
        failReason: null,
      },
    ],
    createdAt: '2026-04-03T00:00:00.000Z',
    updatedAt: '2026-04-03T00:00:20.000Z',
  },
  ADM_LSTBTCH_0P1Q: {
    total: 1,
    limit: 20,
    offset: 0,
    items: [
      {
        batchId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
        status: 'COMPLETED',
        totalAmount: 35000,
        totalCharges: 500,
        senderPhone: '0788000000',
        chargeReceiver: '0789000000',
        jobCount: 6,
        successCount: 6,
        createdAt: '2026-04-03T00:00:00.000Z',
        updatedAt: '2026-04-03T00:00:20.000Z',
      },
    ],
  },
  ADM_GETRTE_3E5G: {
    default: 'xentry',
    collection: 'mtn',
    disbursement: 'xentry',
    withdraw: 'xentry',
  },
  ADM_SETRTE_5I7K: {
    default: 'xentry',
    collection: 'mtn',
    disbursement: 'xentry',
    withdraw: 'xentry',
  },
  ADM_GETXTR_7M9O: {
    baseUrl: 'https://merchant.test.xentripay.com',
    apiKey: '***xxxx',
    webhookSecret: '***xxxx',
  },
  ADM_SETXTR_1P3R: {
    baseUrl: 'https://merchant.test.xentripay.com',
    apiKey: '***xxxx',
    webhookSecret: '***xxxx',
  },
  ADM_GETMTN_5T7V: {
    baseUrl: 'https://sandbox.momodeveloper.mtn.com',
    subscriptionKey: '***xxxx',
    apiUser: '***xxxx',
    apiKey: '***xxxx',
    environment: 'sandbox',
    callbackUrl: 'https://api.example.com/webhooks/providers/mtn',
  },
  ADM_SETMTN_9X1Z: {
    baseUrl: 'https://sandbox.momodeveloper.mtn.com',
    subscriptionKey: '***xxxx',
    apiUser: '***xxxx',
    apiKey: '***xxxx',
    environment: 'sandbox',
    callbackUrl: 'https://api.example.com/webhooks/providers/mtn',
  },
  ADM_GETKTV_3C4D: {
    baseUrl: 'https://gateway.uat.kitovupay.com',
    apiKey: '***xxxx',
    apiSecret: '***xxxx',
    callbackUrl: 'https://api.example.com/webhooks/providers/kitovupay/disbursement',
    collectionWalletId: 'your-collection-wallet-id',
    disbursementWalletId: 'your-disbursement-wallet-id',
    merchantId: 'your-24-char-merchant-id',
  },
  ADM_SETKTV_1A2B: {
    message: 'KitovuPay settings updated',
  },
  ADM_WLTXFR_7K2M: {
    route: 'COLLECTION_TO_DISBURSEMENT',
    fromWalletId: 'your-collection-wallet-id',
    toWalletId: 'your-disbursement-wallet-id',
    amount: 50000,
    narration: 'Transfer from collection to disbursement wallet',
    transactionId: null,
    status: 'completed',
    message: 'Wallet Funds Transfer Transaction Completed Successfully',
    balances: {
      collection: { before: 655, after: 155 },
      disbursement: { before: 824, after: 1324 },
    },
  },
  ADM_WLTBAL_4P8Q: {
    toDate: '2026-12-10',
    currency: 'RWF',
    collection: {
      walletId: 'your-collection-wallet-id',
      available: 155,
      current: 155,
      pending: 0,
      pendingSettlement: 0,
      rejected: 0,
      error: null,
    },
    disbursement: {
      walletId: 'your-disbursement-wallet-id',
      available: 1324,
      current: 1324,
      pending: 0,
      pendingSettlement: 0,
      rejected: 0,
      error: null,
    },
  },
  ADM_LDGREC_7S8T: {
    toDate: '2026-12-12',
    currency: 'RWF',
    collection: { kitovuAvailable: 55, ledgerTotal: 55, difference: 0, error: null },
    disbursement: { kitovuAvailable: 1424, ledgerTotal: 1424, inFlightPayouts: 0, expected: 1424, difference: 0, error: null },
    openTransfers: [],
    accounts: [
      { ownerKey: 'PLATFORM', wallet: 'COLLECTION', balance: 55 },
      { ownerKey: 'PLATFORM', wallet: 'DISBURSEMENT', balance: 1424 },
    ],
  },
  ADM_SETFEE_2W3X: {
    provider: 'kitovupay',
    payoutFee: 400,
    collectionFeeBps: 300,
    message: 'KitovuPay fees updated',
  },
};

function applyCommandExamplesToDocument(
  document: OpenAPIObject,
  registry: CommandRegistry,
) {
  const commands = registry
    .getAll()
    .sort((a, b) => a.code.localeCompare(b.code));

  const postOperation = document.paths?.['/']?.post;
  if (!postOperation) {
    return;
  }

  const commandCodes = commands.map((command) => command.code);

  postOperation.parameters = postOperation.parameters ?? [];
  const commandHeader = postOperation.parameters.find(
    (parameter) =>
      parameter &&
      typeof parameter === 'object' &&
      'name' in parameter &&
      parameter.name === 'x-command',
  );

  if (commandHeader && !('$ref' in commandHeader)) {
    commandHeader.description =
      'Command code. Pick one of the registered commands listed below.';
    commandHeader.schema = {
      type: 'string',
      enum: commandCodes,
    };
    commandHeader.example = commandCodes[0];
  }

  const requestExamples: Record<string, { summary: string; value: Record<string, unknown> }> =
    {};
  const responseExamples: Record<string, { summary: string; value: Record<string, unknown> }> =
    {};

  for (const command of commands) {
    requestExamples[command.code] = {
      summary: command.description,
      value: COMMAND_REQUEST_EXAMPLES[command.code] ?? {},
    };

    responseExamples[command.code] = {
      summary: command.description,
      value: {
        success: true,
        command: command.code,
        data: COMMAND_RESPONSE_EXAMPLES[command.code] ?? {},
        timestamp: '2026-04-02T16:20:00.000Z',
      },
    };
  }

  postOperation.requestBody = {
    required: true,
    content: {
      'application/json': {
        schema: {
          type: 'object',
          additionalProperties: true,
        },
        examples: requestExamples,
      },
    },
  };

  postOperation.responses = {
    ...postOperation.responses,
    '200': {
      description: 'Command executed successfully.',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              success: { type: 'boolean', example: true },
              command: { type: 'string' },
              data: { type: 'object', additionalProperties: true },
              timestamp: { type: 'string', format: 'date-time' },
            },
            required: ['success', 'command', 'data', 'timestamp'],
          },
          examples: responseExamples,
        },
      },
    },
  };
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    logger: ['error', 'warn', 'log'],
    // Keep the exact request bytes so XentriPay webhook HMACs verify correctly.
    rawBody: true,
  });

  const port = process.env.PORT ?? 3000;

  // Behind nginx: trust X-Forwarded-For from the local reverse proxy so logs
  // and IP-based middleware see the real client, not 127.0.0.1.
  (app.getHttpAdapter().getInstance() as import('express').Express).set('trust proxy', 1);

  app.use(helmet());
  app.use(compression());

  app.enableCors({
    origin: '*',
    // origin: process.env.ALLOWED_ORIGINS?.split(',') ?? '*',
    methods: ['POST', 'GET', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'x-api-key',
      'x-command',
      'x-request-id',
      'x-xentripay-key',
      'x-xentripay-signature',
      'x-xentripay-event',
      'x-xentripay-idempotency-key',
    ],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new LoggingInterceptor());

  if (process.env.NODE_ENV !== 'production') {
    // Force command providers to instantiate so they register commands
    // before we generate the Swagger document.
    const authCommands = app.get(AuthCommands, { strict: false });
    const adminCommands = app.get(AdminCommands, { strict: false });
    const disbursementCommands = app.get(DisbursementCommands, { strict: false });
    const collectionCommands = app.get(CollectionCommands, { strict: false });
    const tenantCommands = app.get(TenantCommands, { strict: false });
    authCommands.onModuleInit();
    adminCommands.onModuleInit();
    disbursementCommands.onModuleInit();
    collectionCommands.onModuleInit();
    tenantCommands.onModuleInit();

    const commandRegistry = app.get(CommandRegistry);

    const config = new DocumentBuilder()
      .setTitle('MTN MoMo Disbursement API')
      .setDescription(
        'Command-first API documentation. Use POST / with x-command and the common x-api-key header (COMMON_X_API_KEY), then pick the command-specific request/response example.',
      )
      .setVersion('1.0')
      .addTag('Master', 'Single command dispatcher')
      .addBearerAuth()
      .addApiKey({ type: 'apiKey', name: 'x-api-key', in: 'header' }, 'x-api-key')
      .build();

    const document = SwaggerModule.createDocument(app, config);
    applyCommandExamplesToDocument(document, commandRegistry);
    SwaggerModule.setup('docs', app, document, {
      customSiteTitle: 'MTN MoMo API Docs',
      swaggerOptions: {
        persistAuthorization: true,
        displayRequestDuration: true,
      },
    });
  }

  await app.listen(port, '0.0.0.0');

  console.log(`Server running on port ${port}`);
  console.log(`Swagger docs at http://localhost:${port}/docs`);
}

bootstrap();
