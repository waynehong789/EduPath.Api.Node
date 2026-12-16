-- Keep recipient links, immutable snapshots and graded history intact.
ALTER TABLE "Assignment" ADD COLUMN "deletedAt" TIMESTAMP(3);
