import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { MtnDirectProvider } from './mtn/mtn-direct.provider';
import { MtnPayConfigService } from './mtn/mtn-config.service';
import { PaymentProviderService } from './payment-provider.service';
import { ProviderRoutingService } from './provider-routing.service';
import { XentryPayConfigService } from './xentry-pay/xentry-pay-config.service';
import { XentryPayHelper } from './xentry-pay/xentry-pay.helper';
import { XentryPayProvider } from './xentry-pay/xentry-pay.provider';
import { KitovuPayConfigService } from './kitovupay/kitovupay-config.service';
import { KitovuPayHelper } from './kitovupay/kitovupay.helper';
import { KitovuPayProvider } from './kitovupay/kitovupay.provider';

@Module({
  imports: [PrismaModule],
  providers: [
    MtnDirectProvider,
    MtnPayConfigService,
    PaymentProviderService,
    ProviderRoutingService,
    XentryPayConfigService,
    XentryPayHelper,
    XentryPayProvider,
    KitovuPayConfigService,
    KitovuPayHelper,
    KitovuPayProvider,
  ],
  exports: [
    PaymentProviderService,
    MtnPayConfigService,
    ProviderRoutingService,
    XentryPayConfigService,
    XentryPayHelper,
    KitovuPayConfigService,
    KitovuPayHelper,
    KitovuPayProvider,
  ],
})
export class PaymentProviderModule {}
