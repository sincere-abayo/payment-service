ALTER TYPE "PaymentProvider" ADD VALUE IF NOT EXISTS 'KITOVUPAY';

CREATE TABLE "kitovu_pay_configs" (
    "id" TEXT NOT NULL DEFAULT 'main',
    "baseUrl" TEXT NOT NULL DEFAULT 'https://gateway.uat.kitovupay.com',
    "apiKey" TEXT NOT NULL DEFAULT '',
    "apiSecret" TEXT NOT NULL DEFAULT '',
    "callbackUrl" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "kitovu_pay_configs_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "disbursement_jobs" ADD COLUMN "kitovuExternalId" TEXT;
CREATE UNIQUE INDEX "disbursement_jobs_kitovuExternalId_key" ON "disbursement_jobs"("kitovuExternalId");
