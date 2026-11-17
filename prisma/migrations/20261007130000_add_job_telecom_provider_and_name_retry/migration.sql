-- Wallet network used for the payout (resolved from the phone prefix when omitted).
ALTER TABLE "disbursement_jobs" ADD COLUMN "telecomProviderId" TEXT;

-- Tracks the single automatic name-mismatch resubmission so a duplicate
-- queue delivery or a late provider callback cannot trigger a second payout.
ALTER TABLE "disbursement_jobs" ADD COLUMN "nameRetryCount" INTEGER NOT NULL DEFAULT 0;
