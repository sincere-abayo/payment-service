-- CreateEnum
CREATE TYPE "PayoutFeeBearer" AS ENUM ('RECIPIENT', 'SENDER', 'PLATFORM');

-- CreateEnum
CREATE TYPE "CollectionFeeBearer" AS ENUM ('PAYER', 'PLATFORM');

-- CreateEnum
CREATE TYPE "LedgerWallet" AS ENUM ('COLLECTION', 'DISBURSEMENT');

-- CreateEnum
CREATE TYPE "LedgerReason" AS ENUM ('OPENING_BALANCE', 'ADJUSTMENT', 'COLLECTION_RECEIVED', 'COLLECTION_FEE_SUBSIDY', 'TRANSFER_OUT', 'TRANSFER_IN', 'TRANSFER_REVERSAL', 'PAYOUT_HOLD', 'PAYOUT_FEE_SUBSIDY', 'PAYOUT_REFUND');

-- CreateEnum
CREATE TYPE "WalletTransferStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED', 'UNKNOWN');

-- AlterEnum
ALTER TYPE "BatchStatus" ADD VALUE 'AWAITING_FUNDING';
ALTER TYPE "BatchStatus" ADD VALUE 'FUNDING_FAILED';
ALTER TYPE "BatchStatus" ADD VALUE 'FUNDING_ON_HOLD';

-- AlterTable
ALTER TABLE "disbursement_batches" ADD COLUMN     "autoCollect" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "collectionFeeBearer" "CollectionFeeBearer",
ADD COLUMN     "fundingAmount" INTEGER,
ADD COLUMN     "fundingCollectionId" TEXT,
ADD COLUMN     "fundingFee" INTEGER,
ADD COLUMN     "payoutFeeBearer" "PayoutFeeBearer";

-- AlterTable
ALTER TABLE "disbursement_jobs" ADD COLUMN     "requestedAmount" INTEGER;

-- AlterTable
ALTER TABLE "provider_fee_configs" ADD COLUMN     "collectionFeeBps" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "ledger_accounts" (
    "id" TEXT NOT NULL,
    "ownerKey" TEXT NOT NULL,
    "wallet" "LedgerWallet" NOT NULL,
    "balance" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ledger_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_entries" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "balanceAfter" INTEGER NOT NULL,
    "reason" "LedgerReason" NOT NULL,
    "reference" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wallet_transfers" (
    "id" TEXT NOT NULL,
    "ownerKey" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "reference" TEXT NOT NULL,
    "narration" TEXT NOT NULL,
    "status" "WalletTransferStatus" NOT NULL DEFAULT 'PENDING',
    "error" TEXT,
    "providerResponse" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "wallet_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ledger_accounts_ownerKey_wallet_key" ON "ledger_accounts"("ownerKey", "wallet");

-- CreateIndex
CREATE INDEX "ledger_entries_accountId_createdAt_idx" ON "ledger_entries"("accountId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_entries_accountId_reason_reference_key" ON "ledger_entries"("accountId", "reason", "reference");

-- CreateIndex
CREATE UNIQUE INDEX "wallet_transfers_reference_key" ON "wallet_transfers"("reference");

-- CreateIndex
CREATE INDEX "wallet_transfers_status_idx" ON "wallet_transfers"("status");

-- CreateIndex
CREATE INDEX "wallet_transfers_ownerKey_createdAt_idx" ON "wallet_transfers"("ownerKey", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "disbursement_batches_fundingCollectionId_key" ON "disbursement_batches"("fundingCollectionId");

-- AddForeignKey
ALTER TABLE "disbursement_batches" ADD CONSTRAINT "disbursement_batches_fundingCollectionId_fkey" FOREIGN KEY ("fundingCollectionId") REFERENCES "collections"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "ledger_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- KitovuPay fees: 400 RWF per payout, 3% per collection. ProviderFeeConfig was unused before this migration.
INSERT INTO "provider_fee_configs" ("id", "provider", "fixedFee", "collectionFeeBps", "enabled", "createdAt", "updatedAt")
VALUES (gen_random_uuid()::text, 'KITOVUPAY', 400, 300, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("provider") DO UPDATE SET "fixedFee" = 400, "collectionFeeBps" = 300, "updatedAt" = CURRENT_TIMESTAMP;
