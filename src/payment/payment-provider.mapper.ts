import { PaymentProvider as PrismaPaymentProvider } from '@prisma/client';
import { PaymentProviderName } from './payment-provider.types';

export function toPrismaPaymentProvider(name: PaymentProviderName): PrismaPaymentProvider {
  switch (name) {
    case PaymentProviderName.XENTRY:
      return PrismaPaymentProvider.XENTRY;
    case PaymentProviderName.KITOVUPAY:
      return PrismaPaymentProvider.KITOVUPAY;
    default:
      return PrismaPaymentProvider.MTN;
  }
}

/**
 * Maps a stored provider to a code this deployment understands.
 * Returns 'itec' when the row still holds the legacy/unavailable ITEC value so
 * callers can surface a clear "not available here" error instead of crashing.
 */
export function fromPrismaPaymentProvider(
  provider: PrismaPaymentProvider,
): PaymentProviderName | 'itec' {
  if (provider === PrismaPaymentProvider.XENTRY) {
    return PaymentProviderName.XENTRY;
  }

  if (provider === PrismaPaymentProvider.MTN) {
    return PaymentProviderName.MTN;
  }

  if (provider === PrismaPaymentProvider.KITOVUPAY) {
    return PaymentProviderName.KITOVUPAY;
  }

  return 'itec';
}
