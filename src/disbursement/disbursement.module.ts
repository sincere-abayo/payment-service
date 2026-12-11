import { Module } from '@nestjs/common';
import { MasterModule } from '../master/master.module';
import { PaymentProviderModule } from '../payment/payment-provider.module';
import { PrismaModule } from '../prisma/prisma.module';
import { QueueModule } from '../queue/queue.module';
import { WebhookModule } from '../webhook/webhook.module';
import { LedgerModule } from '../ledger/ledger.module';
import { DisbursementCommands } from './disbursement.commands';
import { DisbursementProcessor } from './disbursement.processor';
import { DisbursementService } from './disbursement.service';
import { NameMismatchRetryModule } from './name-mismatch-retry.module';

@Module({
  imports: [
    MasterModule,
    PaymentProviderModule,
    PrismaModule,
    QueueModule,
    WebhookModule,
    NameMismatchRetryModule,
    LedgerModule,
  ],
  providers: [DisbursementService, DisbursementCommands, DisbursementProcessor],
  exports: [DisbursementService],
})
export class DisbursementModule {}
