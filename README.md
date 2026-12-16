# EduPath.Api.Node — REST API and business database ownership

This repository **owns** the Node.js/Express/TypeScript API, Prisma schema and migrations, question-bank JSON, seeding, and mandatory content-review Skill. It builds independently of `EduPath.DB.PostgreSQL`.

## Repository responsibilities

- `src/server.ts`, `src/auth.ts`, `src/db.ts`: HTTP API, authentication, Prisma access.
- `prisma/schema.prisma`, `prisma/migrations/`: canonical business data model and version-controlled migrations.
- `src/seed.ts`, `data/`: source questions and database import script for Maths, Thinking Skills, Reading and Writing.
- `skills/SKILL.md`, `skills/CONTENT_REQUIREMENTS.md`, `scripts/validate_question_bank.py`: mandatory question-review policy and validation gate.
- `.github/workflows/question-review.yml`: validates question modifications in pull requests.

## Local setup (Node 20+, npm, Python 3, Docker)

1. Clone `EduPath.Api.Node` and `EduPath.DB.PostgreSQL` (same parent folder is convenient, **not required**).
2. In `EduPath.DB.PostgreSQL`: `cp .env.example .env` and `docker compose up -d postgres`.
3. In **this** repository: `cp .env.example .env` and `npm install`.
4. `npm run db:generate`.
5. **New empty database only:** `npm run db:migrate -- --name init` (generates initial migration; commit it).
6. `npm run validate:questions` then `npm run db:seed`.
7. `npm run dev`; health endpoint: http://localhost:4000/api/health.
8. `npm run typecheck` and `npm run build` for build checks.

On Windows PowerShell use `Copy-Item .env.example .env`. Configure `DATABASE_URL` in this repo's `.env`; do not commit credentials.

`npm run db:seed` runs the question quality gate before writing to the database. It preserves the existing Maths import. Thinking Skills and Writing require valid `qualityReview` records. A Reading group is imported together with all of its answer slots once the shared material and every slot have valid review records. The seed prints imported totals and pending-review counts.

**Migration history note:** The earlier split repositories contained **no Prisma migration SQL**. This deliverable moves the actual schema into this repo and includes the migration lock; create and commit the initial migration using Prisma CLI against a **fresh** local database. For any database with existing tables/data, take a backup and baseline its current schema before running migrations. Never point `migrate dev` at production.

## Teacher AI drafts

The API and worker share PostgreSQL. No additional migration is required after Phase 03. Set `AI_PROVIDER=openai` in the API environment (default). Supported settings:

| AI_PROVIDER | API model setting and default | Worker configuration |
| --- | --- | --- |
| openai | OPENAI_MODEL=gpt-4.1-mini | OPENAI_API_KEY |
| gemini | GEMINI_MODEL=gemini-3.8-flash | GEMINI_API_KEY |
| ollama | OLLAMA_MODEL=llama3.2 | OLLAMA_BASE_URL=http://127.0.0.1:11434 |

Select an available model supporting structured JSON output. For Ollama, install the model on the worker host and start the local Ollama server. Only loopback URLs are accepted. Keep credentials out of Vite and version control.

Restart the API and worker after changing configuration. The API records provider and model on each new job, including single-question regeneration. Retries retain the original selection. Older jobs without a provider use OpenAI. No automatic failover occurs. If switching for privacy reasons, cancel old jobs before changing the configuration.

Build with `npm.cmd run build`. Run `npm.cmd start` and `npm.cmd run worker` in separate terminals in this directory. Rebuild and restart the worker after source changes. The web app uses **Create Paper → Generate with AI**. Review each generated question before approving the paper.

The worker sends teaching parameters, generated content, existing stems and any shared reading passage needed for regeneration to the selected provider. Keep personal data out of these fields. Each batch of up to ten items may use three model calls for generation, independent solving and explanation review. Up to two automatic retries are available per job. Manual retry resumes the gap and resets the retry budget. Cancelling prevents further writes but an in-flight call may still incur charges. Usage counters reflect committed batches, not a billing ledger.

If a task remains queued, check the worker process and its database connection. After a crash the lease expires in four minutes. For NOT_CONFIGURED, check the worker key or local endpoint, restart it and select **Retry missing questions**. Failed or incomplete jobs remain private drafts.

For isolated integration tests, use a disposable seeded local database, set `EDUPATH_DISPOSABLE_DB=yes`, stop any other worker on that database and run `node --test scripts/ai-generation.test.mjs` after building. Tests inject synthetic responses and require no provider key.

## Deployments

