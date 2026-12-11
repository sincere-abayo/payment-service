import { Module } from '@nestjs/common';
import { PaymentProviderModule } from '../payment/payment-provider.module';
import { PrismaModule } from '../prisma/prisma.module';
import { QueueModule } from '../queue/queue.module';
import { FundingService } from './funding.service';
import { LedgerService } from './ledger.service';

/** Core ledger + funding logic. Has no command handlers so any module can import it without cycles. */
@Module({
  imports: [PrismaModule, PaymentProviderModule, QueueModule],
  providers: [LedgerService, FundingService],
  exports: [LedgerService, FundingService],
})
export class LedgerModule {}
