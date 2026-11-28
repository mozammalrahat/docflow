# Document extraction & review

PDFs go in, an LLM extracts typed values with a verbatim quote for each, and a reviewer approves or
corrects every value beside its source passage. When a revised PDF arrives, reviews whose evidence
didn't change carry over; only what changed goes back to the reviewer.

The original brief is in [docs/ASSIGNMENT.md](docs/ASSIGNMENT.md); the full design notes, including
the requirement-by-requirement reverse check, are in [docs/PLAN.md](docs/PLAN.md).

**Architecture:** [docs/architecture](docs/architecture/README.md) documents the system as built,
with diagrams: containers and modules, the data model and state machines, every HTTP request and
background process step by step (what each step reads, writes and locks, and what happens if it
fails), failure timelines backed by `scripts/chaos.mjs`, and cross-cutting views of locks, timeouts,
invariants, decision records and the 10,000-document target.

## Run it

```sh
cp .env.example .env        # then put your key in GEMINI_API_KEY
docker compose up
```

Open **http://localhost:8080**. Compose starts Postgres, Redis, a one-shot `migrate` container
(migrations + seed of version 1 of the three fixtures), the API, **two** worker replicas, and nginx
serving the UI (which proxies `/api` to the API). Only port **8080** is published, so nothing clashes
with a Postgres, Redis or dev server you already run; if 8080 itself is taken, use
`WEB_PORT=8081 docker compose up`.

