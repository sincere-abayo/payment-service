import { BadRequestException, Injectable } from '@nestjs/common';
import { MoneyMovementInput, MoneyMovementResult, PaymentProvider, PaymentProviderName } from '../payment-provider.types';
import { KitovuPayConfigService } from './kitovupay-config.service';
import { KitovuPayHelper, KitovuPayHttpError } from './kitovupay.helper';
import { resolveTelecomProviderId, TELECOM_PROVIDER_IDS } from '../telecom-provider';

type KitovuInitiationResponse = {
  success?: boolean;
  message?: string;
  error?: string;
  transactionId?: string;
  data?: { transactionId?: string; status?: string };
};

@Injectable()
export class KitovuPayProvider implements PaymentProvider {
  readonly name = PaymentProviderName.KITOVUPAY;

  constructor(
    private readonly helper: KitovuPayHelper,
    private readonly config: KitovuPayConfigService,
  ) {}

  async collect(input: MoneyMovementInput): Promise<MoneyMovementResult> {
    const settings = await this.config.get();
    if (!settings.callbackUrl) throw new Error('KitovuPay callbackUrl is not configured.');
    const rail = this.resolveRail(input.providerCode, input.phone);
    if (!/^\d{6}$/.test(input.providerExternalId ?? '')) {
      throw new Error('A unique six-digit KitovuPay collection externalId was not allocated.');
    }
    const externalId = input.providerExternalId!;
    // KitovuPay rejects symbols in the payer name/description (the MoMo prompt may not appear).
    const senderName = (input.customerName ?? '').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();
    if (!senderName) throw new BadRequestException('Customer name is required for KitovuPay collections.');

    const request = {
      amount: input.amount,
      payment_rail: rail,
      sender_account_issuer: rail,
      sender_account_name: senderName,
      sender_account_number: this.formatAccountNumber(rail, input.phone),
      description: `Payment ${externalId}`,
      callbackUrl: this.collectionCallbackUrl(settings.callbackUrl),
      externalId,
    };
    let response: KitovuInitiationResponse;
    try {
      response = await this.helper.initiateCollection(request) as KitovuInitiationResponse;
    } catch (initiationError) {
      const reconciled = await this.reconcile(externalId);
      if (reconciled) return reconciled;
      if (!(initiationError instanceof KitovuPayHttpError) || initiationError.statusCode >= 500) {
        return { referenceId: externalId, provider: this.name, pending: true };
      }
      throw initiationError;
    }

    if (response.success !== true) {
      const reconciled = await this.reconcile(externalId);
      if (reconciled) return reconciled;
      if (response.error === 'DUPLICATE_EXTERNAL_ID' || response.error === 'NETWORK_ERROR') {
        return { referenceId: externalId, provider: this.name, pending: true };
      }
      throw new Error(`KitovuPay collection rejected: ${response.message || response.error || 'unsuccessful response'}`);
    }
    const referenceId = response.transactionId || response.data?.transactionId || externalId;
    return { referenceId, provider: this.name, pending: true };
  }

  /** The configured callbackUrl targets the disbursement webhook; collections use its sibling route. */
  private collectionCallbackUrl(disbursementCallbackUrl: string): string {
    const url = new URL(disbursementCallbackUrl);
    url.pathname = /\/disbursement\/?$/.test(url.pathname)
      ? url.pathname.replace(/\/disbursement\/?$/, '/collection')
      : '/webhooks/providers/kitovupay/collection';
    return url.toString();
  }

  private resolveRail(providerCode: string | undefined, phone: string): 'mtn' | 'airtel' {
    const code = providerCode?.trim() || resolveTelecomProviderId(phone);
    if (code === TELECOM_PROVIDER_IDS.MTN) return 'mtn';
    if (code === TELECOM_PROVIDER_IDS.AIRTEL) return 'airtel';
    throw new BadRequestException('KitovuPay requires a supported Rwanda mobile number or telecomProviderId (63510 MTN, 63514 Airtel).');
  }

  /** MTN expects 250 + 9 digits; Airtel expects the 9-digit national number. */
  private formatAccountNumber(rail: 'mtn' | 'airtel', phone: string): string {
    const digits = phone.replace(/\D/g, '');
    const national = digits.startsWith('250') ? digits.slice(3) : digits.startsWith('0') ? digits.slice(1) : digits;
    if (!/^\d{9}$/.test(national)) {
      throw new BadRequestException('KitovuPay requires a valid Rwanda mobile number.');
    }
    return rail === 'mtn' ? `250${national}` : national;
  }

  async transfer(input: MoneyMovementInput): Promise<MoneyMovementResult> {
    const settings = await this.config.get();
    if (!settings.callbackUrl) throw new Error('KitovuPay callbackUrl is not configured.');
    const rail = this.resolveRail(input.providerCode, input.phone);
    if (!input.recipientName?.trim()) throw new BadRequestException('Recipient name is required for KitovuPay disbursements.');
    if (!/^\d{7}$/.test(input.providerExternalId ?? '')) throw new Error('A unique seven-digit KitovuPay externalId was not allocated.');
    const externalId = input.providerExternalId!;

    const recipientNumber = this.formatAccountNumber(rail, input.phone);
    const request = {
      amount: input.amount,
      payment_rail: rail,
      recipient_account_issuer: rail,
      recipient_account_name: input.recipientName.trim(),
      recipient_account_number: recipientNumber,
      description: `Disbursement ${externalId}`,
      callbackUrl: settings.callbackUrl,
      externalId,
    };
    let response: KitovuInitiationResponse;
    try {
      response = await this.helper.initiateDisbursement(request) as typeof response;
    } catch (initiationError) {
      const reconciled = await this.reconcile(externalId);
      if (reconciled) return reconciled;
      if (!(initiationError instanceof KitovuPayHttpError) || initiationError.statusCode >= 500) {
        return { referenceId: externalId, provider: this.name, pending: true };
      }
      throw initiationError;
    }

    if (response.success !== true) {
      const reconciled = await this.reconcile(externalId);
      if (reconciled) return reconciled;
      if (response.error === 'DUPLICATE_EXTERNAL_ID' || response.error === 'NETWORK_ERROR') {
        return { referenceId: externalId, provider: this.name, pending: true };
      }
      throw new Error(`KitovuPay disbursement rejected: ${response.message || response.error || 'unsuccessful response'}`);
    }
    const referenceId = response.transactionId || response.data?.transactionId || externalId;
    return { referenceId, provider: this.name, pending: true };
  }

  private async reconcile(externalId: string): Promise<MoneyMovementResult | null> {
    try {
      const status = await this.helper.checkStatus(externalId);
      if (!status.status) return null;
      return {
        referenceId: status.reference_id || externalId,
        provider: this.name,
        pending: true,
      };
    } catch {
      return null;
    }
  }
}
