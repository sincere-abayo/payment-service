import { compareNames } from '../payment/kitovupay/name-match';

/**
 * Tenant-facing name fields for a payout job:
 * - sentName: the name the tenant submitted (null if none was sent)
 * - registeredName: the wallet's registered holder name reported by the
 *   provider (null when the provider did not return one)
 * - nameMatch: whether they match under the fuzzy rules, or null when either
 *   side is missing and no comparison was possible
 */
export function jobNameFields(job: {
  recipientName: string | null;
  validatedRecipientName: string | null;
}) {
  const sentName = job.recipientName?.trim() || null;
  const registeredName = job.validatedRecipientName?.trim() || null;
  return {
    sentName,
    registeredName,
    nameMatch: sentName && registeredName ? compareNames(sentName, registeredName).matches : null,
  };
}
