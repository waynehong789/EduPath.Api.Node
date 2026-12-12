CREATE TABLE "Classroom" (
    "id" TEXT PRIMARY KEY,
    "teacherId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "name" TEXT NOT NULL,
    "joinCodeHash" TEXT NOT NULL
);
CREATE UNIQUE INDEX "Classroom_joinCodeHash_key" ON "Classroom"("joinCodeHash");
CREATE INDEX "Classroom_teacherId_idx" ON "Classroom"("teacherId");

CREATE TABLE "ClassroomStudent" (
    "id" TEXT PRIMARY KEY,
    "classroomId" TEXT NOT NULL REFERENCES "Classroom"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "studentId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "approvedAt" TIMESTAMP(3)
);
CREATE UNIQUE INDEX "ClassroomStudent_classroomId_studentId_key" ON "ClassroomStudent"("classroomId", "studentId");
CREATE INDEX "ClassroomStudent_studentId_idx" ON "ClassroomStudent"("studentId");
