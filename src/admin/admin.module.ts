import { Module } from '@nestjs/common';
import { MasterModule } from '../master/master.module';
import { PaymentProviderModule } from '../payment/payment-provider.module';
import { PrismaModule } from '../prisma/prisma.module';
import { LedgerModule } from '../ledger/ledger.module';
import { AdminCommands } from './admin.commands';
import { AdminService } from './admin.service';

@Module({
	imports: [PrismaModule, MasterModule, PaymentProviderModule, LedgerModule],
	providers: [AdminService, AdminCommands],
	exports: [AdminService],
})
export class AdminModule {}
