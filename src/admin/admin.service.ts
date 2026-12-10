import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { Prisma, TenantStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ProviderRoutingService, ProviderRoutingCode } from '../payment/provider-routing.service';
import { MtnPayConfigService, MtnSettingsInput, MtnSettingsView } from '../payment/mtn/mtn-config.service';
import { XentryPayConfigService, XentrySettingsView } from '../payment/xentry-pay/xentry-pay-config.service';
import { KitovuPayConfigService, KitovuPaySettings } from '../payment/kitovupay/kitovupay-config.service';
import { KitovuPayHelper, KitovuPayHttpError } from '../payment/kitovupay/kitovupay.helper';

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly providerRoutingService: ProviderRoutingService,
    private readonly xentryPayConfigService: XentryPayConfigService,
    private readonly mtnPayConfigService: MtnPayConfigService,
    private readonly kitovuPayConfigService: KitovuPayConfigService,
    private readonly kitovuPayHelper: KitovuPayHelper,
  ) {}

  /** Guards against a double-submitted transfer: KitovuPay's wallet transfer
   * endpoint takes no idempotency key, so two concurrent calls would move the
   * money twice. */
  private walletTransferInFlight = false;

  async registerTenant(
    adminId: string,
    payload: { name: string; email: string; webhookUrl?: string; status?: string },
  ) {
    const status = this.normalizeTenantStatus(payload.status);

    try {
      const tenant = await this.prisma.tenantApp.create({
        data: {
          name: payload.name,
          email: payload.email,
          webhookUrl: payload.webhookUrl,
          status,
        },
      });

      await this.logAction(adminId, {
        action: 'REGISTERED_TENANT',
        targetType: 'TenantApp',
        targetId: tenant.id,
        note: `Registered tenant ${tenant.email}`,
      });

      return tenant;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002') {
          throw new BadRequestException('A tenant with this email already exists');
        }
      }
      throw error;
    }
  }

  async getTenantWithApiKeys(adminId: string, tenantId: string) {
    const tenant = await this.prisma.tenantApp.findUnique({
      where: { id: tenantId },
      include: {
        apiKeys: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            status: true,
            createdAt: true,
            revokedAt: true,
          },
        },
      },
    });

    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    await this.logAction(adminId, {
      action: 'VIEWED_TENANT',
      targetType: 'TenantApp',
      targetId: tenantId,
    });

    return tenant;
  }

  async listTenants(
    adminId: string,
    payload: { limit?: number; offset?: number; status?: string; q?: string },
  ) {
    const limit =
      typeof payload.limit === 'number' && Number.isInteger(payload.limit) && payload.limit > 0
        ? Math.min(payload.limit, 200)
        : 100;

    const offset =
      typeof payload.offset === 'number' && Number.isInteger(payload.offset) && payload.offset >= 0
        ? payload.offset
        : 0;

    const where: {
      status?: TenantStatus;
      OR?: Array<{ name?: { contains: string; mode: 'insensitive' }; email?: { contains: string; mode: 'insensitive' } }>;
    } = {};

    if (payload.status !== undefined) {
      where.status = this.normalizeTenantStatus(payload.status);
    }

    const query = payload.q?.trim();
    if (query) {
      where.OR = [
        { name: { contains: query, mode: 'insensitive' } },
        { email: { contains: query, mode: 'insensitive' } },
      ];
    }

    const [items, total] = await this.prisma.$transaction([
      this.prisma.tenantApp.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: offset,
        take: limit,
        include: {
          apiKeys: {
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              status: true,
              createdAt: true,
              revokedAt: true,
            },
          },
          batches: {
            select: {
              id: true,
              status: true,
              createdAt: true,
            },
          },
        },
      }),
      this.prisma.tenantApp.count({ where }),
    ]);

    await this.logAction(adminId, {
      action: 'LISTED_TENANTS',
      targetType: 'TenantApp',
      targetId: 'all',
      note: `limit=${limit}, offset=${offset}${where.status ? `, status=${where.status}` : ''}${query ? `, q=${query}` : ''}`,
    });

    return {
      total,
      limit,
      offset,
      items: items.map((tenant) => ({
        id: tenant.id,
        name: tenant.name,
        email: tenant.email,
        webhookUrl: tenant.webhookUrl,
        status: tenant.status,
        createdAt: tenant.createdAt,
        updatedAt: tenant.updatedAt,
        apiKeys: tenant.apiKeys,
        batchSummary: {
          total: tenant.batches.length,
          completed: tenant.batches.filter((batch) => batch.status === 'COMPLETED').length,
          partiallyFailed: tenant.batches.filter((batch) => batch.status === 'PARTIALLY_FAILED').length,
          processing: tenant.batches.filter((batch) => batch.status === 'PROCESSING').length,
        },
      })),
    };
  }

  async getDashboardStatistics(
    adminId: string,
    payload: { fromDate?: string; toDate?: string },
  ) {
    const range = this.resolveDateRange(payload, { defaultLastDays: 30 });
    const createdAtFilter: Prisma.DateTimeFilter = {
      gte: range.from,
      lte: range.to,
    };

    const [tenantTotal, tenantByStatus, batchAggregate, batchByStatus, jobByStatus, webhookByStatus] =
      await this.prisma.$transaction([
        this.prisma.tenantApp.count({ where: { createdAt: createdAtFilter } }),
        this.prisma.tenantApp.groupBy({
          by: ['status'],
          where: { createdAt: createdAtFilter },
          orderBy: { status: 'asc' },
          _count: { _all: true },
        }),
        this.prisma.disbursementBatch.aggregate({
          where: { createdAt: createdAtFilter },
          _count: { _all: true },
          _sum: { totalAmount: true, totalCharges: true },
        }),
        this.prisma.disbursementBatch.groupBy({
          by: ['status'],
          where: { createdAt: createdAtFilter },
          orderBy: { status: 'asc' },
          _count: { _all: true },
        }),
        this.prisma.disbursementJob.groupBy({
          by: ['status'],
          where: { batch: { createdAt: createdAtFilter } },
          orderBy: { status: 'asc' },
          _count: { _all: true },
          _sum: { amount: true },
        }),
        this.prisma.webhookLog.groupBy({
          by: ['status'],
          where: { createdAt: createdAtFilter },
          orderBy: { status: 'asc' },
          _count: { _all: true },
        }),
      ]);

    await this.logAction(adminId, {
      action: 'VIEWED_DASHBOARD_STATS',
      targetType: 'Dashboard',
      targetId: 'summary',
      note: `from=${range.from.toISOString()},to=${range.to.toISOString()}`,
    });

    return {
      range: {
        from: range.from.toISOString(),
        to: range.to.toISOString(),
      },
      tenants: {
        total: tenantTotal,
        byStatus: this.toCountMap(tenantByStatus),
      },
      batches: {
        total: batchAggregate._count._all,
        totalAmount: batchAggregate._sum.totalAmount ?? 0,
        totalCharges: batchAggregate._sum.totalCharges ?? 0,
        byStatus: this.toCountMap(batchByStatus),
      },
      jobs: {
        byStatus: jobByStatus.reduce<Record<string, { count: number; totalAmount: number }>>(
          (acc, row) => {
            acc[row.status] = {
              count: this.extractCountAll(row),
              totalAmount: this.extractSumNumber(row, 'amount'),
            };
            return acc;
          },
          {},
        ),
      },
      webhooks: {
        byStatus: this.toCountMap(webhookByStatus),
      },
    };
  }

  async getReportsWithDateFilter(
    adminId: string,
    payload: { fromDate?: string; toDate?: string },
  ) {
    const range = this.resolveDateRange(payload, { allTime: true });
    const createdAtFilter: Prisma.DateTimeFilter = {
      gte: range.from,
      lte: range.to,
    };

    const [batches, jobs, webhookLogs, topTenantRows] = await this.prisma.$transaction([
      this.prisma.disbursementBatch.findMany({
        where: { createdAt: createdAtFilter },
        select: {
          id: true,
          tenantId: true,
          createdAt: true,
          status: true,
          totalAmount: true,
          totalCharges: true,
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.disbursementJob.findMany({
        where: { batch: { createdAt: createdAtFilter } },
        select: {
          createdAt: true,
          status: true,
          amount: true,
        },
      }),
      this.prisma.webhookLog.findMany({
        where: { createdAt: createdAtFilter },
        select: {
          createdAt: true,
          status: true,
        },
      }),
      this.prisma.disbursementBatch.groupBy({
        by: ['tenantId'],
        where: { createdAt: createdAtFilter },
        _count: { _all: true },
        _sum: { totalAmount: true, totalCharges: true },
        orderBy: { _sum: { totalAmount: 'desc' } },
        take: 10,
      }),
    ]);

    const tenantIds = topTenantRows.map((row) => row.tenantId);
    const tenantMap = new Map<string, { id: string; name: string; email: string }>();
    if (tenantIds.length) {
      const tenants = await this.prisma.tenantApp.findMany({
        where: { id: { in: tenantIds } },
        select: { id: true, name: true, email: true },
      });
      for (const tenant of tenants) {
        tenantMap.set(tenant.id, tenant);
      }
    }

    const daily = new Map<
      string,
      {
        batches: number;
        batchAmount: number;
        batchCharges: number;
        successfulJobs: number;
        failedJobs: number;
        webhooksSuccess: number;
        webhooksFailed: number;
      }
    >();

    const ensureDaily = (date: string) => {
      if (!daily.has(date)) {
        daily.set(date, {
          batches: 0,
          batchAmount: 0,
          batchCharges: 0,
          successfulJobs: 0,
          failedJobs: 0,
          webhooksSuccess: 0,
          webhooksFailed: 0,
        });
      }

      return daily.get(date)!;
    };

    for (const batch of batches) {
      const date = this.toIsoDate(batch.createdAt);
      const row = ensureDaily(date);
      row.batches += 1;
      row.batchAmount += batch.totalAmount;
      row.batchCharges += batch.totalCharges;
    }

    for (const job of jobs) {
      const date = this.toIsoDate(job.createdAt);
      const row = ensureDaily(date);
      if (job.status === 'SUCCESS') {
        row.successfulJobs += 1;
      } else if (job.status === 'FAILED') {
        row.failedJobs += 1;
      }
    }

    for (const webhook of webhookLogs) {
      const date = this.toIsoDate(webhook.createdAt);
      const row = ensureDaily(date);
      if (webhook.status === 'SUCCESS') {
        row.webhooksSuccess += 1;
      }
      if (webhook.status === 'FAILED') {
        row.webhooksFailed += 1;
      }
    }

    await this.logAction(adminId, {
      action: 'VIEWED_REPORTS',
      targetType: 'Report',
      targetId: 'date-range',
      note: `from=${range.from.toISOString()},to=${range.to.toISOString()}`,
    });

    return {
      range: {
        from: range.from.toISOString(),
        to: range.to.toISOString(),
      },
      summary: {
        totalBatches: batches.length,
        totalJobs: jobs.length,
        totalWebhooks: webhookLogs.length,
        totalAmount: batches.reduce((sum, batch) => sum + batch.totalAmount, 0),
        totalCharges: batches.reduce((sum, batch) => sum + batch.totalCharges, 0),
      },
      topTenants: topTenantRows.map((row) => ({
        tenantId: row.tenantId,
        name: tenantMap.get(row.tenantId)?.name ?? 'Unknown tenant',
        email: tenantMap.get(row.tenantId)?.email ?? null,
        batchCount: this.extractCountAll(row),
        totalAmount: this.extractSumNumber(row, 'totalAmount'),
        totalCharges: this.extractSumNumber(row, 'totalCharges'),
      })),
      daily: Array.from(daily.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([date, row]) => ({ date, ...row })),
    };
  }

  async updateTenant(
    adminId: string,
    tenantId: string,
    payload: { name?: string; email?: string; webhookUrl?: string | null; status?: string },
  ) {
    const tenant = await this.prisma.tenantApp.findUnique({ where: { id: tenantId } });
    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    const data: {
      name?: string;
      email?: string;
      webhookUrl?: string | null;
      status?: TenantStatus;
    } = {};

    if (payload.name !== undefined) {
      data.name = payload.name;
    }
    if (payload.email !== undefined) {
      data.email = payload.email;
    }
    if (payload.webhookUrl !== undefined) {
      data.webhookUrl = payload.webhookUrl;
    }
    if (payload.status !== undefined) {
      data.status = this.normalizeTenantStatus(payload.status);
    }

    if (!Object.keys(data).length) {
      throw new BadRequestException('No fields provided for update');
    }

    const updated = await this.prisma.tenantApp.update({
      where: { id: tenantId },
      data,
    });

    await this.logAction(adminId, {
      action: 'UPDATED_TENANT',
      targetType: 'TenantApp',
      targetId: tenantId,
    });

    return updated;
  }

  async approveTenant(adminId: string, tenantId: string) {
    const tenant = await this.prisma.tenantApp.findUnique({ where: { id: tenantId } });
    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    const updated = await this.prisma.tenantApp.update({
      where: { id: tenantId },
      data: { status: 'ACTIVE' },
    });

    await this.logAction(adminId, {
      action: 'APPROVED_TENANT',
      targetType: 'TenantApp',
      targetId: tenantId,
    });

    return updated;
  }

  async suspendTenant(adminId: string, tenantId: string, reason?: string) {
    const tenant = await this.prisma.tenantApp.findUnique({ where: { id: tenantId } });
    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    if (tenant.status !== 'ACTIVE') {
      throw new BadRequestException('Only ACTIVE tenants can be suspended');
    }

    const updated = await this.prisma.tenantApp.update({
      where: { id: tenantId },
      data: { status: 'SUSPENDED' },
    });

    await this.logAction(adminId, {
      action: 'SUSPENDED_TENANT',
      targetType: 'TenantApp',
      targetId: tenantId,
      note: reason,
    });

    return updated;
  }

  async revokeTenant(adminId: string, tenantId: string, reason?: string) {
    const tenant = await this.prisma.tenantApp.findUnique({ where: { id: tenantId } });
    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    const updated = await this.prisma.tenantApp.update({
      where: { id: tenantId },
      data: { status: 'REVOKED' },
    });

    await this.logAction(adminId, {
      action: 'REVOKED_TENANT',
      targetType: 'TenantApp',
      targetId: tenantId,
      note: reason,
    });

    return updated;
  }

  async generateApiKey(adminId: string, tenantId: string) {
    const tenant = await this.prisma.tenantApp.findUnique({ where: { id: tenantId } });
    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    if (tenant.status !== 'ACTIVE') {
      throw new BadRequestException('Tenant must be ACTIVE to generate an API key');
    }

    const rawKey = this.createRawApiKey();
    const hashedKey = this.hashKey(rawKey);

    const apiKey = await this.prisma.apiKey.create({
      data: {
        tenantId,
        key: hashedKey,
        status: 'ACTIVE',
      },
    });

    await this.logAction(adminId, {
      action: 'GENERATED_API_KEY',
      targetType: 'ApiKey',
      targetId: apiKey.id,
      note: `Generated API key for tenant ${tenantId}`,
    });

    return {
      apiKeyId: apiKey.id,
      tenantId,
      rawApiKey: rawKey,
      createdAt: apiKey.createdAt,
    };
  }

  async revokeApiKey(adminId: string, apiKeyId: string, reason?: string) {
    const apiKey = await this.prisma.apiKey.findUnique({ where: { id: apiKeyId } });
    if (!apiKey) {
      throw new NotFoundException('API key not found');
    }

    if (apiKey.status === 'REVOKED') {
      throw new BadRequestException('API key already revoked');
    }

    const updated = await this.prisma.apiKey.update({
      where: { id: apiKeyId },
      data: {
        status: 'REVOKED',
        revokedAt: new Date(),
      },
    });

    await this.logAction(adminId, {
      action: 'REVOKED_API_KEY',
      targetType: 'ApiKey',
      targetId: apiKeyId,
      note: reason,
    });

    return updated;
  }

  async regenerateApiKey(adminId: string, tenantId: string, reason?: string) {
    const tenant = await this.prisma.tenantApp.findUnique({ where: { id: tenantId } });
    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    if (tenant.status !== 'ACTIVE') {
      throw new BadRequestException('Tenant must be ACTIVE to regenerate API key');
    }

    await this.prisma.apiKey.updateMany({
      where: {
        tenantId,
        status: 'ACTIVE',
      },
      data: {
        status: 'REVOKED',
        revokedAt: new Date(),
      },
    });

    const generated = await this.generateApiKey(adminId, tenantId);

    await this.logAction(adminId, {
      action: 'REGENERATED_API_KEY',
      targetType: 'TenantApp',
      targetId: tenantId,
      note: reason,
    });

    return generated;
  }

  async listTenantBatches(
    adminId: string,
    payload: { tenantId: string; limit?: number; offset?: number },
  ) {
    const tenant = await this.prisma.tenantApp.findUnique({ where: { id: payload.tenantId } });
    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    const limit =
      typeof payload.limit === 'number' && Number.isInteger(payload.limit) && payload.limit > 0
        ? Math.min(payload.limit, 200)
        : 50;

    const offset =
      typeof payload.offset === 'number' && Number.isInteger(payload.offset) && payload.offset >= 0
        ? payload.offset
        : 0;

    const [items, total] = await this.prisma.$transaction([
      this.prisma.disbursementBatch.findMany({
        where: { tenantId: payload.tenantId },
        orderBy: { createdAt: 'desc' },
        skip: offset,
        take: limit,
        include: {
          jobs: {
            select: {
              status: true,
            },
          },
        },
      }),
      this.prisma.disbursementBatch.count({ where: { tenantId: payload.tenantId } }),
    ]);

    await this.logAction(adminId, {
      action: 'LISTED_TENANT_BATCHES',
      targetType: 'DisbursementBatch',
      targetId: payload.tenantId,
      note: `limit=${limit}, offset=${offset}`,
    });

    return {
      total,
      limit,
      offset,
      items: items.map((batch) => ({
        batchId: batch.id,
        status: batch.status,
        provider: batch.provider,
        totalAmount: batch.totalAmount,
        totalCharges: batch.totalCharges,
        senderPhone: batch.senderPhone,
        chargeReceiver: batch.chargeReceiver,
        jobCount: batch.jobs.length,
        successCount: batch.jobs.filter((job) => job.status === 'SUCCESS').length,
        createdAt: batch.createdAt,
        updatedAt: batch.updatedAt,
      })),
    };
  }

  private normalizeTenantStatus(status?: string): TenantStatus {
    if (!status) {
      return 'PENDING';
    }

    const normalized = status.trim().toUpperCase();

    // Allow admin UX aliases.
    if (normalized === 'APPROVE' || normalized === 'APPROVED') {
      return 'ACTIVE';
    }

    const valid = ['PENDING', 'ACTIVE', 'SUSPENDED', 'REVOKED'];
    if (!valid.includes(normalized)) {
      throw new BadRequestException(
        `Invalid status. Expected one of: ${valid.join(', ')}`,
      );
    }

    return normalized as TenantStatus;
  }

  private resolveDateRange(
    payload: { fromDate?: string; toDate?: string },
    options: { requireExplicit?: boolean; defaultLastDays?: number; allTime?: boolean } = {},
  ) {
    const { requireExplicit = false, defaultLastDays = 30, allTime = false } = options;
    const fromRaw = payload.fromDate?.trim();
    const toRaw = payload.toDate?.trim();

    if (requireExplicit && (!fromRaw || !toRaw)) {
      throw new BadRequestException('fromDate and toDate are required');
    }

    const to = toRaw ? new Date(toRaw) : new Date();
    const from = fromRaw
      ? new Date(fromRaw)
      : allTime
        ? new Date(0)
        : new Date(to.getTime() - defaultLastDays * 24 * 60 * 60 * 1000);

    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      throw new BadRequestException('Invalid date format. Use ISO date-time strings');
    }

    if (from > to) {
      throw new BadRequestException('fromDate must be less than or equal to toDate');
    }

    return { from, to };
  }

  private toIsoDate(value: Date): string {
    return value.toISOString().slice(0, 10);
  }

  private toCountMap<T extends { status: string; _count?: unknown }>(
    rows: T[],
  ) {
    return rows.reduce<Record<string, number>>((acc, row) => {
      acc[row.status] = this.extractCountAll(row);
      return acc;
    }, {});
  }

  private extractCountAll(row: { _count?: unknown }): number {
    if (!row || row._count === undefined || row._count === true || row._count === false) {
      return 0;
    }

    const countValue = (row._count as Record<string, unknown>)._all;
    return typeof countValue === 'number' ? countValue : 0;
  }

  private extractSumNumber(
    row: { _sum?: unknown },
    field: string,
  ): number {
    if (!row || row._sum === undefined || row._sum === true || row._sum === false) {
      return 0;
    }

    const value = (row._sum as Record<string, unknown>)[field];
    return typeof value === 'number' ? value : 0;
  }

  async getProviderRouting(adminId: string) {
    const routing = await this.providerRoutingService.get();

    await this.logAction(adminId, {
      action: 'LISTED_PROVIDER_ROUTING',
      targetType: 'PaymentRoutingConfig',
      targetId: 'main',
      note: `default=${routing.default ?? '(unset)'}, collection=${routing.collection ?? '(default)'}, disbursement=${routing.disbursement ?? '(default)'}, withdraw=${routing.withdraw ?? '(default)'}`,
    });

    return routing;
  }

  async setProviderRouting(
    adminId: string,
    payload: { default?: unknown; collection?: unknown; disbursement?: unknown; withdraw?: unknown },
  ) {
    const codes = ProviderRoutingService.codes;

    const normalize = (
      value: unknown,
      field: string,
      required: boolean,
    ): ProviderRoutingCode | null | undefined => {
      if (value === undefined && !required) {
        return undefined;
      }

      if (value === null && !required) {
        return null;
      }

      if (typeof value !== 'string' || !codes.includes(value as ProviderRoutingCode)) {
        throw new BadRequestException(
          required
            ? `${field} provider is required and must be one of: ${codes.join(', ')}`
            : `${field} provider must be one of: ${codes.join(', ')}`,
        );
      }

      return value as ProviderRoutingCode;
    };

    const defaultCode = normalize(payload.default, 'default', true) as ProviderRoutingCode;
    const collection = normalize(payload.collection, 'collection', false);
    const disbursement = normalize(payload.disbursement, 'disbursement', false);
    const withdraw = normalize(payload.withdraw, 'withdraw', false);

    const result = await this.providerRoutingService.upsert({
      default: defaultCode,
      collection: collection ?? null,
      disbursement: disbursement ?? null,
      withdraw: withdraw ?? null,
    });

    await this.logAction(adminId, {
      action: 'SET_PROVIDER_ROUTING',
      targetType: 'PaymentRoutingConfig',
      targetId: 'main',
      note: `default=${result.default ?? '(unset)'}, collection=${result.collection ?? '(default)'}, disbursement=${result.disbursement ?? '(default)'}, withdraw=${result.withdraw ?? '(default)'}`,
    });

    return result;
  }

  async getXentryPayConfig(adminId: string): Promise<XentrySettingsView> {
    const config = await this.xentryPayConfigService.get();

    await this.logAction(adminId, {
      action: 'LISTED_XENTRY_PAY_CONFIG',
      targetType: 'XentryPayConfig',
      targetId: 'main',
      note: `baseUrl=${config.baseUrl}`,
    });

    return { ...config, apiKey: this.maskSecret(config.apiKey), webhookSecret: this.maskSecret(config.webhookSecret) };
  }

  async setXentryPayConfig(
    adminId: string,
    payload: { baseUrl?: unknown; apiKey?: unknown; webhookSecret?: unknown },
  ): Promise<XentrySettingsView> {
    const optionalString = (value: unknown, field: string): string | undefined => {
      if (value === undefined) {
        return undefined;
      }

      if (typeof value !== 'string') {
        throw new BadRequestException(`${field} must be a string`);
      }

      return value;
    };

    const result = await this.xentryPayConfigService.upsert({
      baseUrl: optionalString(payload.baseUrl, 'baseUrl'),
      apiKey: this.unlessMasked(optionalString(payload.apiKey, 'apiKey')),
      webhookSecret: this.unlessMasked(optionalString(payload.webhookSecret, 'webhookSecret')),
    });

    const mask = (value: string) => (value ? `***${value.slice(-4)}` : '(unset)');
    await this.logAction(adminId, {
      action: 'SET_XENTRY_PAY_CONFIG',
      targetType: 'XentryPayConfig',
      targetId: 'main',
      note: `baseUrl=${result.baseUrl}, apiKey=${mask(result.apiKey)}, webhookSecret=${mask(result.webhookSecret)}`,
    });

    return { ...result, apiKey: this.maskSecret(result.apiKey), webhookSecret: this.maskSecret(result.webhookSecret) };
  }

  async getMtnPayConfig(adminId: string): Promise<MtnSettingsView> {
    const config = await this.mtnPayConfigService.get();

    await this.logAction(adminId, {
      action: 'LISTED_MTN_PAY_CONFIG',
      targetType: 'MtnPayConfig',
      targetId: 'main',
      note: `baseUrl=${config.baseUrl || '(unset)'}, environment=${config.environment}`,
    });

    return this.maskMtn(config);
  }

  async setMtnPayConfig(adminId: string, payload: MtnSettingsInput): Promise<MtnSettingsView> {
    if (payload.environment && !['sandbox', 'production'].includes(payload.environment)) {
      throw new BadRequestException('environment must be one of: sandbox, production');
    }

    const result = await this.mtnPayConfigService.upsert({
      ...payload,
      subscriptionKey: this.unlessMasked(payload.subscriptionKey),
      apiUser: this.unlessMasked(payload.apiUser),
      apiKey: this.unlessMasked(payload.apiKey),
    });

    const mask = (value: string) => (value ? `***${value.slice(-4)}` : '(unset)');
    await this.logAction(adminId, {
      action: 'SET_MTN_PAY_CONFIG',
      targetType: 'MtnPayConfig',
      targetId: 'main',
      note: [
        `baseUrl=${result.baseUrl || '(unset)'}`,
        `environment=${result.environment}`,
        `subscriptionKey=${mask(result.subscriptionKey)}`,
        `apiUser=${mask(result.apiUser)}`,
        `apiKey=${mask(result.apiKey)}`,
      ].join(', '),
    });

    return this.maskMtn(result);
  }

  async getKitovuPayConfig(adminId: string): Promise<KitovuPaySettings> {
    const config = await this.kitovuPayConfigService.get();
    await this.logAction(adminId, {
      action: 'LISTED_KITOVUPAY_CONFIG',
      targetType: 'KitovuPayConfig',
      targetId: 'main',
      note: `baseUrl=${config.baseUrl}, callbackUrl=${config.callbackUrl || '(unset)'}`,
    });
    return { ...config, apiKey: this.maskSecret(config.apiKey), apiSecret: this.maskSecret(config.apiSecret) };
  }

  async setKitovuPayConfig(
    adminId: string,
    payload: {
      baseUrl?: unknown;
      apiKey?: unknown;
      apiSecret?: unknown;
      callbackUrl?: unknown;
      collectionWalletId?: unknown;
      disbursementWalletId?: unknown;
      merchantId?: unknown;
    },
  ): Promise<KitovuPaySettings> {
    const optionalString = (value: unknown, field: string): string | undefined => {
      if (value === undefined) return undefined;
      if (typeof value !== 'string') throw new BadRequestException(`${field} must be a string`);
      return value;
    };
    const result = await this.kitovuPayConfigService.upsert({
      baseUrl: optionalString(payload.baseUrl, 'baseUrl'),
      apiKey: this.unlessMasked(optionalString(payload.apiKey, 'apiKey')),
      apiSecret: this.unlessMasked(optionalString(payload.apiSecret, 'apiSecret')),
      callbackUrl: optionalString(payload.callbackUrl, 'callbackUrl'),
      collectionWalletId: optionalString(payload.collectionWalletId, 'collectionWalletId'),
      disbursementWalletId: optionalString(payload.disbursementWalletId, 'disbursementWalletId'),
      merchantId: optionalString(payload.merchantId, 'merchantId'),
    });
    const mask = (value: string) => value ? `***${value.slice(-4)}` : '(unset)';
    await this.logAction(adminId, {
      action: 'SET_KITOVUPAY_CONFIG',
      targetType: 'KitovuPayConfig',
      targetId: 'main',
      note: `baseUrl=${result.baseUrl}, callbackUrl=${result.callbackUrl || '(unset)'}, apiKey=${mask(result.apiKey)}, apiSecret=${mask(result.apiSecret)}, collectionWalletId=${result.collectionWalletId || '(unset)'}, disbursementWalletId=${result.disbursementWalletId || '(unset)'}, merchantId=${result.merchantId || '(unset)'}`,
    });
    return { ...result, apiKey: this.maskSecret(result.apiKey), apiSecret: this.maskSecret(result.apiSecret) };
  }

  /**
   * Moves available balance from the KitovuPay COLLECTION wallet to the
   * DISBURSEMENT wallet (the only route this service supports). Wallet IDs
   * come from the stored KitovuPay settings, never from the request.
   */
  async transferKitovuCollectionToDisbursement(
    adminId: string,
    payload: { amount?: unknown; narration?: unknown },
  ) {
    const amount = typeof payload.amount === 'string' && payload.amount.trim() !== ''
      ? Number(payload.amount)
      : payload.amount;
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) {
      throw new BadRequestException('amount must be a positive whole number (RWF).');
    }
    if (payload.narration !== undefined && typeof payload.narration !== 'string') {
      throw new BadRequestException('narration must be a string');
    }
    const narration =
      (payload.narration as string | undefined)?.trim().slice(0, 255) ||
      'Transfer from collection to disbursement wallet';

    const config = await this.kitovuPayConfigService.get();
    if (!config.collectionWalletId || !config.disbursementWalletId) {
      throw new BadRequestException(
        'KitovuPay collectionWalletId and disbursementWalletId are not configured. Set them via ADM_SETKTV_1A2B.',
      );
    }

    if (this.walletTransferInFlight) {
      throw new BadRequestException('Another wallet transfer is in progress. Wait for it to finish before retrying.');
    }
    this.walletTransferInFlight = true;

    const route = `${config.collectionWalletId} -> ${config.disbursementWalletId}`;
    try {
      let response: {
        success?: boolean;
        message?: string;
        error?: string;
        details?: string;
        transactionId?: string;
        status?: string;
        data?: { transactionId?: string; status?: string };
        from_wallet_balance_before?: unknown;
        from_wallet_balance_after?: unknown;
        to_wallet_balance_before?: unknown;
        to_wallet_balance_after?: unknown;
      };
      try {
        response = (await this.kitovuPayHelper.walletFundsTransfer({
          from_wallet_id: config.collectionWalletId,
          to_wallet_id: config.disbursementWalletId,
          amount,
          narration,
        })) as typeof response;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // 4xx = KitovuPay refused the transfer, nothing moved. Anything else
        // (5xx, timeout, network) leaves the outcome unknown.
        const definite = error instanceof KitovuPayHttpError && error.statusCode >= 400 && error.statusCode < 500;
        await this.logAction(adminId, {
          action: definite ? 'KITOVUPAY_WALLET_TRANSFER_FAILED' : 'KITOVUPAY_WALLET_TRANSFER_UNKNOWN',
          targetType: 'KitovuPayWallet',
          targetId: config.collectionWalletId,
          note: `amount=${amount}, route=${route}, error=${message}`.slice(0, 1000),
        });
        if (definite) {
          throw new BadRequestException(`KitovuPay wallet transfer rejected: ${message}`);
        }
        throw new BadRequestException(
          `KitovuPay wallet transfer outcome is unknown (${message}). Check the wallet balances in the KitovuPay merchant portal before retrying.`,
        );
      }

      // KitovuPay's production response carries no transaction ID (only message,
      // amount and before/after balances); keep looking in case it adds one.
      const pickId = (source: unknown): string | null => {
        if (!source || typeof source !== 'object') return null;
        const record = source as Record<string, unknown>;
        for (const key of ['transactionId', 'transaction_id', 'reference_id', 'referenceId', 'reference', 'id', '_id']) {
          const value = record[key];
          if ((typeof value === 'string' && value.trim() !== '') || typeof value === 'number') return String(value);
        }
        return null;
      };
      const transactionId = pickId(response) ?? pickId(response.data);
      const status = (response.status ?? response.data?.status ?? (response.success ? 'completed' : 'failed')).toLowerCase();
      if (response.success === false || status === 'failed') {
        const reason = response.message || response.details || response.error || 'transfer failed';
        await this.logAction(adminId, {
          action: 'KITOVUPAY_WALLET_TRANSFER_FAILED',
          targetType: 'KitovuPayWallet',
          targetId: config.collectionWalletId,
          note: `amount=${amount}, route=${route}, error=${reason}`.slice(0, 1000),
        });
        throw new BadRequestException(`KitovuPay wallet transfer failed: ${reason}`);
      }

      await this.logAction(adminId, {
        action: 'KITOVUPAY_WALLET_TRANSFER',
        targetType: 'KitovuPayWallet',
        targetId: config.collectionWalletId,
        note: `amount=${amount}, route=${route}, transactionId=${transactionId ?? '(none)'}, status=${status}, narration=${narration}, response=${JSON.stringify(response)}`.slice(0, 2000),
      });

      return {
        route: 'COLLECTION_TO_DISBURSEMENT',
        fromWalletId: config.collectionWalletId,
        toWalletId: config.disbursementWalletId,
        amount,
        narration,
        transactionId,
        status,
        message: response.message ?? 'Wallet transfer completed successfully',
        balances: {
          collection: {
            before: this.toAmount(response.from_wallet_balance_before),
            after: this.toAmount(response.from_wallet_balance_after),
          },
          disbursement: {
            before: this.toAmount(response.to_wallet_balance_before),
            after: this.toAmount(response.to_wallet_balance_after),
          },
        },
      };
    } finally {
      this.walletTransferInFlight = false;
    }
  }

  /**
   * Point-in-time balances of the KitovuPay COLLECTION and DISBURSEMENT wallets.
   * Read-only. Each wallet is queried separately, so one failing does not hide
   * the other; a failed wallet comes back with `error` set and null figures.
   */
  async getKitovuWalletBalances(adminId: string, payload: { toDate?: unknown }) {
    let toDate: string;
    if (payload.toDate === undefined || payload.toDate === '') {
      // KitovuPay reports by calendar date; the business runs on Kigali time.
      toDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Kigali' }).format(new Date());
    } else if (
      typeof payload.toDate === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(payload.toDate) &&
      !Number.isNaN(Date.parse(`${payload.toDate}T00:00:00Z`))
    ) {
      toDate = payload.toDate;
    } else {
      throw new BadRequestException('toDate must be a date in YYYY-MM-DD format.');
    }

    const config = await this.kitovuPayConfigService.get();
    if (!config.merchantId) {
      throw new BadRequestException('KitovuPay merchantId is not configured. Set it via ADM_SETKTV_1A2B.');
    }
    if (!config.collectionWalletId || !config.disbursementWalletId) {
      throw new BadRequestException(
        'KitovuPay collectionWalletId and disbursementWalletId are not configured. Set them via ADM_SETKTV_1A2B.',
      );
    }

    const query = async (walletType: 'COLLECTION' | 'DISBURSEMENT', walletId: string) => {
      const empty = {
        walletId,
        available: null as number | null,
        current: null as number | null,
        pending: null as number | null,
        pendingSettlement: null as number | null,
        rejected: null as number | null,
      };
      try {
        const response = (await this.kitovuPayHelper.walletBalance({
          to_date: toDate,
          merchant_id: config.merchantId,
          wallet_type: walletType,
          wallet_id: walletId,
        })) as { success?: boolean; message?: string; details?: string; error?: string; data?: Record<string, unknown> };
        if (response.success === false || !response.data || typeof response.data !== 'object') {
          return { ...empty, error: response.message || response.details || response.error || 'No balance data returned' };
        }
        const data = response.data;
        return {
          walletId,
          available: this.toAmount(data.available_balance ?? data.total_available_balance),
          current: this.toAmount(data.current_balance),
          pending: this.toAmount(data.pending_balance),
          pendingSettlement: this.toAmount(data.pending_settlement_balance),
          rejected: this.toAmount(data.rejected_balance),
          error: null as string | null,
        };
      } catch (error) {
        return { ...empty, error: error instanceof Error ? error.message : String(error) };
      }
    };

    const [collection, disbursement] = await Promise.all([
      query('COLLECTION', config.collectionWalletId),
      query('DISBURSEMENT', config.disbursementWalletId),
    ]);

    await this.logAction(adminId, {
      action: 'CHECKED_KITOVUPAY_WALLET_BALANCES',
      targetType: 'KitovuPayWallet',
      targetId: 'main',
      note: `toDate=${toDate}, collection.available=${collection.available ?? collection.error}, disbursement.available=${disbursement.available ?? disbursement.error}`.slice(0, 1000),
    });

    return { toDate, currency: 'RWF', collection, disbursement };
  }

  /** Parses a KitovuPay amount (number or numeric string); null when absent. */
  private toAmount(value: unknown): number | null {
    const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
  }

  /** Secrets are never returned in full: `***` + last 4 characters. */
  private maskMtn(config: MtnSettingsView): MtnSettingsView {
    return {
      ...config,
      subscriptionKey: this.maskSecret(config.subscriptionKey),
      apiUser: this.maskSecret(config.apiUser),
      apiKey: this.maskSecret(config.apiKey),
    };
  }

  private maskSecret(value: string): string {
    return value ? `***${value.slice(-4)}` : '';
  }

  /** The dashboard may echo a masked value back on save; treat it as
   * "unchanged" so it never overwrites the real secret. */
  private unlessMasked(value: string | undefined): string | undefined {
    return value !== undefined && value.startsWith('***') ? undefined : value;
  }

  private createRawApiKey(): string {
    return `momo_${randomBytes(32).toString('hex')}`;
  }

  private hashKey(rawKey: string): string {
    return createHash('sha256').update(rawKey).digest('hex');
  }

  private async logAction(
    adminId: string,
    data: {
      action: string;
      targetType: string;
      targetId: string;
      note?: string;
    },
  ) {
    await this.prisma.adminAction.create({
      data: {
        adminId,
        action: data.action,
        targetType: data.targetType,
        targetId: data.targetId,
        note: data.note,
      },
    });
  }
}
