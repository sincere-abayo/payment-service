/**
 * Rwandan wallet network codes used by XentriPay (`telecomProviderId`) and the
 * MSISDN prefixes that identify them. RURA numbering: MTN Rwanda owns 078/079,
 * Airtel Rwanda owns 072/073.
 */
export const TELECOM_PROVIDER_IDS = {
  MTN: '63510',
  AIRTEL: '63514',
} as const;

const PREFIX_TO_TELECOM_ID: Record<string, string> = {
  '078': TELECOM_PROVIDER_IDS.MTN,
  '079': TELECOM_PROVIDER_IDS.MTN,
  '072': TELECOM_PROVIDER_IDS.AIRTEL,
  '073': TELECOM_PROVIDER_IDS.AIRTEL,
};

/**
 * Resolves the wallet network from a phone number so callers do not have to
 * send `telecomProviderId`. Accepts local (`078...`), national (`25078...`) and
 * international (`+25078...`) formats. Returns undefined for numbers whose
 * prefix does not belong to a known Rwandan mobile-money network.
 */
export function resolveTelecomProviderId(phone: string | undefined | null): string | undefined {
  if (typeof phone !== 'string') {
    return undefined;
  }

  const digits = phone.replace(/\D/g, '');
  if (!digits) {
    return undefined;
  }

  let national: string;
  if (digits.startsWith('250') && digits.length === 12) {
    national = `0${digits.slice(3)}`;
  } else if (digits.startsWith('0') && digits.length === 10) {
    national = digits;
  } else {
    return undefined;
  }

  return PREFIX_TO_TELECOM_ID[national.slice(0, 3)];
}
