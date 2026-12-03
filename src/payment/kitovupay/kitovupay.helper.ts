import { Injectable } from '@nestjs/common';
import { createHmac } from 'crypto';
import { KitovuPayConfigService } from './kitovupay-config.service';

export type KitovuPayStatus = {
  reference_id?: string;
  status: string;
  reason?: string | null;
};

export class KitovuPayHttpError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
    this.name = 'KitovuPayHttpError';
  }
}

@Injectable()
export class KitovuPayHelper {
  constructor(private readonly configService: KitovuPayConfigService) {}

  async initiateDisbursement(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request('POST', '/merchant-transaction/merchant/disbursement/mobile_money', body) as Promise<Record<string, unknown>>;
  }

  async initiateCollection(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request('POST', '/merchant-transaction/merchant/collection/mobile_money', body) as Promise<Record<string, unknown>>;
  }

  async checkStatus(externalId: string): Promise<KitovuPayStatus> {
    return this.request(
      'GET',
      `/merchant-transaction/payment/${encodeURIComponent(externalId)}`,
    ) as Promise<KitovuPayStatus>;
  }

  private async request(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<unknown> {
    const config = await this.configService.get();
    if (!config.apiKey || !config.apiSecret) {
      throw new Error('KitovuPay API key or secret is not configured.');
    }

    const headers: Record<string, string> = { 'x-api-key': config.apiKey };
    let serializedBody: string | undefined;
    if (method === 'POST') {
      if (!body) throw new Error('KitovuPay POST request body is required.');
      serializedBody = JSON.stringify(body);
      const timestamp = Date.now().toString();
      const signingPayload = JSON.stringify({ method, path, body });
      const signature = createHmac('sha256', config.apiSecret).update(signingPayload, 'utf8').digest('hex');
      headers['Content-Type'] = 'application/json';
      headers['x-api-timestamp'] = timestamp;
      headers['x-api-signature'] = signature;
    }

    const response = await fetch(`${config.baseUrl}${path}`, {
      method,
      headers,
      body: serializedBody,
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`KitovuPay returned invalid JSON (HTTP ${response.status}).`);
    }
    if (!response.ok) {
      const error = parsed as { message?: string; error?: string; details?: string };
      throw new KitovuPayHttpError(
        `KitovuPay HTTP ${response.status}: ${error.message || error.details || error.error || 'request failed'}`,
        response.status,
      );
    }
    return parsed;
  }
}