- `npm run db:deploy` applies reviewed, committed migrations using a restricted deployment job with network access to RDS.
- Apply backwards-compatible migrations before deploying API code that needs them; coordinate rollback and backups.
- `npm run build` generates Prisma Client from **local committed schema**, not from another repository.
- Configure Cognito JWKS verification, `DATABASE_URL` and `FRONTEND_ORIGIN`. Disable development authentication in production.
- `EduPath.DB.PostgreSQL` owns only the PostgreSQL infrastructure, RDS configuration and operational documentation.

## API

`GET /api/health`, `GET /api/me`, `GET /api/tests`, `POST /api/attempts`, `GET /api/attempts/:id`, `PATCH /api/attempts/:id/answers`, `POST /api/attempts/:id/submit`, `GET /api/me/results`.

Every attempt is scoped to its authenticated user. Question answers are returned only after submission/expiry, and snapshots preserve historical grading. Legacy questions are not automatically certified as independently reviewed.
## Removing classroom assignments

Deploy migration `20261216010000_assignment_withdrawal` before starting the updated API. On Windows stop the API and worker using this checkout before regenerating Prisma. Check the database target and backup, run `npm.cmd run db:deploy` and `npm.cmd run build`, then restart both services.

The classroom owner can use **Manage assignments → expand a task → Delete assignment**. DELETE /api/assignments/:id sets Assignment.deletedAt for the entire assignment. It removes the task from both lists, closes the assignment report and stops unfinished attempts. Completed results remain available in individual result history. Keep the original paper, snapshots and recipient links. An older API ignores the withdrawal flag and can expose deleted tasks again. Preserve the column and withdrawal checks during rollback.

## Teacher PDF imports

For Reading papers, the importer looks for passage headings and blocks of prose between question groups. Check the linked question numbers in **Reading passages** and adjust the passage selector on each question. Changes to a passage require a new review of its linked questions. Existing papers keep their saved associations. Use **Rescan into new draft** to import an older PDF with the new grouping rules.

Run the API and worker from this directory with the same private filesystem and Python environment. Tested on 64-bit Windows with Python 3.12. Install the local decoder and OCR dependencies before enabling uploads.

```powershell
python -m pip install --target .venv/Lib/site-packages -r scripts/requirements-pdf.txt
Invoke-WebRequest -UseBasicParsing -Uri https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/eng.traineddata -OutFile .venv/eng.traineddata
if ((Get-FileHash .venv/eng.traineddata).Hash -ne '7D4322BD2A7749724879683FC3912CB542F19906C83BCC1A52132556427170B2') { throw 'Unexpected OCR model checksum' }
python scripts/test_pdf_import.py
npm.cmd run build
npm.cmd run worker
```

For English scans with invisible OCR text, the worker uses PyMuPDF with local Tesseract data. PDF_TESSDATA can point to another directory containing eng.traineddata. Without that file the worker falls back to RapidOCR. Use **Rescan into new draft** to compare a fresh local extraction with an existing paper. Both drafts reference the same original. Check flagged near-duplicate pages and additional passages before approval.

Set PDF_PYTHON to override the Python executable. PDF_STORE defaults to .private-pdf under the API working directory. Restrict access to the service accounts, keep the directory outside static hosting and use an encrypted volume. The API and worker need read/write access. The worker removes expired originals and cached page text hourly after 30 days. A teacher can delete them earlier. Drafts, source references and snapshots remain. Preview returns one authenticated, uncached PNG per request.

Upload raw application/pdf to POST /api/teacher/documents, then send documentId, title, subject and optional start, end, answers (auto, yes or none), yearLevel and durationMinutes to POST /api/teacher/papers/from-pdf. Limits are 25 MiB, 50 pages, 150 questions, 2 GiB per decoder, 20 seconds for inspection or preview and 155 seconds for extraction. Use smaller ranges if processing times out. Retry before editing. Verify original numbering, every option, answers and missing material before confirming the source. You can approve each saved question independently. Paper approval requires every question to be approved and the PDF source to be confirmed.

The extractor targets numbered English multiple-choice papers with A. or A) options and separate numbered keys. OCR runs locally. AI assistance is off by default. Only an explicit boolean useAI=true on POST /api/teacher/papers/from-pdf sends extracted stems and options to the configured solver. Retries keep the initial choice. Without AI, extracted keys are retained and teachers supply missing answers. Explanations are optional. Restart both the API and worker after upgrading. Use de-identified material. Review decoder licensing, process isolation, storage permissions and service capacity before production deployment.
