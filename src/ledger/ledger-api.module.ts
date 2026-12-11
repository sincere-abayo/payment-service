import { Module } from '@nestjs/common';
import { AdminModule } from '../admin/admin.module';
import { MasterModule } from '../master/master.module';
import { PrismaModule } from '../prisma/prisma.module';
import { WebhookModule } from '../webhook/webhook.module';
import { LedgerCommands } from './ledger.commands';
import { LedgerModule } from './ledger.module';

@Module({
  imports: [PrismaModule, MasterModule, LedgerModule, AdminModule, WebhookModule],
  providers: [LedgerCommands],
})
export class LedgerApiModule {}
