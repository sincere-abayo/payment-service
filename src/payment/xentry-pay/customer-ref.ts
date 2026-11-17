/**
 * XentriPay `customerReference` is client-defined and must identify one payout
 * attempt. A name-mismatch retry creates a second payout for the same job, so
 * each attempt gets its own reference: `<jobId>` for the first attempt and
 * `<jobId>-r1`, `<jobId>-r2`, ... for later attempts. Status polling and
 * inbound webhooks derive the reference from the job's retry count.
 */
export function buildCustomerRef(jobId: string, retryCount: number): string {
  return retryCount > 0 ? `${jobId}-r${retryCount}` : jobId;
}

/** Inverse of buildCustomerRef: maps any attempt reference back to the job id. */
export function parseJobIdFromCustomerRef(reference: string): string {
  const match = /^(.+)-r\d+$/.exec(reference);
  return match ? match[1] : reference;
}
