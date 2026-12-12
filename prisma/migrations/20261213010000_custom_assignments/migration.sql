ALTER TYPE "TestMode" ADD VALUE 'CUSTOM' BEFORE 'FULL';
ALTER TABLE "Assignment" ADD COLUMN "requestKey" TEXT, ADD COLUMN "requestHash" TEXT;
CREATE UNIQUE INDEX "Assignment_paperOwnerId_requestKey_key" ON "Assignment"("paperOwnerId","requestKey");
