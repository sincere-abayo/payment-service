import { Module } from '@nestjs/common';
import { PaymentProviderModule } from '../payment/payment-provider.module';
import { PrismaModule } from '../prisma/prisma.module';
import { QueueModule } from '../queue/queue.module';
import { NameMismatchRetryModule } from '../disbursement/name-mismatch-retry.module';
import { WebhookController } from './webhook.controller';
import { WebhookProcessor } from './webhook.processor';
import { WebhookService } from './webhook.service';
import { WebhookXentryController } from './webhook.xentry.controller';
import { WebhookKitovuPayController } from './webhook.kitovupay.controller';

@Module({
	imports: [PrismaModule, QueueModule, PaymentProviderModule, NameMismatchRetryModule],
	controllers: [WebhookController, WebhookXentryController, WebhookKitovuPayController],
	providers: [WebhookService, WebhookProcessor],
	exports: [WebhookService],
})
export class WebhookModule {}
