CREATE TABLE "ReadingGroup" (
    "id" TEXT PRIMARY KEY,
    "title" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "passages" JSONB NOT NULL,
    "contentHash" TEXT NOT NULL
);
CREATE TABLE "WritingPrompt" (
    "id" TEXT PRIMARY KEY,
    "title" TEXT NOT NULL,
    "genre" TEXT NOT NULL,
    "prompt" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL
);
ALTER TABLE "Question"
    ADD COLUMN "readingGroupId" TEXT,
    ADD COLUMN "readingOrdinal" INTEGER,
    ADD COLUMN "inputType" TEXT,
    ADD CONSTRAINT "Question_readingGroupId_fkey" FOREIGN KEY ("readingGroupId") REFERENCES "ReadingGroup"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "Question_readingGroupId_readingOrdinal_idx" ON "Question"("readingGroupId", "readingOrdinal");
