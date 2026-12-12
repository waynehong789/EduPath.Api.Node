CREATE TABLE "Assignment" (
    "id" TEXT PRIMARY KEY,
    "classroomId" TEXT NOT NULL REFERENCES "Classroom"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "title" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "mode" "TestMode" NOT NULL,
    "minutes" INTEGER NOT NULL,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "paper" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "Assignment_classroomId_createdAt_idx" ON "Assignment"("classroomId", "createdAt");

CREATE TABLE "AssignmentRecipient" (
    "id" TEXT PRIMARY KEY,
    "assignmentId" TEXT NOT NULL REFERENCES "Assignment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "membershipId" TEXT REFERENCES "ClassroomStudent"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AssignmentRecipient_assignmentId_membershipId_key" ON "AssignmentRecipient"("assignmentId", "membershipId");
CREATE INDEX "AssignmentRecipient_membershipId_idx" ON "AssignmentRecipient"("membershipId");

ALTER TABLE "Attempt" ADD COLUMN "assignmentRecipientId" TEXT REFERENCES "AssignmentRecipient"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "Attempt_assignmentRecipientId_key" ON "Attempt"("assignmentRecipientId");
