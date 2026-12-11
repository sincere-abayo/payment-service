import { Module } from '@nestjs/common';
import { PaymentProviderModule } from '../payment/payment-provider.module';
import { PrismaModule } from '../prisma/prisma.module';
import { QueueModule } from '../queue/queue.module';
import { NameMismatchRetryModule } from '../disbursement/name-mismatch-retry.module';
import { LedgerModule } from '../ledger/ledger.module';
import { WebhookController } from './webhook.controller';
import { WebhookProcessor } from './webhook.processor';
import { WebhookService } from './webhook.service';
import { WebhookXentryController } from './webhook.xentry.controller';
import { WebhookKitovuPayController } from './webhook.kitovupay.controller';
import { WebhookKitovuPayCollectionController } from './webhook.kitovupay-collection.controller';

@Module({
	imports: [PrismaModule, QueueModule, PaymentProviderModule, NameMismatchRetryModule, LedgerModule],
	controllers: [WebhookController, WebhookXentryController, WebhookKitovuPayController, WebhookKitovuPayCollectionController],
	providers: [WebhookService, WebhookProcessor],
	exports: [WebhookService],
})
export class WebhookModule {}
