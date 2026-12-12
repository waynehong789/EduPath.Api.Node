# EduPath — Engineering handoff

Last reported status: 2026-11-24. This handoff records **user-reported progress** and earlier assistant-authored source, not a fresh audit of the GitHub repositories. Verify every claim against the current checkout before coding.

## Goal
Build an Australian primary/secondary school learning and testing platform for students, parents and teachers, with personalised assessment, progress, question banks and quality assurance. Brand: **EduPath**.

## Repositories and ownership
| Repository | Responsibility |
|---|---|
| `EduPath.Web.React` | React + TypeScript + Vite frontend |
| `EduPath.Api.Node` | Node.js + Express + TypeScript API; Prisma schema/migrations; seed; data access; question bank; review validation |
| `EduPath.DB.PostgreSQL` | Docker PostgreSQL and eventual AWS database infrastructure only |

Start with a modular monolith; do not split into microservices just for its own sake. AWS target region: Sydney (`ap-southeast-2`).

## Environment at last update
- Local: Windows/PowerShell, VS Code, Docker PostgreSQL, Python 3.12, Prisma Client 6.19.3.
- Database: `edupath`, schema `public`, previously at `127.0.0.1:5433` (verify actual values locally). `prisma migrate status` reported one migration, schema up to date.
- Backend: local API at port `4000`, `development auth=false`.
- Existing health route was reported as `GET /api/health`, not `GET /health`.
- `GET /api/me` with no token returned 401 `{ "error": "Sign in required" }`.
- Cognito: user reports real sign-up and sign-in working; Network Preview showed an authenticated `STUDENT` user. AWS Cognito User Pool and SPA client are already configured, but no identifiers/secrets are included here.
- The user reports Maths exam answer persistence, refresh/resume, server grading and personal results working end-to-end.
- `python scripts/validate_question_bank.py` passed: 290 unchanged legacy records, 0 modified/new. It is a structural/review gate, **not semantic validation of all legacy questions**.
- Previous Windows CP950 decoding failure was fixed by passing `encoding='utf-8'` when reading JSON. Check this fix is committed. Some environments require changing npm script from `python3` to `python` or using a cross-platform runner.
- No AWS RDS, production API hosting, or cloud deployment has been confirmed. Cognito alone is on AWS; database/API/frontend remain local.

## Top priorities
1. **Security verification**: use two distinct Cognito users simultaneously; confirm isolation of attempts/history; attempt to read/write another user's attempt ID and expect denial. Add repeatable integration tests.
2. Confirm migrations, seed data, role provisioning and API error handling against current checkout.
3. Improve student display name/profile (current API `displayName` appears to default to Cognito subject/UUID).
4. Migrate Thinking Skills, Reading (grouped multi-answer format) and Writing into the shared API + persistence model.
5. Build student analytics/weakness dashboard, then parent/teacher authorisation and classroom workflows.
6. Plan AWS infrastructure, privacy controls, and staged deployment after local checks pass.

## Question quality rules
- Existing repository `skills/SKILL.md` is the canonical question-generation/review specification; preserve it.
- All new/edited questions must be independently solved and every displayed option checked; explanations, stored answer-key indexes, ambiguity, and multi-part Reading group integrity must be verified.
- Store approval evidence and run the quality gate before publishing. Do not mark unchanged legacy content fully reviewed without evidence.

## Suggested first Codex task
Inspect this repository and the actual API routes; establish a two-user Cognito-backed integration/security test plan and implement automated ownership tests for attempts, answers, and history. Do not change production infrastructure. Report exact commands and test results.

## Safety/operations
- Do not commit `.env` values, access tokens, AWS keys, or student identifying data.
- No unreviewed destructive migrations or database resets.
- Do not claim AWS deployment or performance validation until tested.
