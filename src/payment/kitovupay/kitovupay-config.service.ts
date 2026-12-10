import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

export type KitovuPaySettings = {
  baseUrl: string;
  apiKey: string;
  apiSecret: string;
  callbackUrl: string;
  collectionWalletId: string;
  disbursementWalletId: string;
  merchantId: string;
};

@Injectable()
export class KitovuPayConfigService {
  constructor(private readonly prisma: PrismaService) {}

  async get(): Promise<KitovuPaySettings> {
    const row = await this.prisma.kitovuPayConfig.findUnique({ where: { id: 'main' } });
    return {
      baseUrl: (row?.baseUrl ?? 'https://gateway.uat.kitovupay.com').replace(/\/+$/, ''),
      apiKey: row?.apiKey ?? '',
      apiSecret: row?.apiSecret ?? '',
      callbackUrl: row?.callbackUrl ?? '',
      collectionWalletId: row?.collectionWalletId ?? '',
      disbursementWalletId: row?.disbursementWalletId ?? '',
      merchantId: row?.merchantId ?? '',
    };
  }

  async isConfigured(): Promise<boolean> {
    const config = await this.get();
    if (!config.apiKey || !config.apiSecret || !config.callbackUrl) return false;
    try {
      return new URL(config.baseUrl).protocol === 'https:' && new URL(config.callbackUrl).protocol === 'https:';
    } catch {
      return false;
    }
  }

  async upsert(payload: Partial<KitovuPaySettings>): Promise<KitovuPaySettings> {
    const current = await this.get();
    const data = {
      baseUrl: (payload.baseUrl ?? current.baseUrl).trim().replace(/\/+$/, ''),
      apiKey: (payload.apiKey ?? current.apiKey).trim(),
      apiSecret: (payload.apiSecret ?? current.apiSecret).trim(),
      callbackUrl: (payload.callbackUrl ?? current.callbackUrl).trim(),
      collectionWalletId: (payload.collectionWalletId ?? current.collectionWalletId).trim(),
      disbursementWalletId: (payload.disbursementWalletId ?? current.disbursementWalletId).trim(),
      merchantId: (payload.merchantId ?? current.merchantId).trim(),
    };
    const isHttpsUrl = (value: string) => {
      try {
        return new URL(value).protocol === 'https:';
      } catch {
        return false;
      }
    };
    if (data.baseUrl && !isHttpsUrl(data.baseUrl)) {
      throw new BadRequestException('KitovuPay baseUrl must use HTTPS.');
    }
    if (data.callbackUrl && !isHttpsUrl(data.callbackUrl)) {
      throw new BadRequestException('KitovuPay callbackUrl must use HTTPS.');
    }
    for (const field of ['collectionWalletId', 'disbursementWalletId'] as const) {
      if (data[field] && !/^[A-Za-z0-9_-]+$/.test(data[field])) {
        throw new BadRequestException(`KitovuPay ${field} may only contain letters, digits, "-" and "_".`);
      }
    }
    if (data.merchantId && !/^[A-Za-z0-9]+$/.test(data.merchantId)) {
      throw new BadRequestException('KitovuPay merchantId may only contain letters and digits.');
    }
    if (
      data.collectionWalletId &&
      data.collectionWalletId === data.disbursementWalletId
    ) {
      throw new BadRequestException('KitovuPay collectionWalletId and disbursementWalletId must be different wallets.');
    }
    const row = await this.prisma.kitovuPayConfig.upsert({
      where: { id: 'main' },
      create: { id: 'main', ...data },
      update: data,
    });
    return {
      baseUrl: row.baseUrl,
      apiKey: row.apiKey,
      apiSecret: row.apiSecret,
      callbackUrl: row.callbackUrl,
      collectionWalletId: row.collectionWalletId,
      disbursementWalletId: row.disbursementWalletId,
      merchantId: row.merchantId,
    };
  }
}