> **Extraction uses Google Gemini.** If you don't have a key, a free one takes about a minute: sign
> in at [aistudio.google.com/apikey](https://aistudio.google.com/apikey), click **Create API key**,
> and paste it into `.env` as `GEMINI_API_KEY=…`. The free tier is far more than the sample documents
> need (one call of ~700 input tokens per document).

Without a key everything still starts; extractions end `failed: LLM_NOT_CONFIGURED`, which is a
decent demo of failure-as-a-state. Add the key, run `docker compose up -d worker`, and click **Retry**.

**What to click first**

1. **Invoice — Meridian Office Supplies.** Five values, each beside its quote; the quote is
   highlighted in the document text on the right. Approve all five (or correct one).
2. Back on the list, click **New version** on the invoice and pick `fixtures/documents/invoice-001.v2.pdf`.
   Within a few seconds the invoice shows **2 need review**: `due_date` and `total_amount`, each
   showing its v1 value and review. The other three are marked **Carried over**.
3. **Market report** has `median_household_income` under **Not found** — a gap with its reason.
   You can confirm it's missing or fill it in.
4. Use the **Version** dropdown to look at v1: read-only history, reviews intact.

**Break it on purpose.** `node scripts/chaos.mjs` runs the brief's failure scenarios against the
running stack and asserts the outcome (or name some: `node scripts/chaos.mjs kill-worker flushall`):

| Scenario       | What it does                                        | Asserts                                                                               |
| -------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------- |
| reextract      | approve v1 of the invoice, upload v2                | exactly `due_date`, `total_amount` pending; 3 carried over                            |
| instant-upload | time `POST /documents`                              | `202 queued` in < 1 s                                                                 |
| supersede      | upload v2 while v1 is still extracting              | v1 superseded, v2 extracted                                                           |
| kill-worker    | `docker compose kill worker` (SIGKILL) mid-LLM-call | completes after restart, no duplicate values                                          |
| redis-down     | stop Redis, upload, start Redis                     | upload still `202`; extracted after Redis returns                                     |
| pg-down        | stop Postgres, upload, start Postgres, upload again | readiness `503`; upload `503` (retryable), nothing written; recovers without restarts |
| flushall       | `FLUSHALL` + `docker compose restart`               | same documents, same values, nothing stuck                                            |

**Develop without Docker for the apps**

```sh
pnpm install && pnpm build
# docker-compose.dev.yml publishes Postgres, Redis and the API on localhost for local work
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d postgres redis migrate
export DATABASE_URL=postgres://app:app@localhost:5432/app REDIS_URL=redis://localhost:6379
export GEMINI_API_KEY=...                  # the apps don't read .env themselves
pnpm dev                                   # api :3000, worker, web :5173 (Vite proxies /api)

pnpm turbo run lint typecheck test build   # what CI runs
pnpm test:integration                      # real Postgres + Redis, in their own schemas
                                           # (db_it, api_it, worker_it): the stack's data is untouched
```

The raw prompt and response of every LLM attempt are in the `llm_calls` table:
`docker compose exec postgres psql -U app -c "select attempt, model, latency_ms, response from llm_calls order by created_at desc limit 1"`.

## Monorepo layout

pnpm workspaces + Turborepo. Three deployables, five libraries:

```
apps/
  api        Fastify HTTP API              → contracts, core, db, queue
  worker     BullMQ consumer + reconciler  → core, db, extraction, queue
  web        React (Vite) review UI        → contracts ONLY (lint-enforced)
packages/
  core       pure domain logic: text normalisation, evidence validation, value
             normalisation, carry-over, progress. No I/O, no deps.
  extraction PDF → text (unpdf), Gemini provider, prompt + response schema, error classification
  db         Prisma schema + migrations, and every state transition as a function
             (claimRun, commitRun, addVersion, submitReview, reconcile …)
  queue      queue name, job schema ({ runId } only), idempotent dispatch
  contracts  zod DTOs for the HTTP API, shared by api and web
```

Why this split:

- **The risky logic is pure.** Evidence validation and carry-over decide whether a hallucination
  gets through or a reviewer's work is lost. They live in `core` with no I/O, so they're tested
  exhaustively against the real fixture text in milliseconds.
- **Every state transition lives in one place (`db`).** The API and worker call the same functions,
  each of which is a single transaction with the locks it needs. There's no "API writes it one way,
  worker another".
- **The web app can't reach the database.** It imports `contracts` only, and an ESLint rule rejects
  imports of `db`, `queue` or `extraction` from `apps/web`.
- **Three deployables, not microservices.** API and worker scale independently (compose already runs
  two workers); splitting further would add network hops and distributed transactions to a problem
  whose correctness depends on single Postgres transactions.

`turbo.json` wires `generate` (Prisma client) → `build` / `typecheck` / `lint` / `test` along the
package graph, with caching; `test:integration` is uncached and needs `DATABASE_URL`/`REDIS_URL`.
CI (`.github/workflows/ci.yml`) runs format check, lint, typecheck, unit tests, build, integration
tests against service containers, and a Docker build.

## Schema

```
documents ─1:*─ document_versions ─1:1─ document_files (PDF bytes)
                     │
                     ├─1:*─ extraction_runs ─1:*─ llm_calls (prompt + raw response per attempt)
                     │
                     └─1:*─ extracted_values ─1:*─ value_reviews (append-only)
                                 └─ previous_value_id → same field in the baseline version
```

- **`documents`** has `current_version_id`. Its **status is derived** from the current version's latest
  run (`queued → queued`, `extracting → extracting`, `succeeded → extracted`, `failed → failed`), never
  stored, so it can't drift.
- **`document_versions`** has `version_no` (unique per document, assigned under a row lock),
  `file_sha256`, and **`parsed_text` — written once, never rewritten**, plus `parser_version`.
  Evidence for version N is validated, highlighted and compared against version N's own text forever,
  even if the parser library changes later.
- **`extraction_runs`** is the job ledger and the outbox: `status`, `attempt` (the fencing token),
  `max_attempts`, `lease_owner`, `lease_expires_at`, `last_dispatched_at`, `error_code/message`.
  A partial unique index allows **at most one queued / extracting / succeeded run per version**; failed
  runs don't count, so retry creates a new row and the failed attempt stays visible.
- **`extracted_values`** are **immutable LLM output**: `normalized_value`, `raw_value`, `evidence`
  with offsets into the version's text, or `is_gap` + `gap_reason`. **`UNIQUE (version_id, field_key)`**
  makes duplicate values impossible, not merely avoided. `change_kind`
  (`initial | unchanged | changed | added`) and `previous_value_id` record what carry-over decided.
  `review_state`, `review_carried` and `latest_review_id` are a denormalised view of the latest review,
  updated in the same transaction, so progress is a cheap count.
- **`value_reviews`** are **append-only**: `approve` or `correct` (+ `corrected_value`, `note`),
  `source = human | carry_over`, `carried_from_review_id`, and `client_request_id` (unique) for
  idempotent submits.

**Corrections are annotations, not overwrites.** The model's value and quote are never modified; a
correction is a review row beside it, and the API returns `effectiveValue` = correction ?? extracted
value. You can always see what the model said, what it cited, who changed it and why — and carry-over
compares _extracted_ values across versions (like with like) while carrying the _correction_ forward.

CHECK constraints guard the shapes the code relies on: a gap has a reason and no value; a `correct`
review has a value; a carried review points at its source; a lease exists iff the run is extracting.

## How extraction is coordinated

**One rule: Postgres is the truth for every state transition; Redis only says "go look at run X".**
A job's payload is `{ runId }` and nothing else. Every job in Redis can be lost, duplicated or
delivered late, and nothing breaks.

```
POST /documents ── one PG tx: document + version + file + run(queued) ──► 202 (≈70 ms)
        └─ after commit, fire-and-forget: queue.add({runId}, jobId = runId)   (2 s timeout)

worker ── claim: UPDATE run SET status=extracting, attempt=attempt+1, lease=now()+60s
          WHERE id=$1 AND status='queued' RETURNING attempt          ← the fencing token
      ├─ heartbeat every 15 s extends the lease (fenced on attempt); fails → abort the LLM call
      ├─ parse PDF once → version.parsed_text (write-once)
      ├─ Gemini call (logged to llm_calls) → validate every quote against parsed_text
      └─ commit, one tx: lock document row, check lease + attempt still ours,
                         insert values + carried reviews, run → succeeded

reconciler (in every worker, PG advisory lock so one runs at a time, every 10 s)
      ├─ extracting with expired lease → queued (or failed WORKER_LOST when attempts are spent)
      └─ queued and not dispatched in 30 s → dispatch again
```

What happens when something fails:

| Failure                                             | Outcome                                                                                                                                                                                                                        |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Redis down during upload                            | The upload commits to Postgres and returns `202`; the enqueue times out in the background. The reconciler dispatches the run once Redis is back. `/readyz` reports `degraded`, not down.                                       |
| `FLUSHALL`                                          | All jobs vanish. Queued runs are re-dispatched by the reconciler; an in-flight run either finishes (its commit is fenced in Postgres, not Redis) or its lease expires and it is re-queued.                                     |
| Worker killed mid-extraction (SIGKILL)              | Its lease expires after 60 s; the reconciler re-queues the run; another worker claims it with a higher `attempt`. If the dead worker were somehow still alive, its commit would fail the fence check.                          |
| `docker compose restart` (SIGTERM)                  | Workers stop taking jobs and get a 20 s grace period to finish; anything still running is aborted and **released** back to `queued` without spending an attempt, so it is picked up as soon as workers return.                 |
| Same job delivered twice                            | The second claim matches no `queued` row and is skipped. Even a racing commit hits `UNIQUE (version_id, field_key)` and the one-succeeded-run index.                                                                           |
| LLM 429 / 5xx / timeout                             | Retryable: the attempt is recorded and the run goes back to `queued` with backoff, up to `max_attempts` (3). Then `failed`.                                                                                                    |
| LLM 400 / auth / blocked / bad JSON, unreadable PDF | Permanent: the run is `failed` immediately with an error code the UI shows; **Retry** creates a new run.                                                                                                                       |
| Postgres down                                       | The API answers `503 DATABASE_UNAVAILABLE` (retryable, nothing written) and `/readyz` fails; workers can't claim or commit, so nothing is half-written. BullMQ retries the job; the reconciler covers anything lost meanwhile. |

The invariant: a run is never `extracting` without a live lease, and an expired lease always turns
into `queued` or `failed`. So no document can be stuck in `extracting`.

## Evidence validation

The LLM (Gemini, JSON-schema-constrained output) returns `{ value, evidence, gap_reason }` per field.
A value is only kept if its quote is found **verbatim** in the version's parsed text after a light,
case-sensitive normalisation (Unicode NFKC, curly → straight quotes, dash variants, NBSP, collapsed
whitespace). Nothing fuzzy: a near-match is a hallucination. An offset map points back to the raw text
for highlighting. Otherwise the field is stored as a **gap with a reason**:
`not_found` (the model says so), `not_returned`, `missing_evidence`, `evidence_too_short` (< 5 chars,
too ambiguous), `evidence_not_in_document`, `invalid_value_format` (e.g. money that isn't a number).

Values are normalised by type (money → `6126.45`, date → ISO, percent/number → decimal) so they can be
compared across versions. If a kept value doesn't literally appear inside its own quote (e.g. the quote
says "one-bedroom" and the value is "1BR"), it's still kept but flagged `value_not_in_evidence`; the
UI shows an amber chip.

## Open decisions and what I chose

**What "unchanged" means.** A field is unchanged between the baseline version and the new one when:

> both are gaps, **or** the normalised extracted values are equal **and** (the normalised quotes are
> equal **or** the old quote still appears verbatim in the new text).

- It's **position-independent**. Inserting "(REVISED)" in the header shifts every offset, so offsets
  and line numbers can't be used.
- The **"old quote still present"** clause absorbs LLM non-determinism: if the model quotes a slightly
  different passage for the same fact this time, the fact's original passage still being there is
  proof enough.
- Requiring the **value** to match as well means a changed number is never auto-carried, even if the
  model happened to cite an unchanged line.
- It compares **extracted** values, not corrected ones. If v1's value was corrected and v2 extracts
  the same thing from the same evidence, the correction carries over. If v2's document now says what
  the reviewer corrected it to, that's a change and the reviewer confirms it.
- The baseline is the **latest earlier version that extracted successfully**, so superseded or failed
  versions are skipped.

On the fixture this yields exactly `due_date` and `total_amount` pending. The new paragraph that
repeats "2025-09-14" doesn't disturb `issue_date`. It's unit-tested against the real parsed text of
both PDFs, and end-to-end by `chaos.mjs reextract`.

**A new version while the previous one is extracting: supersede.** Uploading v2 marks any in-flight
run of an older version `superseded` in the same transaction that creates v2. The old worker's next
heartbeat fails, it aborts the LLM call and writes nothing (the commit is fenced anyway). Reviewers
always work on the latest document, and no tokens are spent on a version nobody will review. v1 stays
in history as "superseded", and v2 carries over from the last version that _did_ succeed. Uploading
byte-identical content to the current version is deduplicated (`200`, no new version).

**Reviews only on the current version.** Older versions are read-only history (`409
VERSION_NOT_CURRENT`). Uploading a version, committing an extraction and reviewing all take the
document row lock, so a review either lands before v2 becomes current (and is carried over to it)
or is refused; it is never silently lost between versions. While v2 is extracting there is nothing
to review yet: v1 is read-only and v2's values arrive within seconds.

**Corrections: an annotation beside the value** (see Schema).

**Parsed text: stored per version, write-once,** with the parser version, rather than re-parsed on
demand. A parser upgrade must never silently change what v1's evidence is validated against.

**UI freshness: adaptive polling.** Every 2 s while anything on screen is queued or extracting, every
15 s otherwise (so other reviewers' work shows up), and paused while the tab is hidden. Extractions
take seconds and state changes are few. Polling survives API restarts without reconnect logic and
needs no extra infrastructure. SSE becomes worth it with many reviewers watching batches.

**Idempotent reviews.** The UI sends an `Idempotency-Key` per click and retries with the same key, so a
lost response never creates a second review.

**LLM: Google Gemini** (`gemini-3.5-flash-lite` by default, `GEMINI_MODEL` to change) via
`@google/genai`, with a JSON response schema that requires every field. SDK retries are off: retries
belong to the run ledger, where they're visible and bounded. Another vendor is one `LlmProvider`
implementation away.

**Libraries:** Fastify + zod, Prisma (raw SQL for claims, locks, partial indexes and CHECKs), BullMQ,
unpdf, React + TanStack Query + Vite.

## Tests

What's most likely to break, roughly in order:

- **`core` (unit):** evidence matching (normalisation, offsets, near-misses rejected), value
  normalisation, and the carry-over rule on the real v1/v2 invoice text: exactly two changed, the
  shifted text and the repeated date don't fool it, and corrections carry.
- **`db` (integration, real Postgres):** claim races, fencing, lease expiry, double commit blocked by
  constraints, supersede, dedupe, idempotent review replay, reconciler behaviour.
- **`worker` (integration, Postgres + Redis, fake LLM):** retryable vs permanent failures, attempt
  exhaustion, lost lease aborts without writing, graceful release, FLUSHALL recovery.
- **`api` (integration):** every endpoint and error code, multipart and PDF sniffing, 202-before-work,
  review on an old version rejected (`409 VERSION_NOT_CURRENT`).
- **`extraction`:** PDF text snapshot, Gemini response parsing and error classification.
- **`web`:** review ordering and overlapping highlight segments.
- **`scripts/chaos.mjs`:** the brief's failure scenarios against the real stack and real LLM.

## What I cut, and what's next

Cut deliberately:

- **Auth and reviewer identity.** Every review is by `reviewer`. Next: real users, with the reviewer
  on each review row (the column exists).
- **Rendering the PDF.** The UI shows the parsed text with highlights, which is what evidence is
  validated against. The original PDF is a click away.
- **OCR.** Scanned PDFs fail with `PDF_NO_TEXT`, a visible, permanent failure.
- **Search and filters** on the document list. (Pagination is done: keyset `?limit=&cursor=`, see
  [docs/bench/RESULTS.md](docs/bench/RESULTS.md).)
- **Browser end-to-end tests.** The UI logic that can break is unit-tested and the flows are covered by
  API tests and `chaos.mjs`. Next: a Playwright run of "upload v2 → 2 pending".
- **Deployment.**

Next, after those: keyboard-driven review (approve and jump to the next one), a "needs my review"
inbox across documents, and metrics on run age, failure codes and LLM cost per document.

## At 10,000 documents

- **Files:** PDF bytes move to object storage (S3/GCS, content-addressed); Postgres keeps metadata.
  `bytea` is fine for KB-sized fixtures, not for backups at scale.
- **LLM throughput:** provider rate limits become the bottleneck. Use a BullMQ rate limiter per API
  key, the Gemini Batch API for bulk backfills (cheaper, async), and context caching for the static
  prompt. Watch cost per document.
- **Bigger documents:** page-chunked extraction, with the page number on evidence. Validation via the
  offset map stays linear.
- **Reads:** the list is already keyset-paginated, with progress aggregated in SQL per page.
  Benchmarked at ~11 ms per page and > 100 rps at 100,000 documents, where the unpaginated version
  took 2.3 s at 10 k and failed above 32,767
  ([docs/bench/RESULTS.md](docs/bench/RESULTS.md)). Next: server-side "needs review" / type / status
  filters with their own keyset indexes.
- **Reconciler:** it already scans only active runs via partial indexes; add `SKIP LOCKED` batching
  and a dispatch epoch to avoid per-run Redis lookups.
- **UI:** SSE or WebSocket push once many reviewers watch large batches.
- **Tenancy and fairness:** `tenant_id` with row-level security and per-tenant queues, so one
  client's backfill can't starve another's uploads.
- **Observability:** OpenTelemetry traces api → queue → worker → LLM; alerts on queue depth, oldest
  queued run and failure rate.
