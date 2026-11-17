import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { QueueModule } from '../queue/queue.module';
import { NameMismatchRetryService } from './name-mismatch-retry.service';

/**
 * Owns the name-mismatch resubmission rule. Kept in its own module so both the
 * disbursement worker and the inbound provider webhook can retry without a
 * circular import between those modules.
 */
@Module({
  imports: [PrismaModule, QueueModule],
  providers: [NameMismatchRetryService],
  exports: [NameMismatchRetryService],
})
export class NameMismatchRetryModule {}
