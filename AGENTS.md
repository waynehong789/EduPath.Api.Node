# EduPath API — Codex repository guidance

## Product and architecture
EduPath is a multi-user learning and assessment platform for Australian primary and secondary students, parents, and teachers. Current MVP is a modular Node.js + Express + TypeScript API with PostgreSQL and Prisma, authenticated using AWS Cognito. Do not describe this as a Ronald-only product.

This repository owns API code, business data access, Prisma schema, Prisma migrations, database seed data, question banks, validation scripts and the existing `skills/SKILL.md` rules. `EduPath.DB.PostgreSQL` owns DB infrastructure only; `EduPath.Web.React` owns the UI. Do not move business schema/migrations back to the infrastructure repo.

## Before making changes
1. Read `PROJECT_STATUS.md`, `README.md`, `package.json`, `prisma/schema.prisma`, and `skills/SKILL.md` (if present).
2. Inspect the actual code and scripts; do not assume file names, endpoints or commands are current just because they appear in project history.
3. Summarise intended changes and risks. Keep changes minimal and focused.

## Mandatory engineering rules
- Preserve multi-user isolation: all attempts, answers, history, and user-specific records must be scoped to the authenticated Cognito `sub` / server-side database user, never caller-provided user IDs.
- Verify Cognito JWTs server-side. Never trust client-provided roles or user identity. Never commit tokens, credentials, `.env`, database passwords, or secrets.
- Grade questions exclusively on the server. Do not expose answer keys before submission.
- Save attempt state and question order on the server. Prevent cross-user read/write, double submit and invalid state transitions.
- Treat question content changes as high risk. **Always** follow `skills/SKILL.md`, independently solve/check every newly added or modified question, test all answer choices for ambiguity, verify the answer key/explanation match, and run the repository quality gate. No approval record means do not publish.
- Legacy question content is not automatically educator-verified simply because the structural gate passes.
- Prisma migration and API changes should be reviewed together; avoid destructive database migrations without a reviewed rollback/back-up plan.
- Write or update automated tests for security boundaries and behavioural changes.

## Development and delivery
- Local PostgreSQL was previously reached at `127.0.0.1:5433` (confirm actual `.env`; do not hardcode this into production configuration).
- Prior local tests confirmed Prisma migration status, Cognito sign-up/sign-in, unauthorized `/api/me` returning 401, and Maths exam save/resume/submit/history. Re-run appropriate checks after changes.
- At completion, list files changed, commands actually executed and their results, untested areas, and any manual steps. Never report a test as passing unless it ran.
