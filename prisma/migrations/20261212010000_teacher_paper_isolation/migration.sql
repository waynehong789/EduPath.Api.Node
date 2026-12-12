BEGIN;
-- CreateEnum
CREATE TYPE "BankVisibility" AS ENUM ('SYSTEM', 'PRIVATE', 'QUARANTINED');

-- CreateEnum
CREATE TYPE "PaperSource" AS ENUM ('SYSTEM', 'MANUAL', 'PDF', 'AI');

-- CreateEnum
CREATE TYPE "PaperStatus" AS ENUM ('PROCESSING', 'DRAFT', 'IN_REVIEW', 'READY', 'FAILED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "GenerationStatus" AS ENUM ('QUEUED', 'PROCESSING', 'VALIDATING', 'COMPLETED', 'PARTIALLY_COMPLETED', 'CANCELLED', 'FAILED');

-- AlterTable
ALTER TABLE "Question" ADD COLUMN     "answerSource" TEXT,
ADD COLUMN     "difficulty" TEXT,
ADD COLUMN     "ownerId" TEXT,
ADD COLUMN     "questionType" TEXT NOT NULL DEFAULT 'MULTIPLE_CHOICE',
ADD COLUMN     "sourceDocumentId" TEXT,
ADD COLUMN     "sourceType" "PaperSource" NOT NULL DEFAULT 'SYSTEM',
ADD COLUMN     "validationResult" JSONB,
ADD COLUMN     "visibility" "BankVisibility" NOT NULL DEFAULT 'QUARANTINED',
ADD COLUMN     "yearLevel" INTEGER;

-- AlterTable
ALTER TABLE "ReadingGroup" ADD COLUMN     "ownerId" TEXT;

-- AlterTable
ALTER TABLE "Assignment" ADD COLUMN     "paperOwnerId" TEXT,
ADD COLUMN     "teacherPaperId" TEXT,
ADD COLUMN     "teacherPaperRevision" INTEGER;

-- CreateTable
CREATE TABLE "TeacherPaper" (
    "id" TEXT NOT NULL,
    "teacherId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "yearLevel" INTEGER,
    "topic" TEXT,
    "difficulty" TEXT,
    "instructions" TEXT,
    "sourceType" "PaperSource" NOT NULL DEFAULT 'MANUAL',
    "durationMinutes" INTEGER,
    "status" "PaperStatus" NOT NULL DEFAULT 'DRAFT',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "approvedAt" TIMESTAMP(3),
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TeacherPaper_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TeacherPaperItem" (
    "id" TEXT NOT NULL,
    "teacherId" TEXT NOT NULL,
    "paperId" TEXT NOT NULL,
    "questionId" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "marks" INTEGER NOT NULL DEFAULT 1,
    "sourcePage" INTEGER,
    "sourceQuestionNumber" TEXT,

    CONSTRAINT "TeacherPaperItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UploadedDocument" (
    "id" TEXT NOT NULL,
    "teacherId" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "originalFileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "pageCount" INTEGER,
    "fileHash" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "UploadedDocument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuestionAsset" (
    "id" TEXT NOT NULL,
    "teacherId" TEXT NOT NULL,
    "questionId" TEXT NOT NULL,
    "documentId" TEXT,
    "storageKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "sourcePage" INTEGER,
    "bounds" JSONB,
    "altText" TEXT,
    "ordinal" INTEGER NOT NULL,

    CONSTRAINT "QuestionAsset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuestionReviewLog" (
    "id" TEXT NOT NULL,
    "questionId" TEXT NOT NULL,
    "reviewerId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "contentHash" TEXT NOT NULL,
    "decision" "ReviewState" NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "QuestionReviewLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GenerationJob" (
    "id" TEXT NOT NULL,
    "teacherId" TEXT NOT NULL,
    "paperId" TEXT NOT NULL,
    "paperRevision" INTEGER NOT NULL,
    "documentId" TEXT,
    "jobType" "PaperSource" NOT NULL,
    "status" "GenerationStatus" NOT NULL DEFAULT 'QUEUED',
    "requestConfig" JSONB NOT NULL,
    "progress" INTEGER NOT NULL DEFAULT 0,
    "requestedCount" INTEGER,
    "generatedCount" INTEGER NOT NULL DEFAULT 0,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "model" TEXT,
    "usage" JSONB,
    "errorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseUntil" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "GenerationJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TeacherPaper_teacherId_status_updatedAt_idx" ON "TeacherPaper"("teacherId", "status", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "TeacherPaper_id_teacherId_key" ON "TeacherPaper"("id", "teacherId");

-- CreateIndex
CREATE UNIQUE INDEX "TeacherPaperItem_paperId_ordinal_key" ON "TeacherPaperItem"("paperId", "ordinal");

-- CreateIndex
CREATE UNIQUE INDEX "TeacherPaperItem_paperId_questionId_key" ON "TeacherPaperItem"("paperId", "questionId");

-- CreateIndex
CREATE UNIQUE INDEX "UploadedDocument_storageKey_key" ON "UploadedDocument"("storageKey");

-- CreateIndex
CREATE INDEX "UploadedDocument_teacherId_fileHash_idx" ON "UploadedDocument"("teacherId", "fileHash");

-- CreateIndex
CREATE UNIQUE INDEX "UploadedDocument_id_teacherId_key" ON "UploadedDocument"("id", "teacherId");

-- CreateIndex
CREATE UNIQUE INDEX "QuestionAsset_storageKey_key" ON "QuestionAsset"("storageKey");

-- CreateIndex
CREATE UNIQUE INDEX "QuestionAsset_questionId_ordinal_key" ON "QuestionAsset"("questionId", "ordinal");

-- CreateIndex
CREATE INDEX "QuestionReviewLog_questionId_revision_contentHash_idx" ON "QuestionReviewLog"("questionId", "revision", "contentHash");

-- CreateIndex
CREATE INDEX "GenerationJob_status_leaseUntil_createdAt_idx" ON "GenerationJob"("status", "leaseUntil", "createdAt");

-- CreateIndex
CREATE INDEX "GenerationJob_teacherId_createdAt_idx" ON "GenerationJob"("teacherId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Classroom_id_teacherId_key" ON "Classroom"("id", "teacherId");

-- CreateIndex
CREATE INDEX "Question_ownerId_subject_idx" ON "Question"("ownerId", "subject");

-- CreateIndex
CREATE INDEX "Question_visibility_subject_reviewState_idx" ON "Question"("visibility", "subject", "reviewState");

-- CreateIndex
CREATE UNIQUE INDEX "Question_id_ownerId_key" ON "Question"("id", "ownerId");

-- CreateIndex
CREATE INDEX "ReadingGroup_ownerId_idx" ON "ReadingGroup"("ownerId");

-- AddForeignKey
ALTER TABLE "Question" ADD CONSTRAINT "Question_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Question" ADD CONSTRAINT "Question_sourceDocumentId_ownerId_fkey" FOREIGN KEY ("sourceDocumentId", "ownerId") REFERENCES "UploadedDocument"("id", "teacherId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReadingGroup" ADD CONSTRAINT "ReadingGroup_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Assignment" ADD CONSTRAINT "Assignment_classroomId_paperOwnerId_fkey" FOREIGN KEY ("classroomId", "paperOwnerId") REFERENCES "Classroom"("id", "teacherId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Assignment" ADD CONSTRAINT "Assignment_teacherPaperId_paperOwnerId_fkey" FOREIGN KEY ("teacherPaperId", "paperOwnerId") REFERENCES "TeacherPaper"("id", "teacherId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TeacherPaper" ADD CONSTRAINT "TeacherPaper_teacherId_fkey" FOREIGN KEY ("teacherId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeacherPaperItem" ADD CONSTRAINT "TeacherPaperItem_paperId_teacherId_fkey" FOREIGN KEY ("paperId", "teacherId") REFERENCES "TeacherPaper"("id", "teacherId") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TeacherPaperItem" ADD CONSTRAINT "TeacherPaperItem_questionId_teacherId_fkey" FOREIGN KEY ("questionId", "teacherId") REFERENCES "Question"("id", "ownerId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "UploadedDocument" ADD CONSTRAINT "UploadedDocument_teacherId_fkey" FOREIGN KEY ("teacherId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuestionAsset" ADD CONSTRAINT "QuestionAsset_questionId_teacherId_fkey" FOREIGN KEY ("questionId", "teacherId") REFERENCES "Question"("id", "ownerId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "QuestionAsset" ADD CONSTRAINT "QuestionAsset_documentId_teacherId_fkey" FOREIGN KEY ("documentId", "teacherId") REFERENCES "UploadedDocument"("id", "teacherId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "QuestionReviewLog" ADD CONSTRAINT "QuestionReviewLog_questionId_reviewerId_fkey" FOREIGN KEY ("questionId", "reviewerId") REFERENCES "Question"("id", "ownerId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "GenerationJob" ADD CONSTRAINT "GenerationJob_paperId_teacherId_fkey" FOREIGN KEY ("paperId", "teacherId") REFERENCES "TeacherPaper"("id", "teacherId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "GenerationJob" ADD CONSTRAINT "GenerationJob_documentId_teacherId_fkey" FOREIGN KEY ("documentId", "teacherId") REFERENCES "UploadedDocument"("id", "teacherId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Only the three legacy seed namespaces are eligible. Never promote review state.
UPDATE "Question" SET visibility='SYSTEM'
WHERE subject IN ('math','thinking','reading')
  AND "legacyId" LIKE subject || ':%'
  AND length("legacyId") > length(subject)+1;

ALTER TABLE "Question" ADD CONSTRAINT question_origin CHECK (
 (visibility='PRIVATE' AND "ownerId" IS NOT NULL AND "sourceType"<>'SYSTEM')
 OR (visibility<>'PRIVATE' AND "ownerId" IS NULL AND "sourceType"='SYSTEM' AND "sourceDocumentId" IS NULL)
);
ALTER TABLE "Assignment" ADD CONSTRAINT paper_version CHECK (
 ("teacherPaperId" IS NULL AND "paperOwnerId" IS NULL AND "teacherPaperRevision" IS NULL)
 OR ("teacherPaperId" IS NOT NULL AND "paperOwnerId" IS NOT NULL AND "teacherPaperRevision" IS NOT NULL AND "teacherPaperRevision">0)
);
ALTER TABLE "TeacherPaperItem" ADD CHECK (ordinal>=0 AND marks>0);
ALTER TABLE "GenerationJob" ADD CHECK (progress BETWEEN 0 AND 100 AND "jobType" IN ('AI','PDF'));

-- Nullable ownership of legacy groups cannot be checked by a composite FK alone.
CREATE FUNCTION check_material_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='ReadingGroup' THEN
   IF NEW."ownerId" IS DISTINCT FROM OLD."ownerId" THEN
     RAISE EXCEPTION 'Reading group ownership is immutable' USING ERRCODE='23514';
   END IF;
 ELSIF NEW."readingGroupId" IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM "ReadingGroup" g WHERE g.id=NEW."readingGroupId"
   AND g."ownerId" IS NOT DISTINCT FROM NEW."ownerId" FOR KEY SHARE
 ) THEN
   RAISE EXCEPTION 'Reading group owner mismatch' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER material_owner BEFORE UPDATE OF "ownerId" ON "ReadingGroup"
 FOR EACH ROW EXECUTE FUNCTION check_material_owner();
CREATE TRIGGER question_material_owner BEFORE INSERT OR UPDATE OF "ownerId","readingGroupId" ON "Question"
 FOR EACH ROW EXECUTE FUNCTION check_material_owner();
COMMIT;
