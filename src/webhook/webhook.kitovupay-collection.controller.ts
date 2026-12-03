import { Body, Controller, HttpCode, HttpException, HttpStatus, Post } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { CollectionStatus, PaymentProvider } from '@prisma/client';
import { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { COLLECTION_QUEUE, JOB_CHECK_COLLECTION_STATUS } from '../queue/queue.module';

type KitovuPayCollectionCallback = {
  externalId?: unknown;
  external_transaction_id?: unknown;
  reference_id?: unknown;
  transactionId?: unknown;
  status?: unknown;
};

/** Callback payloads are not documented as signed, so they only trigger an
 * authenticated status poll; callback values never directly settle a collection. */
@Controller('/webhooks/providers/kitovupay/collection')
export class WebhookKitovuPayCollectionController {
  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(COLLECTION_QUEUE) private readonly collectionQueue: Queue,
  ) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  async receiveCallback(@Body() payload: KitovuPayCollectionCallback) {
    const externalId = [payload?.externalId, payload?.external_transaction_id, payload?.reference_id]
      .map((value) => (typeof value === 'number' ? String(value) : value))
      .find((value): value is string => typeof value === 'string' && /^\d{6}$/.test(value));
    if (!externalId) {
      throw new HttpException('A six-digit externalId is required', HttpStatus.BAD_REQUEST);
    }

    const collection = await this.prisma.collection.findUnique({
      where: { kitovuExternalId: externalId },
      select: { id: true, status: true, provider: true },
    });
    if (!collection || collection.provider !== PaymentProvider.KITOVUPAY) {
      throw new HttpException('Unknown KitovuPay collection', HttpStatus.NOT_FOUND);
    }

    if (collection.status === CollectionStatus.PROCESSING) {
      await this.collectionQueue.add(
        JOB_CHECK_COLLECTION_STATUS,
        { collectionId: collection.id, attempt: 0 },
        {
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 50 },
        },
      );
    }

    return {
      success: true,
      message: 'Callback received; collection status will be verified with KitovuPay',
      transactionId: typeof payload.transactionId === 'string' ? payload.transactionId : undefined,
    };
  }
}
