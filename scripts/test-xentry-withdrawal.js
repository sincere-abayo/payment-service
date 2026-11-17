require('ts-node/register');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DisbursementProcessor } = require('../src/disbursement/disbursement.processor');
const { DisbursementService } = require('../src/disbursement/disbursement.service');
const { NameMismatchRetryService } = require('../src/disbursement/name-mismatch-retry.service');
const { XentryPayHelper } = require('../src/payment/xentry-pay/xentry-pay.helper');
const { XentryPayProvider } = require('../src/payment/xentry-pay/xentry-pay.provider');
const { resolveTelecomProviderId } = require('../src/payment/telecom-provider');
const { buildCustomerRef, parseJobIdFromCustomerRef } = require('../src/payment/xentry-pay/customer-ref');

const NO_RETRY = {
  isNameMismatch: () => false,
  extractValidatedName: () => null,
  maybeRetry: async () => false,
};

/** Minimal in-memory Prisma stand-in for the disbursement job/batch pair. */
function createJobStore(initial) {
  const row = {
    id: 'withdrawal-job-id',
    batchId: 'withdrawal-batch-id',
    phone: '0781111111',
    amount: 5000,
    jobType: 'PAYOUT',
    recipientName: 'Alice Uwase',
    telecomProviderId: '63510',
    nameRetryCount: 0,
    status: 'PROCESSING',
    mtnRef: 'xtr-ref-1',
    failReason: null,
    validatedRecipientName: null,
    createdAt: new Date(),
    ...initial,
  };

  const prisma = {
    disbursementJob: {
      findUnique: async () => ({
        ...row,
        batch: {
          provider: 'XENTRY',
          tenantId: 'tenant-id',
          userPseudoId: 'user-1',
          isWithdraw: true,
        },
      }),
      updateMany: async ({ where, data }) => {
        const wantedStatus = where.status;
        if (typeof wantedStatus === 'string') {
          if (row.status !== wantedStatus) return { count: 0 };
        } else if (wantedStatus && Array.isArray(wantedStatus.in)) {
          if (!wantedStatus.in.includes(row.status)) return { count: 0 };
        }
        if (where.nameRetryCount !== undefined && where.nameRetryCount !== row.nameRetryCount) {
          return { count: 0 };
        }
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    disbursementBatch: {
      updateMany: async () => ({ count: 0 }),
    },
  };

  return { row, prisma };
}

test('Xentry withdrawal uses the documented payout request and remains pending', async () => {
  const originalFetch = global.fetch;
  try {
    global.fetch = async (url, options) => {
      assert.equal(url, 'https://merchant.test.xentripay.com/api/payment-requests');
      assert.equal(options.headers['X-XENTRIPAY-KEY'], 'test-key');
      const body = JSON.parse(options.body);
      assert.deepEqual(body, {
        customerReference: 'withdrawal-job-id',
        telecomProviderId: '63510',
        msisdn: '0781111111',
        name: 'Alice Uwase',
        transactionType: 'PAYOUT',
        currency: 'RWF',
        amount: 5000,
      });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: 'PENDING', internalRef: 'xtr-ref-1' }),
      };
    };

    const helper = new XentryPayHelper({
      get: async () => ({ baseUrl: 'https://merchant.test.xentripay.com', apiKey: 'test-key' }),
    });
    const result = await new XentryPayProvider(helper).transfer({
      externalId: 'withdrawal-job-id',
      phone: '0781111111',
      amount: 5000,
      recipientName: 'Alice Uwase',
      providerCode: '63510',
    });

    assert.deepEqual(result, { referenceId: 'xtr-ref-1', provider: 'xentry', pending: true });
  } finally {
    global.fetch = originalFetch;
  }
});

test('wallet network is resolved from the phone prefix when no telecom code is sent', () => {
  assert.equal(resolveTelecomProviderId('0786729283'), '63510');
  assert.equal(resolveTelecomProviderId('0791234567'), '63510');
  assert.equal(resolveTelecomProviderId('0731234567'), '63514');
  assert.equal(resolveTelecomProviderId('0721234567'), '63514');
  assert.equal(resolveTelecomProviderId('+250786729283'), '63510');
  assert.equal(resolveTelecomProviderId('250731234567'), '63514');
  assert.equal(resolveTelecomProviderId('0771234567'), undefined);
  assert.equal(resolveTelecomProviderId('not-a-phone'), undefined);
  assert.equal(resolveTelecomProviderId(undefined), undefined);
});

