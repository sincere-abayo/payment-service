ALTER TABLE "collections" ADD COLUMN "kitovuExternalId" TEXT;
CREATE UNIQUE INDEX "collections_kitovuExternalId_key" ON "collections"("kitovuExternalId");
