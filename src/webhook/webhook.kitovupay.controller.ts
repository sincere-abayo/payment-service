import { Body, Controller, HttpException, HttpStatus, Inject, Post } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { JobStatus, PaymentProvider } from '@prisma/client';
import { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { DISBURSEMENT_QUEUE, JOB_CHECK_PAYOUT_STATUS } from '../queue/queue.module';

type KitovuPayCallback = {
  externalId?: string;
  transactionId?: string;
  status?: string;
  amount?: number;
  message?: string;
};

/** Callback payloads are not documented as signed, so they only trigger an
 * authenticated status poll; callback values never directly settle a payout. */
@Controller('/webhooks/providers/kitovupay/disbursement')
export class WebhookKitovuPayController {
  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(DISBURSEMENT_QUEUE) private readonly disbursementQueue: Queue,
  ) {}

  @Post()
  async receiveCallback(@Body() payload: KitovuPayCallback) {
    if (!payload || typeof payload.externalId !== 'string' || !/^\d{7}$/.test(payload.externalId)) {
      throw new HttpException('A seven-digit externalId is required', HttpStatus.BAD_REQUEST);
    }
    const job = await this.prisma.disbursementJob.findUnique({
      where: { kitovuExternalId: payload.externalId },
      select: { id: true, batchId: true, status: true, batch: { select: { provider: true } } },
    });
    if (!job || job.batch.provider !== PaymentProvider.KITOVUPAY) {
      throw new HttpException('Unknown KitovuPay transaction', HttpStatus.NOT_FOUND);
    }
    if (job.status === JobStatus.PROCESSING) {
      await this.disbursementQueue.add(
        JOB_CHECK_PAYOUT_STATUS,
        { jobId: job.id, batchId: job.batchId, attempt: 0 },
        { removeOnComplete: { count: 100 }, removeOnFail: { count: 50 } },
      );
    }
    return {
      success: true,
      message: 'Callback received; transaction status will be verified with KitovuPay',
      transactionId: payload.transactionId,
    };
  }
}
