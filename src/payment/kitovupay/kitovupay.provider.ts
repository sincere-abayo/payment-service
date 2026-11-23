import { BadRequestException, Injectable } from '@nestjs/common';
import { MoneyMovementInput, MoneyMovementResult, PaymentProvider, PaymentProviderName } from '../payment-provider.types';
import { KitovuPayConfigService } from './kitovupay-config.service';
import { KitovuPayHelper, KitovuPayHttpError } from './kitovupay.helper';
import { resolveTelecomProviderId, TELECOM_PROVIDER_IDS } from '../telecom-provider';

@Injectable()
export class KitovuPayProvider implements PaymentProvider {
  readonly name = PaymentProviderName.KITOVUPAY;

  constructor(
    private readonly helper: KitovuPayHelper,
    private readonly config: KitovuPayConfigService,
  ) {}

  async collect(_input: MoneyMovementInput): Promise<MoneyMovementResult> {
    throw new BadRequestException('KitovuPay Collection is not enabled.');
  }

  async transfer(input: MoneyMovementInput): Promise<MoneyMovementResult> {
    const settings = await this.config.get();
    if (!settings.callbackUrl) throw new Error('KitovuPay callbackUrl is not configured.');
    const providerCode = input.providerCode?.trim() || resolveTelecomProviderId(input.phone);
    const rail = providerCode === TELECOM_PROVIDER_IDS.MTN ? 'mtn'
      : providerCode === TELECOM_PROVIDER_IDS.AIRTEL ? 'airtel' : undefined;
    if (!rail) throw new BadRequestException('KitovuPay requires a supported Rwanda mobile number or telecomProviderId (63510 MTN, 63514 Airtel).');
    if (!input.recipientName?.trim()) throw new BadRequestException('Recipient name is required for KitovuPay disbursements.');
    if (!/^\d{7}$/.test(input.providerExternalId ?? '')) throw new Error('A unique seven-digit KitovuPay externalId was not allocated.');
    const externalId = input.providerExternalId!;

    const digits = input.phone.replace(/\D/g, '');
    const national = digits.startsWith('250') ? digits.slice(3) : digits.startsWith('0') ? digits.slice(1) : digits;
    if (!/^\d{9}$/.test(national)) {
      throw new BadRequestException('KitovuPay disbursements require a valid Rwanda mobile number.');
    }
    const recipientNumber = rail === 'mtn' ? `250${national}` : national;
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
    let response: {
      success?: boolean;
      message?: string;
      error?: string;
      transactionId?: string;
      data?: { transactionId?: string; status?: string };
    };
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