test('Xentry payout falls back to the prefix-derived network instead of always MTN', async () => {
  const originalFetch = global.fetch;
  let sentBody;
  try {
    global.fetch = async (url, options) => {
      sentBody = JSON.parse(options.body);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: 'PENDING', internalRef: 'xtr-ref-1' }),
      };
    };

    const helper = new XentryPayHelper({
      get: async () => ({ baseUrl: 'https://merchant.test.xentripay.com', apiKey: 'test-key' }),
    });
    await new XentryPayProvider(helper).transfer({
      externalId: 'job-airtel',
      phone: '0731234567',
      amount: 500,
      recipientName: 'Alice Uwase',
    });

    assert.equal(sentBody.telecomProviderId, '63514');
  } finally {
    global.fetch = originalFetch;
  }
});

test('queued withdrawal resolves the withdrawal routing and schedules a status poll', async () => {
  const { row, prisma } = createJobStore({ status: 'QUEUED', mtnRef: null });
  const queuedPolls = [];
  const routedKinds = [];
  const processor = new DisbursementProcessor(
    prisma,
    {
      transfer: async (_input, kind) => {
        routedKinds.push(kind);
        return { referenceId: 'xtr-ref-1', provider: 'xentry', pending: true };
      },
    },
    {},
    { dispatchBatchWebhook: async () => undefined },
    { add: async (...args) => queuedPolls.push(args) },
    NO_RETRY,
  );

  await processor.process({
    name: 'process-transfer',
    data: {
      jobId: row.id,
      batchId: 'withdrawal-batch-id',
      tenantId: 'tenant-id',
      userPseudoId: 'user-1',
      phone: '0781111111',
      amount: 5000,
      jobType: 'PAYOUT',
      recipientName: 'Alice Uwase',
      telecomProviderId: '63510',
      isWithdraw: true,
    },
  });

  assert.deepEqual(routedKinds, ['withdraw']);
  assert.equal(row.status, 'PROCESSING');
  assert.equal(row.mtnRef, 'xtr-ref-1');
  assert.equal(queuedPolls[0][0], 'check-payout-status');
  assert.deepEqual(queuedPolls[0][1], {
    jobId: row.id,
    batchId: 'withdrawal-batch-id',
    attempt: 0,
  });
});

test('WDR_INIT derives the wallet network from the recipient phone number', async () => {
  const queued = [];
  const prisma = {
    disbursementBatch: { findUnique: async () => null },
    $transaction: async (fn) =>
      fn({
        disbursementBatch: {
          create: async ({ data }) => ({ id: 'batch-1', status: data.status, ...data }),
        },
        disbursementJob: {
          create: async ({ data }) => ({ id: 'job-1', status: data.status, ...data }),
        },
      }),
  };
  const service = new DisbursementService(
    prisma,
    { assertProviderConfigured: async () => 'xentry' },
    { add: async (name, payload) => queued.push({ name, payload }) },
  );

  const result = await service.initiateWithdraw('tenant-id', {
    idempotencyKey: 'withdrawal-airtel',
    userPseudoId: 'user-1',
    phone: '+250731234567',
    amount: 500,
    name: 'Alice Uwase',
  });

  assert.equal(result.telecomProviderId, '63514');
  assert.equal(queued[0].payload.telecomProviderId, '63514');
  assert.equal(queued[0].payload.isWithdraw, true);
});

test('Xentry withdrawal rejects a missing registered recipient name before it is queued', async () => {
  const service = new DisbursementService(
    {
      disbursementBatch: {
        findUnique: async () => null,
      },
    },
    {
      assertProviderConfigured: async () => 'xentry',
    },
    { add: async () => undefined },
  );

  await assert.rejects(
    () => service.initiateWithdraw('tenant-id', {
      idempotencyKey: 'withdrawal-without-name',
      userPseudoId: 'user-1',
      phone: '0781111111',
      amount: 5000,
    }),
    /name is required for Xentry withdrawals/,
  );
});

