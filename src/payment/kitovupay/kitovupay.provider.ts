import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { MoneyMovementInput, MoneyMovementResult, PaymentProvider, PaymentProviderName } from '../payment-provider.types';
import { KitovuPayConfigService } from './kitovupay-config.service';
import { KitovuPayHelper, KitovuPayHttpError } from './kitovupay.helper';
import { resolveTelecomProviderId, TELECOM_PROVIDER_IDS } from '../telecom-provider';
import { compareNames } from './name-match';

/** Payout refused before submission because the tenant's recipient name does
 * not match the wallet's registered holder name. Deliberately not phrased like
 * a provider "correct registered name is" rejection, so the name-mismatch
 * auto-retry never resubmits it with the registered name. */
export class KitovuPayNameMismatchError extends BadRequestException {
  constructor(readonly suppliedName: string, readonly registeredName: string) {
    super(
      `Recipient name mismatch: "${suppliedName}" does not match the wallet's registered holder "${registeredName}". ` +
        'Payout not sent; check the phone number or send the registered name.',
    );
  }
}

/** Set KITOVUPAY_NAME_CHECK=off to pay with the verified name without comparing. */
const NAME_CHECK_ENABLED = (process.env.KITOVUPAY_NAME_CHECK ?? 'on').trim().toLowerCase() !== 'off';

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
  private readonly logger = new Logger(KitovuPayProvider.name);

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
    const accountNumber = this.formatAccountNumber(rail, input.phone);
    const verifiedName = await this.lookupName(rail, accountNumber);
    // KitovuPay rejects symbols in the payer name/description (the MoMo prompt may not appear).
    const senderName = this.plainName(verifiedName || input.customerName);
    if (!senderName) throw new BadRequestException('Customer name is required for KitovuPay collections.');

    const request = {
      amount: input.amount,
      payment_rail: rail,
      sender_account_issuer: rail,
      sender_account_name: senderName,
      sender_account_number: accountNumber,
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
    if (!/^\d{7}$/.test(input.providerExternalId ?? '')) throw new Error('A unique seven-digit KitovuPay externalId was not allocated.');
    const externalId = input.providerExternalId!;

    const recipientNumber = this.formatAccountNumber(rail, input.phone);
    const verifiedName = await this.lookupName(rail, recipientNumber);
    const suppliedName = input.recipientName?.trim();
    if (NAME_CHECK_ENABLED && verifiedName && suppliedName && !compareNames(suppliedName, verifiedName).matches) {
      throw new KitovuPayNameMismatchError(suppliedName, verifiedName);
    }
    const recipientName = (verifiedName || suppliedName)?.trim();
    const validated = verifiedName ? { validatedAccountName: verifiedName } : {};
    if (!recipientName) {
      throw new BadRequestException(
        'Recipient name is required for KitovuPay disbursements when the wallet name cannot be verified.',
      );
    }
    const request = {
      amount: input.amount,
      payment_rail: rail,
      recipient_account_issuer: rail,
      recipient_account_name: recipientName,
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
      if (reconciled) return { ...reconciled, ...validated };
      if (!(initiationError instanceof KitovuPayHttpError) || initiationError.statusCode >= 500) {
        return { referenceId: externalId, provider: this.name, pending: true, ...validated };
      }
      throw initiationError;
    }

    if (response.success !== true) {
      const reconciled = await this.reconcile(externalId);
      if (reconciled) return { ...reconciled, ...validated };
      if (response.error === 'DUPLICATE_EXTERNAL_ID' || response.error === 'NETWORK_ERROR') {
        return { referenceId: externalId, provider: this.name, pending: true, ...validated };
      }
      throw new Error(`KitovuPay disbursement rejected: ${response.message || response.error || 'unsuccessful response'}`);
    }
    const referenceId = response.transactionId || response.data?.transactionId || externalId;
    return { referenceId, provider: this.name, pending: true, ...validated };
  }

  /**
   * Registered holder name of a Rwanda mobile-money wallet, for tenants to
   * confirm a number before paying or collecting. Throws when the wallet
   * cannot be verified.
   */
  async verifyWalletName(phone: string, providerCode?: string): Promise<{ name: string; rail: 'mtn' | 'airtel' }> {
    const rail = this.resolveRail(providerCode, phone);
    const name = await this.helper.verifyMobileMoney(rail, this.formatAccountNumber(rail, phone));
    if (!name) throw new BadRequestException('Wallet could not be verified: no registered name was returned.');
    return { name, rail };
  }

  /** Best-effort lookup: a verification outage must not block payments, so
   * failures fall back to the name the tenant supplied. */
  private async lookupName(rail: 'mtn' | 'airtel', accountNumber: string): Promise<string | undefined> {
    try {
      return await this.helper.verifyMobileMoney(rail, accountNumber);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`KitovuPay number verification failed for ${rail} wallet ending ${accountNumber.slice(-3)}: ${reason}`);
      return undefined;
    }
  }

  private plainName(value: string | undefined): string {
    return (value ?? '').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();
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
