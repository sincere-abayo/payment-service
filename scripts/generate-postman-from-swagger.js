#!/usr/bin/env node
const fs = require('fs/promises');
const path = require('path');

const baseUrl = (process.argv.find((arg) => arg.startsWith('--base-url='))?.split('=')[1] || process.env.SWAGGER_BASE_URL || 'https://payments.transpip.com').replace(/\/$/, '');
const outputCollectionPath = process.argv.find((arg) => arg.startsWith('--output='))?.split('=')[1] || path.join('postman', 'Payment-Service-Postman_collection.json');
const outputProdEnvPath = process.argv.find((arg) => arg.startsWith('--prod-env='))?.split('=')[1] || path.join('postman', 'payment-service.production.postman_environment.json');
const outputLocalEnvPath = process.argv.find((arg) => arg.startsWith('--local-env='))?.split('=')[1] || path.join('postman', 'payment-service.local.postman_environment.json');

const COMMAND_CATALOG = [
  // --- AUTH ---
  {
    code: 'ADM_LOGIN_1A2B',
    folder: 'Auth',
    description: 'Admin login with email and password.',
    roles: ['ADMIN'],
    requiresJwt: false,
    requiresApiKey: false,
    request: {
      email: 'admin@example.com',
      password: 'StrongPassword123!',
    },
    response: {
      success: true,
      command: 'ADM_LOGIN_1A2B',
      data: {
        requires2FA: false,
        accessToken: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_VERIFY2FA_2C3D',
    folder: 'Auth',
    description: 'Verify TOTP code to complete admin login.',
    roles: ['ADMIN'],
    requiresJwt: false,
    requiresApiKey: false,
    request: {
      preAuthToken: '{{preAuthToken}}',
      totpCode: '123456',
    },
    response: {
      success: true,
      command: 'ADM_VERIFY2FA_2C3D',
      data: {
        accessToken: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_SETUP2FA_3E4F',
    folder: 'Auth',
    description: 'Generate 2FA secret and QR code for admin.',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {},
    response: {
      success: true,
      command: 'ADM_SETUP2FA_3E4F',
      data: {
        secret: 'JBSWY3DPEHPK3PXP',
        qrCodeDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA...',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_CONFIRM2FA_4G5H',
    folder: 'Auth',
    description: 'Confirm 2FA setup by verifying a TOTP code.',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      totpCode: '123456',
    },
    response: {
      success: true,
      command: 'ADM_CONFIRM2FA_4G5H',
      data: {
        message: '2FA enabled successfully',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },

  // --- ADMIN - DASHBOARD & REPORTS ---
  {
    code: 'ADM_DASHST_8D9E',
    folder: 'Admin - Dashboard & Reports',
    description: 'Get admin dashboard statistics (volumes, totals, tenant counts).',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      fromDate: '2026-03-01T00:00:00.000Z',
      toDate: '2026-03-31T23:59:59.999Z',
    },
    response: {
      success: true,
      command: 'ADM_DASHST_8D9E',
      data: {
        range: {
          from: '2026-03-01T00:00:00.000Z',
          to: '2026-03-31T23:59:59.999Z',
        },
        tenants: {
          total: 12,
          byStatus: { ACTIVE: 8, PENDING: 2, SUSPENDED: 1, REVOKED: 1 },
        },
        batches: {
          total: 42,
          totalAmount: 482000,
          totalCharges: 6300,
          byStatus: { COMPLETED: 40, PARTIALLY_FAILED: 1, PROCESSING: 1 },
        },
        jobs: {
          byStatus: { SUCCESS: { count: 251, totalAmount: 482000 } },
        },
        webhooks: {
          byStatus: { SUCCESS: 40, FAILED: 2 },
        },
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_REPORT_0F1G',
    folder: 'Admin - Dashboard & Reports',
    description: 'Get date-filtered admin reports and daily breakdowns.',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      fromDate: '2026-03-01T00:00:00.000Z',
      toDate: '2026-03-31T23:59:59.999Z',
    },
    response: {
      success: true,
      command: 'ADM_REPORT_0F1G',
      data: {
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
            tenantId: '{{tenantId}}',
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
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },

  // --- ADMIN - TENANTS ---
  {
    code: 'ADM_REGTNT_5I6J',
    folder: 'Admin - Tenants',
    description: 'Register a new tenant application.',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      name: 'Acme Finance',
      email: 'ops@acme.example',
      webhookUrl: 'https://acme.example/momo/callback',
      status: 'APPROVE',
    },
    response: {
      success: true,
      command: 'ADM_REGTNT_5I6J',
      data: {
        id: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
        name: 'Acme Finance',
        email: 'ops@acme.example',
        webhookUrl: 'https://acme.example/momo/callback',
        status: 'ACTIVE',
        createdAt: '2026-04-02T16:14:29.000Z',
        updatedAt: '2026-04-02T16:14:29.000Z',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_LSTTNT_3U4V',
    folder: 'Admin - Tenants',
    description: 'List all tenants with pagination, search, and status filter.',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      limit: 50,
      offset: 0,
      status: 'ACTIVE',
      q: 'acme',
    },
    response: {
      success: true,
      command: 'ADM_LSTTNT_3U4V',
      data: {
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
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_GETTNT_2A3B',
    folder: 'Admin - Tenants',
    description: 'Get single tenant details with API key metadata.',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      tenantId: '{{tenantId}}',
    },
    response: {
      success: true,
      command: 'ADM_GETTNT_2A3B',
      data: {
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
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_UPDTNT_4C5D',
    folder: 'Admin - Tenants',
    description: 'Update tenant profile data.',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      tenantId: '{{tenantId}}',
      name: 'Acme Finance Rwanda',
      webhookUrl: 'https://acme.example/momo/new-callback',
      status: 'ACTIVE',
    },
    response: {
      success: true,
      command: 'ADM_UPDTNT_4C5D',
      data: {
        id: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
        name: 'Acme Finance Rwanda',
        email: 'ops@acme.example',
        webhookUrl: 'https://acme.example/momo/new-callback',
        status: 'ACTIVE',
        createdAt: '2026-04-02T16:14:29.000Z',
        updatedAt: '2026-04-02T16:18:20.000Z',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_APPROV_6K7L',
    folder: 'Admin - Tenants',
    description: 'Approve a pending tenant.',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      tenantId: '{{tenantId}}',
    },
    response: {
      success: true,
      command: 'ADM_APPROV_6K7L',
      data: {
        id: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
        status: 'ACTIVE',
        updatedAt: '2026-04-02T16:15:10.000Z',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_SUSPTNT_7M8N',
    folder: 'Admin - Tenants',
    description: 'Suspend an active tenant.',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      tenantId: '{{tenantId}}',
      reason: 'Compliance investigation',
    },
    response: {
      success: true,
      command: 'ADM_SUSPTNT_7M8N',
      data: {
        id: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
        status: 'SUSPENDED',
        updatedAt: '2026-04-02T16:16:30.000Z',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_REVTNT_8O9P',
    folder: 'Admin - Tenants',
    description: 'Permanently revoke a tenant.',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      tenantId: '{{tenantId}}',
      reason: 'Contract terminated',
    },
    response: {
      success: true,
      command: 'ADM_REVTNT_8O9P',
      data: {
        id: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
        status: 'REVOKED',
        updatedAt: '2026-04-02T16:17:30.000Z',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },

  // --- ADMIN - API KEYS ---
  {
    code: 'ADM_GENKEY_9Q0R',
    folder: 'Admin - API Keys',
    description: 'Generate an API key for an active tenant.',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      tenantId: '{{tenantId}}',
    },
    response: {
      success: true,
      command: 'ADM_GENKEY_9Q0R',
      data: {
        apiKeyId: '2f88951a-cfad-46d8-bbb9-6753cf925554',
        tenantId: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
        rawApiKey: 'momo_2f96f6458ec9b84d9f730f2d5d0268f9051df2e75f13ca1312e6cbbf4a97c7ab',
        createdAt: '2026-04-02T16:18:20.000Z',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_REVKEY_1S2T',
    folder: 'Admin - API Keys',
    description: 'Revoke a tenant API key.',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      apiKeyId: '{{apiKeyId}}',
      reason: 'Key rotation',
    },
    response: {
      success: true,
      command: 'ADM_REVKEY_1S2T',
      data: {
        id: '2f88951a-cfad-46d8-bbb9-6753cf925554',
        status: 'REVOKED',
        revokedAt: '2026-04-02T16:19:10.000Z',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_REGKEY_6E7F',
    folder: 'Admin - API Keys',
    description: 'Regenerate tenant API key (revokes current key and creates new one).',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      tenantId: '{{tenantId}}',
      reason: 'Routine key rotation',
    },
    response: {
      success: true,
      command: 'ADM_REGKEY_6E7F',
      data: {
        apiKeyId: 'c6357cbc-cbe2-4f88-9a7a-5d831e8b5d9a',
        tenantId: 'f61adb55-62ce-4221-8630-883c3a8bda4e',
        rawApiKey: 'momo_08b6d820a79824f65b58e3b41436fadf9d7806f6583fdcfadfdcc2e09ce7dc59',
        createdAt: '2026-04-02T16:20:20.000Z',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },

  // --- ADMIN - TENANT BATCHES ---
  {
    code: 'ADM_LSTBTCH_0P1Q',
    folder: 'Admin - Tenant Batches',
    description: 'List all disbursement batches for a specific tenant.',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      tenantId: '{{tenantId}}',
      limit: 20,
      offset: 0,
    },
    response: {
      success: true,
      command: 'ADM_LSTBTCH_0P1Q',
      data: {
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
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },

  // --- PROVIDERS - ROUTING ---
  {
    code: 'ADM_GETRTE_3E5G',
    folder: 'Providers - Routing',
    description: 'Get payment provider routing (default and per-flow providers).',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {},
    response: {
      success: true,
      command: 'ADM_GETRTE_3E5G',
      data: {
        default: 'xentry',
        collection: 'mtn',
        disbursement: 'xentry',
        withdraw: 'xentry',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_SETRTE_5I7K',
    folder: 'Providers - Routing',
    description: 'Set payment provider routing (default, collection, disbursement, withdraw).',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      default: 'xentry',
      collection: 'mtn',
      disbursement: 'xentry',
      withdraw: 'xentry',
    },
    response: {
      success: true,
      command: 'ADM_SETRTE_5I7K',
      data: {
        default: 'xentry',
        collection: 'mtn',
        disbursement: 'xentry',
        withdraw: 'xentry',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },

  // --- PROVIDERS - CREDENTIALS ---
  {
    code: 'ADM_GETXTR_7M9O',
    folder: 'Providers - Credentials',
    description: 'Get Xentry Pay settings (base URL, API key, webhook secret).',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {},
    response: {
      success: true,
      command: 'ADM_GETXTR_7M9O',
      data: {
        baseUrl: 'https://merchant.test.xentripay.com',
        apiKey: 'xent_live_xxxxxxxxxxxxxxxxxxxx',
        webhookSecret: 'whsec_xxxxxxxxxxxxxxxxxxxx',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_SETXTR_1P3R',
    folder: 'Providers - Credentials',
    description: 'Set Xentry Pay settings (base URL, API key, webhook secret).',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      baseUrl: 'https://merchant.test.xentripay.com',
      apiKey: 'xent_live_xxxxxxxxxxxxxxxxxxxx',
      webhookSecret: 'whsec_xxxxxxxxxxxxxxxxxxxx',
    },
    response: {
      success: true,
      command: 'ADM_SETXTR_1P3R',
      data: {
        baseUrl: 'https://merchant.test.xentripay.com',
        apiKey: 'xent_live_xxxxxxxxxxxxxxxxxxxx',
        webhookSecret: 'whsec_xxxxxxxxxxxxxxxxxxxx',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_GETMTN_5T7V',
    folder: 'Providers - Credentials',
    description: 'Get MTN MoMo direct API settings.',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {},
    response: {
      success: true,
      command: 'ADM_GETMTN_5T7V',
      data: {
        baseUrl: 'https://sandbox.momodeveloper.mtn.com',
        subscriptionKey: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
        apiUser: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
        apiKey: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
        environment: 'sandbox',
        callbackUrl: 'https://payments.transpip.com/mtn-callback',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'ADM_SETMTN_9X1Z',
    folder: 'Providers - Credentials',
    description: 'Set MTN MoMo direct API settings.',
    roles: ['ADMIN'],
    requiresJwt: true,
    requiresApiKey: false,
    request: {
      baseUrl: 'https://sandbox.momodeveloper.mtn.com',
      subscriptionKey: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
      apiUser: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
      apiKey: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
      environment: 'sandbox',
      callbackUrl: 'https://payments.transpip.com/mtn-callback',
    },
    response: {
      success: true,
      command: 'ADM_SETMTN_9X1Z',
      data: {
        baseUrl: 'https://sandbox.momodeveloper.mtn.com',
        subscriptionKey: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
        apiUser: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
        apiKey: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
        environment: 'sandbox',
        callbackUrl: 'https://payments.transpip.com/mtn-callback',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },

  // --- COLLECTION ---
  {
    code: 'COL_INIT_8A9B',
    folder: 'Collection',
    description: 'Request a Mobile Money collection from customer phone (USSD push prompt).',
    roles: ['TENANT'],
    requiresJwt: false,
    requiresApiKey: true,
    request: {
      apiKey: '{{tenantApiKey}}',
      idempotencyKey: 'collection_20261017_0001',
      userPseudoId: 'user_abc123',
      phone: '0781111111',
      amount: 500,
      customerName: 'Alice Uwase',
      customerEmail: 'alice@example.com',
    },
    response: {
      success: true,
      command: 'COL_INIT_8A9B',
      data: {
        collectionId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
        status: 'QUEUED',
        provider: 'xentry',
        userPseudoId: 'user_abc123',
        phone: '0781111111',
        amount: 500,
        message: 'Collection accepted and queued for processing.',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'COL_STATUS_9C0D',
    folder: 'Collection',
    description: 'Get a collection transaction status by collection ID.',
    roles: ['TENANT'],
    requiresJwt: false,
    requiresApiKey: true,
    request: {
      apiKey: '{{tenantApiKey}}',
      collectionId: '{{collectionId}}',
    },
    response: {
      success: true,
      command: 'COL_STATUS_9C0D',
      data: {
        collectionId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
        status: 'SUCCESS',
        provider: 'xentry',
        userPseudoId: 'user_abc123',
        phone: '0781111111',
        amount: 500,
        providerRef: 'RefE1108D491A1C',
        failReason: null,
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },

  // --- DISBURSEMENT (BULK PAYOUTS) ---
  {
    code: 'DSB_INIT_3C4D',
    folder: 'Disbursement',
    description: 'Initiate a bulk disbursement batch (multiple recipients).',
    roles: ['TENANT'],
    requiresJwt: false,
    requiresApiKey: true,
    request: {
      apiKey: '{{tenantApiKey}}',
      idempotencyKey: 'payout_batch_20261017_0001',
      userPseudoId: 'user_abc123',
      senderPhone: '0788000000',
      totalAmount: 35000,
      totalCharges: 500,
      chargeReceiver: '0789000000',
      chargeReceiverName: 'Jean Bizimana',
      recipients: [
        { phone: '0781111111', amount: 2000, name: 'Alice Uwase', telecomProviderId: '63510' },
        { phone: '0782222222', amount: 3000 },
        { phone: '0783333333', amount: 10000 },
        { phone: '0784444444', amount: 15000 },
        { phone: '0785555555', amount: 5000 },
      ],
    },
    response: {
      success: true,
      command: 'DSB_INIT_3C4D',
      data: {
        batchId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
        status: 'PROCESSING',
        provider: 'xentry',
        jobCount: 6,
        message: 'Batch accepted. 6 jobs queued (5 payouts + 1 charge).',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'DSB_STATUS_4E5F',
    folder: 'Disbursement',
    description: 'Get disbursement batch status and recipient jobs by batch ID.',
    roles: ['TENANT'],
    requiresJwt: false,
    requiresApiKey: true,
    request: {
      apiKey: '{{tenantApiKey}}',
      batchId: '{{batchId}}',
    },
    response: {
      success: true,
      command: 'DSB_STATUS_4E5F',
      data: {
        batchId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
        status: 'COMPLETED',
        provider: 'xentry',
        totalAmount: 35000,
        totalCharges: 500,
        senderPhone: '0788000000',
        chargeReceiver: '0789000000',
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
            validatedRecipientName: null,
            failReason: null,
          },
        ],
        createdAt: '2026-04-03T00:00:00.000Z',
        updatedAt: '2026-04-03T00:00:20.000Z',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },

  // --- WITHDRAWAL (SINGLE CASHOUT) ---
  {
    code: 'WDR_INIT_5E6F',
    folder: 'Withdrawal',
    description: 'Initiate a single mobile money withdrawal/cashout.',
    roles: ['TENANT'],
    requiresJwt: false,
    requiresApiKey: true,
    request: {
      apiKey: '{{tenantApiKey}}',
      idempotencyKey: 'withdraw_20261017_0001',
      userPseudoId: 'user_abc123',
      phone: '0781111111',
      amount: 5000,
      name: 'Alice Uwase',
    },
    response: {
      success: true,
      command: 'WDR_INIT_5E6F',
      data: {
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
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'WDR_STATUS_7G8H',
    folder: 'Withdrawal',
    description: 'Get withdrawal/cashout status by withdrawal batch ID.',
    roles: ['TENANT'],
    requiresJwt: false,
    requiresApiKey: true,
    request: {
      apiKey: '{{tenantApiKey}}',
      batchId: '{{batchId}}',
    },
    response: {
      success: true,
      command: 'WDR_STATUS_7G8H',
      data: {
        batchId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
        status: 'PROCESSING',
        provider: 'XENTRY',
        isWithdraw: true,
        totalAmount: 5000,
        totalCharges: 0,
        jobs: [
          {
            jobId: 'a1c83712-4d3d-49a3-bd33-891957b7c3d5',
            phone: '0781111111',
            amount: 5000,
            type: 'PAYOUT',
            status: 'PROCESSING',
            mtnRef: 'Ref42FCC70F46DD',
            recipientName: 'Alice Uwase',
            validatedRecipientName: null,
            telecomProviderId: '63510',
            failReason: null,
          },
        ],
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },

  // --- TENANT PORTAL ---
  {
    code: 'TNT_LSTBTCH_1A1B',
    folder: 'Tenant Portal',
    description: "List tenant's own disbursement batches.",
    roles: ['TENANT'],
    requiresJwt: false,
    requiresApiKey: true,
    request: {
      apiKey: '{{tenantApiKey}}',
      limit: 20,
      offset: 0,
    },
    response: {
      success: true,
      command: 'TNT_LSTBTCH_1A1B',
      data: {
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
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
  {
    code: 'TNT_BTCHSTS_2C2D',
    folder: 'Tenant Portal',
    description: 'Get tenant batch status with full job details.',
    roles: ['TENANT'],
    requiresJwt: false,
    requiresApiKey: true,
    request: {
      apiKey: '{{tenantApiKey}}',
      batchId: '{{batchId}}',
    },
    response: {
      success: true,
      command: 'TNT_BTCHSTS_2C2D',
      data: {
        batchId: '0c4b8e06-13d9-4b34-bd10-2da6a38db11d',
        status: 'COMPLETED',
        totalAmount: 35000,
        totalCharges: 500,
        senderPhone: '0788000000',
        chargeReceiver: '0789000000',
        userPseudoId: 'user_abc123',
        jobs: [
          {
            jobId: 'job-1',
            phone: '0781111111',
            amount: 2000,
            type: 'PAYOUT',
            status: 'SUCCESS',
            mtnRef: 'mock_job-1',
            failReason: null,
          },
        ],
        createdAt: '2026-04-03T00:00:00.000Z',
        updatedAt: '2026-04-03T00:00:20.000Z',
      },
      timestamp: '2026-04-02T16:20:00.000Z',
    },
  },
];

function stringifyJson(value) {
  return JSON.stringify(value ?? {}, null, 2);
}

function requestHeadersFor(command) {
  const headers = [
    { key: 'Content-Type', value: 'application/json' },
    { key: 'x-command', value: command.code },
    { key: 'x-api-key', value: '{{serviceApiKey}}' },
  ];

  if (command.requiresJwt) {
    headers.push({ key: 'Authorization', value: 'Bearer {{adminAccessToken}}' });
  }

  return headers;
}

function postmanTestsFor(commandCode) {
  const shared = [
    'const json = pm.response.json();',
    "pm.test('request succeeded', function () {",
    '  pm.expect(json.success).to.eql(true);',
    '});',
  ];

  const scripts = {
    ADM_LOGIN_1A2B: [
      ...shared,
      'if (json?.data?.accessToken) {',
      "  pm.collectionVariables.set('adminAccessToken', json.data.accessToken);",
      "  if (pm.environment) pm.environment.set('adminAccessToken', json.data.accessToken);",
      '}',
      'if (json?.data?.preAuthToken) {',
      "  pm.collectionVariables.set('preAuthToken', json.data.preAuthToken);",
      "  if (pm.environment) pm.environment.set('preAuthToken', json.data.preAuthToken);",
      '}',
    ],
    ADM_VERIFY2FA_2C3D: [
      ...shared,
      'if (json?.data?.accessToken) {',
      "  pm.collectionVariables.set('adminAccessToken', json.data.accessToken);",
      "  if (pm.environment) pm.environment.set('adminAccessToken', json.data.accessToken);",
      '}',
    ],
    ADM_REGTNT_5I6J: [
      ...shared,
      'if (json?.data?.id) {',
      "  pm.collectionVariables.set('tenantId', json.data.id);",
      "  if (pm.environment) pm.environment.set('tenantId', json.data.id);",
      '}',
    ],
    ADM_GENKEY_9Q0R: [
      ...shared,
      'if (json?.data?.apiKeyId) {',
      "  pm.collectionVariables.set('apiKeyId', json.data.apiKeyId);",
      "  if (pm.environment) pm.environment.set('apiKeyId', json.data.apiKeyId);",
      '}',
      'if (json?.data?.rawApiKey) {',
      "  pm.collectionVariables.set('tenantApiKey', json.data.rawApiKey);",
      "  if (pm.environment) pm.environment.set('tenantApiKey', json.data.rawApiKey);",
      '}',
    ],
    ADM_REGKEY_6E7F: [
      ...shared,
      'if (json?.data?.apiKeyId) {',
      "  pm.collectionVariables.set('apiKeyId', json.data.apiKeyId);",
      "  if (pm.environment) pm.environment.set('apiKeyId', json.data.apiKeyId);",
      '}',
      'if (json?.data?.rawApiKey) {',
      "  pm.collectionVariables.set('tenantApiKey', json.data.rawApiKey);",
      "  if (pm.environment) pm.environment.set('tenantApiKey', json.data.rawApiKey);",
      '}',
    ],
    DSB_INIT_3C4D: [
      ...shared,
      'if (json?.data?.batchId) {',
      "  pm.collectionVariables.set('batchId', json.data.batchId);",
      "  if (pm.environment) pm.environment.set('batchId', json.data.batchId);",
      '}',
    ],
    WDR_INIT_5E6F: [
      ...shared,
      'if (json?.data?.batchId) {',
      "  pm.collectionVariables.set('batchId', json.data.batchId);",
      "  if (pm.environment) pm.environment.set('batchId', json.data.batchId);",
      '}',
    ],
    COL_INIT_8A9B: [
      ...shared,
      'const colId = json?.data?.collectionId || json?.data?.id;',
      'if (colId) {',
      "  pm.collectionVariables.set('collectionId', colId);",
      "  if (pm.environment) pm.environment.set('collectionId', colId);",
      '}',
    ],
  };

  return scripts[commandCode] || shared;
}

function buildCollection(targetBaseUrl) {
  const folderMap = new Map();

  for (const cmd of COMMAND_CATALOG) {
    if (!folderMap.has(cmd.folder)) {
      folderMap.set(cmd.folder, []);
    }
    folderMap.get(cmd.folder).push(cmd);
  }

  const items = Array.from(folderMap.entries()).map(([folderName, folderCommands]) => ({
    name: folderName,
    item: folderCommands.map((cmd) => ({
      name: cmd.code,
      request: {
        description: cmd.description,
        method: 'POST',
        header: requestHeadersFor(cmd),
        url: {
          raw: '{{baseUrl}}/',
          host: ['{{baseUrl}}'],
          path: [],
        },
        body: {
          mode: 'raw',
          raw: stringifyJson(cmd.request),
          options: {
            raw: {
              language: 'json',
            },
          },
        },
      },
      response: [
        {
          name: '200 OK',
          originalRequest: {
            method: 'POST',
            header: requestHeadersFor(cmd),
            url: {
              raw: '{{baseUrl}}/',
              host: ['{{baseUrl}}'],
              path: [],
            },
          },
          status: 'OK',
          code: 200,
          header: [{ key: 'Content-Type', value: 'application/json' }],
          body: stringifyJson(cmd.response),
        },
      ],
      event: [
        {
          listen: 'test',
          script: {
            type: 'text/javascript',
            exec: postmanTestsFor(cmd.code),
          },
        },
      ],
    })),
  }));

  // Add Health Check under System folder
  items.push({
    name: 'System',
    item: [
      {
        name: 'Health Check',
        request: {
          description: 'Check service health and availability status.',
          method: 'GET',
          header: [],
          url: {
            raw: '{{baseUrl}}/health',
            host: ['{{baseUrl}}'],
            path: ['health'],
          },
        },
        response: [
          {
            name: '200 OK',
            originalRequest: {
              method: 'GET',
              header: [],
              url: {
                raw: '{{baseUrl}}/health',
                host: ['{{baseUrl}}'],
                path: ['health'],
              },
            },
            status: 'OK',
            code: 200,
            header: [{ key: 'Content-Type', value: 'application/json' }],
            body: stringifyJson({
              status: 'ok',
              timestamp: new Date().toISOString(),
            }),
          },
        ],
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                'const json = pm.response.json();',
                "pm.test('service is healthy', function () {",
                "  pm.expect(json.status).to.eql('ok');",
                '});',
              ],
            },
          },
        ],
      },
    ],
  });

  return {
    info: {
      name: 'Payment Service Commands',
      description: 'Payment Service API Collection (MTN MoMo & Xentry Pay). Supports both production (https://payments.transpip.com) and local test environments.',
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
      _postman_id: '8d7a3f8f-7a2a-4c7b-8aa6-7b5a4f6d1f91',
    },
    variable: [
      { key: 'baseUrl', value: targetBaseUrl },
      { key: 'serviceApiKey', value: '1223qwe123' },
      { key: 'adminEmail', value: 'admin@example.com' },
      { key: 'adminPassword', value: 'StrongPassword123!' },
      { key: 'adminAccessToken', value: '' },
      { key: 'tenantId', value: '' },
      { key: 'apiKeyId', value: '' },
      { key: 'tenantApiKey', value: '' },
      { key: 'batchId', value: '' },
      { key: 'collectionId', value: '' },
      { key: 'preAuthToken', value: '' },
    ],
    item: items,
  };
}

function buildEnvironment(envName, envBaseUrl) {
  return {
    name: envName,
    values: [
      { key: 'baseUrl', value: envBaseUrl, type: 'default', enabled: true },
      { key: 'serviceApiKey', value: '1223qwe123', type: 'default', enabled: true },
      { key: 'adminEmail', value: 'admin@example.com', type: 'default', enabled: true },
      { key: 'adminPassword', value: 'StrongPassword123!', type: 'default', enabled: true },
      { key: 'adminAccessToken', value: '', type: 'default', enabled: true },
      { key: 'tenantId', value: '', type: 'default', enabled: true },
      { key: 'apiKeyId', value: '', type: 'default', enabled: true },
      { key: 'tenantApiKey', value: '', type: 'default', enabled: true },
      { key: 'batchId', value: '', type: 'default', enabled: true },
      { key: 'collectionId', value: '', type: 'default', enabled: true },
      { key: 'preAuthToken', value: '', type: 'default', enabled: true },
    ],
    _postman_variable_scope: 'environment',
    _postman_exported_at: new Date().toISOString(),
    _postman_exported_using: 'payment-service-postman-generator',
  };
}

async function main() {
  console.log(`Generating Postman collection with baseUrl: ${baseUrl}`);
  const collection = buildCollection(baseUrl);
  const prodEnv = buildEnvironment('Payment Service Production (payments.transpip.com)', 'https://payments.transpip.com');
  const localEnv = buildEnvironment('Payment Service Local (127.0.0.1:3100)', 'http://127.0.0.1:3100');

  await fs.mkdir(path.dirname(outputCollectionPath), { recursive: true });
  await fs.writeFile(outputCollectionPath, `${JSON.stringify(collection, null, 2)}\n`, 'utf8');
  await fs.writeFile(outputProdEnvPath, `${JSON.stringify(prodEnv, null, 2)}\n`, 'utf8');
  await fs.writeFile(outputLocalEnvPath, `${JSON.stringify(localEnv, null, 2)}\n`, 'utf8');

  console.log(`✅ Wrote collection (${COMMAND_CATALOG.length + 1} endpoints) to ${outputCollectionPath}`);
  console.log(`✅ Wrote production environment to ${outputProdEnvPath}`);
  console.log(`✅ Wrote local environment to ${outputLocalEnvPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