test('name mismatch at initiation is retried once with the registered wallet name', async () => {
  const { row, prisma } = createJobStore({ status: 'QUEUED', mtnRef: null });
  const queuedJobs = [];
  const webhookCalls = [];
  const retryService = new NameMismatchRetryService(prisma, {
    add: async (name, payload) => queuedJobs.push({ name, payload }),
  });
  const processor = new DisbursementProcessor(
    prisma,
    {
      transfer: async () => {
        // Production shape: XentriPay rejects the payout while initiating.
        throw new Error('XentryPay transfer failed: Correct Registered name is : Alice UWASE');
      },
    },
    {},
    { dispatchBatchWebhook: async (batchId) => webhookCalls.push(batchId) },
    { add: async () => undefined },
    retryService,
  );

  await processor.process({
    name: 'process-transfer',
    data: {
      jobId: row.id,
      batchId: row.batchId,
      tenantId: 'tenant-id',
      userPseudoId: 'user-1',
      phone: row.phone,
      amount: row.amount,
      jobType: 'PAYOUT',
      recipientName: 'Alice Uwase',
      telecomProviderId: '63510',
      isWithdraw: true,
      nameRetryCount: 0,
    },
  });

  assert.equal(row.status, 'QUEUED');
  assert.equal(row.nameRetryCount, 1);
  assert.equal(row.recipientName, 'Alice UWASE');
  assert.equal(row.validatedRecipientName, 'Alice UWASE');
  assert.equal(row.failReason, null);
  assert.equal(queuedJobs.length, 1);
  assert.equal(queuedJobs[0].name, 'process-transfer');
  assert.equal(queuedJobs[0].payload.recipientName, 'Alice UWASE');
  assert.equal(queuedJobs[0].payload.nameRetryCount, 1);
  assert.deepEqual(webhookCalls, [], 'a retried job is not terminal, so no tenant webhook');
});

test('a second name mismatch is terminal and exposes the validated name', async () => {
  const { row, prisma } = createJobStore({ nameRetryCount: 1, recipientName: 'Alice UWASE' });
  const webhookCalls = [];
  const queuedJobs = [];
  const retryService = new NameMismatchRetryService(prisma, {
    add: async (name, payload) => queuedJobs.push({ name, payload }),
  });
  const processor = new DisbursementProcessor(
    prisma,
    {},
    {
      checkPayoutStatus: async (customerReference) => {
        assert.equal(customerReference, `${row.id}-r1`);
        return {
          status: 'REJECTED',
          internalRef: 'xtr-ref-2',
          statusMessage: 'Correct Registered name is : Alice UWASE',
          validatedAccountName: 'Alice UWASE',
        };
      },
    },
    { dispatchBatchWebhook: async (batchId) => webhookCalls.push(batchId) },
    { add: async () => undefined },
    retryService,
  );

  await processor.process({
    name: 'check-payout-status',
    data: { jobId: row.id, batchId: 'withdrawal-batch-id', attempt: 0 },
  });

  assert.equal(queuedJobs.length, 0, 'no third attempt is created');
  assert.equal(row.status, 'FAILED');
  assert.equal(row.validatedRecipientName, 'Alice UWASE');
  assert.match(row.failReason, /XentriPay: payout rejected/);
  assert.deepEqual(webhookCalls, ['withdrawal-batch-id']);
});

test('unrelated provider failures are not retried and stay terminal', async () => {
  const { row, prisma } = createJobStore({ status: 'QUEUED', mtnRef: null });
  const queuedJobs = [];
  const webhookCalls = [];
  const retryService = new NameMismatchRetryService(prisma, {
    add: async (name, payload) => queuedJobs.push({ name, payload }),
  });
  const processor = new DisbursementProcessor(
    prisma,
    { transfer: async () => { throw new Error('Insufficient wallet balance.'); } },
    {},
    { dispatchBatchWebhook: async (batchId) => webhookCalls.push(batchId) },
    { add: async () => undefined },
    retryService,
  );

  await processor.process({
    name: 'process-transfer',
    data: {
      jobId: row.id,
      batchId: row.batchId,
      tenantId: 'tenant-id',
      userPseudoId: 'user-1',
      phone: row.phone,
      amount: row.amount,
      jobType: 'PAYOUT',
      recipientName: 'Alice Uwase',
      telecomProviderId: '63510',
      isWithdraw: true,
      nameRetryCount: 0,
    },
  });

  assert.equal(queuedJobs.length, 0);
  assert.equal(row.status, 'FAILED');
  assert.equal(row.failReason, 'Insufficient wallet balance.');
  assert.equal(row.validatedRecipientName, null);
  assert.deepEqual(webhookCalls, ['withdrawal-batch-id']);
});

test('each payout attempt gets its own XentriPay customer reference', () => {
  const jobId = '5d1c8749-f57c-499a-a761-9412e7dccde3';
  assert.equal(buildCustomerRef(jobId, 0), jobId);
  assert.equal(buildCustomerRef(jobId, 1), `${jobId}-r1`);
  assert.equal(parseJobIdFromCustomerRef(`${jobId}-r1`), jobId);
  assert.equal(parseJobIdFromCustomerRef(jobId), jobId);
});
