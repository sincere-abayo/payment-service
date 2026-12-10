import { BadGatewayException, BadRequestException, Injectable, OnModuleInit } from '@nestjs/common';
import { Role } from '../common/enums/role.enum';
import { CommandRegistry } from '../master/command.registry';
import { KitovuPayConfigService } from '../payment/kitovupay/kitovupay-config.service';
import { KitovuPayHttpError } from '../payment/kitovupay/kitovupay.helper';
import { KitovuPayProvider } from '../payment/kitovupay/kitovupay.provider';

/** Lets tenants show the registered wallet holder name before a customer
 * confirms a collection or payout (KitovuPay number verification). */
@Injectable()
export class WalletVerificationCommands implements OnModuleInit {
  private initialized = false;

  constructor(
    private readonly registry: CommandRegistry,
    private readonly kitovuConfig: KitovuPayConfigService,
    private readonly kitovu: KitovuPayProvider,
  ) {}

  onModuleInit() {
    if (this.initialized) {
      return;
    }
    this.initialized = true;

    this.registry.register({
      code: 'WLT_VERIFY_3K4M',
      description: 'Look up the registered holder name of a Rwanda MTN/Airtel mobile money wallet.',
      roles: [Role.TENANT],
      requiresJwt: false,
      requiresApiKey: true,
      handler: async (payload) => this.verify(payload),
    });
  }

  private async verify(payload: { phone?: unknown; telecomProviderId?: unknown }) {
    if (typeof payload.phone !== 'string' || !payload.phone.trim()) {
      throw new BadRequestException('phone is required');
    }
    if (payload.telecomProviderId !== undefined && typeof payload.telecomProviderId !== 'string') {
      throw new BadRequestException('telecomProviderId must be a string');
    }
    if (!(await this.kitovuConfig.isConfigured())) {
      throw new BadRequestException('Wallet verification is not available: KitovuPay is not configured.');
    }
    const phone = payload.phone.trim();
    try {
      const { name, rail } = await this.kitovu.verifyWalletName(phone, payload.telecomProviderId);
      return { phone, network: rail, accountName: name, verified: true };
    } catch (error) {
      if (error instanceof KitovuPayHttpError) {
        // 4xx: the gateway looked it up and rejected it (e.g. INVALID_ACCOUNT).
        if (error.statusCode < 500) {
          throw new BadRequestException(`Wallet could not be verified: ${error.message}`);
        }
        throw new BadGatewayException('Wallet verification is temporarily unavailable. Try again shortly.');
      }
      throw error;
    }
  }
}
