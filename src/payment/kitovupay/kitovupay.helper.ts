import { Injectable } from '@nestjs/common';
import { createHmac } from 'crypto';
import { KitovuPayConfigService } from './kitovupay-config.service';

export type KitovuPayStatus = {
  reference_id?: string;
  status: string;
  reason?: string | null;
};

/** KitovuPay's CloudFront firewall rejects non-browser user agents (Node's
 * default `node`, curl), so requests present a browser-style agent. Override
 * with KITOVUPAY_USER_AGENT if KitovuPay asks for a specific value. */
const KITOVUPAY_USER_AGENT =
  process.env.KITOVUPAY_USER_AGENT?.trim() ||
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

type KitovuPayVerification = {
  success?: boolean;
  account_name?: unknown;
  account_holder_name?: unknown;
  data?: {
    displayName?: unknown;
    account_name?: unknown;
    account_holder_name?: unknown;
    given_name?: unknown;
    family_name?: unknown;
  };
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

  /** Looks up the registered holder name of a mobile-money wallet. */
  async verifyMobileMoney(rail: 'mtn' | 'airtel', accountNumber: string): Promise<string | undefined> {
    const response = (await this.request('POST', '/merchant-transaction/number_verification', {
      payment_rail: rail,
      account_issuer: rail,
      account_number: accountNumber,
    })) as KitovuPayVerification;
    if (response.success === false) return undefined;
    const data = response.data ?? {};
    const joined = [data.given_name, data.family_name]
      .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
      .map((part) => part.trim())
      .join(' ');
    const name = [
      response.account_name,
      response.account_holder_name,
      data.displayName,
      data.account_name,
      data.account_holder_name,
      joined,
    ].find((value): value is string => typeof value === 'string' && value.trim() !== '');
    return name?.trim().replace(/\s+/g, ' ');
  }

  /** Moves available balance between two of the merchant's own wallet apps. */
  async walletFundsTransfer(body: {
    from_wallet_id: string;
    to_wallet_id: string;
    amount: number;
    narration: string;
  }): Promise<Record<string, unknown>> {
    return this.request(
      'POST',
      '/wallet-funds-transfer-transaction/merchant/wallet-funds-transfer',
      body,
    ) as Promise<Record<string, unknown>>;
  }

  /** Point-in-time balance report for one merchant wallet app. */
  async walletBalance(body: {
    to_date: string;
    merchant_id: string;
    wallet_type: 'COLLECTION' | 'DISBURSEMENT';
    wallet_id: string;
  }): Promise<Record<string, unknown>> {
    return this.request(
      'POST',
      '/merchant-transaction-report/ind-merchant-balance-toDatesMerchantAPI',
      body,
    ) as Promise<Record<string, unknown>>;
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

    const headers: Record<string, string> = {
      'x-api-key': config.apiKey,
      Accept: 'application/json',
      'User-Agent': KITOVUPAY_USER_AGENT,
    };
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
      // A non-JSON body below 5xx means we did not reach the KitovuPay API at all
      // (wrong baseUrl such as the marketing site, or a CDN/WAF block), so the
      // request cannot have been processed: report it as a definitive client error
      // so callers fail fast instead of polling for 24 hours. A 5xx non-JSON body
      // (gateway outage page) stays retryable because the outcome is unknown.
      const status = response.status >= 500 ? response.status : response.ok ? 422 : response.status;
      // Include a short plain-text excerpt so a CDN/WAF block page can be told
      // apart from an application error without shell access to the server.
      const excerpt = text
        .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);
      const servedBy = [response.headers.get('server'), response.headers.get('x-cache')].filter(Boolean).join(', ');
      throw new KitovuPayHttpError(
        `KitovuPay returned a non-JSON response (HTTP ${response.status}, ${response.headers.get('content-type') || 'unknown content-type'}${servedBy ? `, ${servedBy}` : ''}) for ${method} ${path} from ${config.baseUrl}: "${excerpt}". Check the KitovuPay baseUrl and that this server's IP is allowed.`,
        status,
      );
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
