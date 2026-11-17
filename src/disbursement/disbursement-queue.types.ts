export type DisbursementQueueJob = {
  jobId: string;
  batchId: string;
  tenantId: string;
  userPseudoId: string;
  phone: string;
  amount: number;
  jobType: 'PAYOUT' | 'CHARGE';
  /** Recipient registered account name — optional; Xentry returns the validated name. */
  recipientName?: string;
  /** Provider-specific telecom code (e.g. 63510 for Xentry MTN MoMo payouts). */
  telecomProviderId?: string;
  /** Withdrawal jobs resolve provider routing through the withdraw setting. */
  isWithdraw?: boolean;
  /** Retry generation this delivery belongs to; matches disbursement_jobs.nameRetryCount. */
  nameRetryCount?: number;
};

export type CheckPayoutStatusQueueJob = {
  jobId: string;
  batchId: string;
  attempt: number;
};
