# Compliance audit against the assignment brief

**Audited:** `c9ad2bc` (`main` = `origin/main` = `feat/scaffold`), 28 Nov 2026.
**Method:** every requirement in [ASSIGNMENT.md](ASSIGNMENT.md) traced to code and tests, then
verified live on a **fresh clone of the public repo** (`github.com/mozammalrahat/docflow`) brought up
with `docker compose up` on **empty volumes** and a real Gemini key. On that stack I ran
`scripts/chaos.mjs` (7 scenarios) plus 17 extra probes written for this audit, covering brief wording
the chaos script doesn't test verbatim. CI on GitHub is green for this commit (Linux, clean install).

## Verdict

**Every hard requirement is met and verified live.** No requirement is missing or failing.

The remaining risks are about **the grader's machine, not the code**:

- **A1:** host ports may already be taken there.
- **A2:** the grader may not have a Gemini key.

Both can stop a reviewer from seeing the work at all, so they are worth fixing before submitting.

| Severity      | Findings                   |
| ------------- | -------------------------- |
| High (risk)   | A1, A2                     |
| Medium        | A3                         |
| Low / nits    | A4, A5, A6                 |
| Your to-dos   | S1 (gist), S2 (video), S3 (live link, optional) |

## Fixes applied after the audit

| Finding | Status | What changed | Verified |
| ------- | ------ | ------------ | -------- |
| **A1** ports | ✅ Fixed | `docker-compose.yml` publishes only the UI (`${WEB_PORT:-8080}`). Postgres, Redis and the API stay on the compose network. New `docker-compose.dev.yml` publishes 5432/6379/3000 on loopback for local development; README and architecture docs updated. | Occupied host ports 5432, 6379 and 3000 with a throwaway container, then `docker compose up`: stack healthy, `/readyz` ok. Integration tests pass through the dev file (3/3 full runs). |
| **A2.1** key note | ✅ Fixed | README "Run it" explains how to get a free Gemini key in about a minute and what it costs. | — |
| **A3** previous review | ✅ Fixed | Changed values now show the previous value, how it was reviewed (approved / corrected from the extracted value / confirmed missing), who reviewed it (or that it was itself carried over), the **note**, the old quote, and the old gap reason. | Browser: "In v1: $5,230.30 (corrected from $5,230.29) · Reviewed by reviewer — note: Rounding agreed with vendor". |
| **A6** test attribution | ✅ Fixed | README: the old-version review case is listed under the `api` tests. | — |
| **A4** 503 on DB outage | ✅ Fixed | `isDatabaseUnavailable()` in `@app/db` (Prisma P1001/P1002/P1008/P1017/P2024/P2028, init errors); the API answers `503 DATABASE_UNAVAILABLE` with `Retry-After: 5`. Other errors stay a generic 500. New unit tests; chaos `pg-down` now asserts 503. | `chaos pg-down`: upload → `503 DATABASE_UNAVAILABLE`, 4 → 4 documents, recovered without restarts. |

Still open: **A2.2/A2.3** (live link or a second LLM provider), **S1** gist, **S2** video, **S3** deploy.

## Live verification on a fresh clone

**Startup.** `docker compose up` built and started cleanly in about 4.5 min (cold build).

- `migrate` applied migrations and printed
  `seed: created [doc-invoice-001, doc-lease-001, doc-report-001]`.
- All three documents reached **extracted** with no manual step.
- The market report has 1 gap (`median_household_income`).
- Only version 1 of each document was seeded.

**`scripts/chaos.mjs`: 7/7 passed**

| Scenario       | Result on the fresh stack                                                  |
| -------------- | -------------------------------------------------------------------------- |
| reextract      | after v2: pending = `due_date`, `total_amount`; carried over = 3           |
| instant-upload | `POST /documents` → 202 in 71 ms, status `queued`                          |
| supersede      | v2 accepted, 1 run superseded; versions `v1:superseded v2:succeeded`       |
| kill-worker    | SIGKILL all workers mid-extraction → extracted on attempt 2, 6 values      |
| redis-down     | `/readyz` 200 degraded; upload 202 in 77 ms; extracted after Redis returned |
| pg-down        | `/readyz` 503; upload refused; 7 → 7 documents; recovered without restarts |
| flushall       | FLUSHALL + `docker compose restart`: documents 8 → 8, values 42 → 42       |

**Audit probes: 17/17 passed**

| Probe (brief wording)                                   | Result                                                            |
| ------------------------------------------------------- | ----------------------------------------------------------------- |
| `docker compose restart` while a document is extracting | caught `extracting` → `extracted`, 5 values, no duplicates        |
| FLUSHALL while extracting, then restart                 | caught `extracting` → `extracted`, 5 values                       |
| Impatient user: same bytes uploaded again               | 200 `deduplicated: true`, no new version                          |
| Impatient user: retry on an extracted document          | 409 `NOT_RETRYABLE`                                               |
| Double-submitted review (same Idempotency-Key)          | 201 then 200, same review id                                      |
| Correction without a value                              | 400 `INVALID_REQUEST`                                             |
| Correction of the wrong type (`"lots"` for money)       | 422 `INVALID_CORRECTION`                                          |
| Correction lives beside the value                       | `value` unchanged, `effectiveValue` = correction, history = 2     |
| Older version read-only but queryable                   | v1: 5 values, reviews intact; review on v1 → 409 `VERSION_NOT_CURRENT` |
| `GET /documents/:id/progress`                           | `{pending 2, approved 0, corrected 0, carriedOver 3, …}`          |
| Non-PDF upload                                          | 415 `NOT_A_PDF`                                                   |
| Unknown document type                                   | 400 `INVALID_TYPE`                                                |
| Corrupt PDF (passes the magic-byte check)               | 202, then visibly `failed` `PDF_INVALID`                          |
| Unknown document                                        | 404 `DOCUMENT_NOT_FOUND`                                          |
| LLM error (worker run with an invalid key)              | `failed` `LLM_REQUEST_REJECTED` with Gemini's message              |
| Retry after fixing the LLM                              | Retry 202 → `extracted`, 5 values                                 |
| Nothing stuck at the end                                | 12 documents, statuses only `extracted` / `failed`                |

**Other checks**

- **UI upload:** uploaded a v2 through the list row's file input. The row went Extracting → Extracted
  with "5 need review", and the "Version 2 uploaded." notice appeared.
- **Secrets:** the API key appears in none of the 14 `llm_calls` rows (request, response or error)
  and not in the api or worker logs.
- **Git hygiene:**
  - no secrets anywhere in git history
  - no `.env` or `.jsonl` files are tracked
  - no AI attribution in any commit; all 19 commits are yours
  - the only other author is Lomi's own template commit

## Requirement-by-requirement

✅ met and verified · ⚠️ met, with a finding below

### 0. Monorepo

| Requirement                                              | Status | Evidence                                                                                          |
| -------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------- |
| Single monorepo, Turborepo on pnpm workspaces            | ✅     | `pnpm-workspace.yaml`, `turbo.json`, `packageManager: pnpm@9.15.0`                                |
| Pipeline really does build, test and lint via `turbo.json` | ✅   | `generate → build/typecheck/lint/test` along `^` deps, cached; CI runs `turbo run lint typecheck test build` |
| Deliberate package boundaries                            | ✅     | 3 apps + 5 packages; `web` → `contracts` only, enforced by ESLint `no-restricted-imports`         |
| One `docker compose up` at the root starts everything    | ✅     | Verified on a fresh clone; since **A1** only port 8080 is published                               |

### 1. API

| Requirement                                         | Status | Evidence                                                                                 |
| --------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------- |
| `POST /documents` (type + file)                     | ✅     | `apps/api/src/routes/documents.ts`; 202 + `Location`                                     |
| `POST /documents/:id/versions`                      | ✅     | Same file; 202, or 200 when deduplicated                                                 |
| `GET /documents/:id`: current version, status enum, values | ✅ | status ∈ `queued, extracting, extracted, failed` (derived from the latest run)          |
| `POST /values/:id/review`: approve or correct        | ✅     | `routes/values.ts`; annotation model, consistent in API and UI                           |
| `GET /documents/:id/progress`: pending / approved / corrected / carried-over | ✅ | Live probe above                                                  |
| Postgres is the system of record                    | ✅     | Documents, files, parsed text, runs, values, reviews and LLM calls are all in Postgres   |
| Redis-backed job queue                              | ✅     | BullMQ; payload is `{ runId }` only                                                      |
| Redis/Postgres consistency when one fails           | ✅     | Run row as outbox + reconciler + leases with fencing; chaos `redis-down`, `pg-down`, `flushall` |

### 2. Extraction

| Requirement                                         | Status | Evidence                                                                              |
| --------------------------------------------------- | ------ | ------------------------------------------------------------------------------------- |
| LLM-based, structured output, expected fields       | ⚠️     | Gemini with a JSON schema built from the field catalogue. **A2:** graders need a Gemini key |
| Upload feels instant, never waits for the LLM       | ✅     | 71–77 ms, even with Redis down                                                        |
| Restart or kill doesn't lose work; never stuck in `extracting` | ✅ | Leases + reconciler + graceful release; restart, kill and FLUSHALL probes          |
| Same version twice → no duplicate values            | ✅     | `UNIQUE(version_id, field_key)`, one-active-run partial index, fenced commit; kill-worker and probes |
| Failure is a state, retryable                       | ✅     | `PDF_INVALID`, `LLM_REQUEST_REJECTED` → `failed` → Retry → extracted                   |
| FLUSHALL is not a disaster                          | ✅     | Chaos `flushall` and the mid-extraction probe                                         |
| Evidence verbatim in this version's parsed text, else a gap (`value: null` + reason) | ✅ | `packages/core/src/evidence.ts`; tests include a paraphrased quote → gap and a v1 quote → gap when extracting v2 |
| Field not found → gap with reason, never a guess    | ✅     | Market report `median_household_income`                                               |
| Version N validates against N's text after N+1 exists | ✅   | `parsed_text` is write-once per version (DB test)                                     |
| Prompt and raw response stored per extraction       | ✅     | `llm_calls`: request, response or error, tokens and latency per attempt              |

### 3. Re-extraction and carry-over

| Requirement                                             | Status | Evidence                                                                 |
| ------------------------------------------------------- | ------ | ------------------------------------------------------------------------ |
| Unchanged evidence keeps its review, marked carried over | ✅    | `carry_over` review rows; "Carried over" chip                            |
| Changed → pending, previous value and review shown      | ✅     | Value, review action, reviewer, note and old quote (fixed in **A3**) |
| Nothing deleted; older versions queryable               | ✅     | No delete or truncate anywhere in app code; `GET /documents/:id/versions/:n`; probe |
| New version while extracting: a documented policy       | ✅     | Supersede (README + chaos `supersede`)                                   |
| Revised invoice → exactly the 2 changed values          | ✅     | Live: `due_date`, `total_amount`; unit + DB + chaos tests                |
| "Unchanged" holds when the text shifts                  | ✅     | Position-independent rule, explained in the README                       |

### 4. Review UI

| Requirement                                             | Status | Evidence                                                                 |
| ------------------------------------------------------- | ------ | ------------------------------------------------------------------------ |
| List: status, current version, review progress          | ✅     | Status badge, `v{n}`, segmented bar, "N need review"                     |
| Polling / streaming choice justified                    | ✅     | Adaptive polling, reasoned in the README                                 |
| Each value beside its source quote (+ highlight)        | ✅     | Quote on the card; highlighted in the document text                      |
| Approve / correct; correction needs a value, note optional | ✅  | Verified in the browser; server validates by field type                  |
| Gaps visible with reasons                               | ✅     | "Not found" group with reason and detail                                 |
| Carried-over vs newly pending; changed shows previous   | ✅     | "Carried over" chip; previous value and full review (**A3**)            |
| Clear within 5 seconds                                  | ✅     | Needs review first (changed on top), then gaps, then reviewed collapsed  |

### 5–7. Running, tests, README

| Requirement                                           | Status | Evidence                                                              |
| ----------------------------------------------------- | ------ | --------------------------------------------------------------------- |
| `docker compose up` runs migrations and seeds v1 fixtures | ✅ | Fresh-clone log above                                                 |
| Live link if deployed                                 | —      | Optional; not deployed (**S3**)                                       |
| Tests on what's most likely to break                  | ✅     | Unit (core, extraction, web, queue), integration on real PG + Redis (db, worker, api), chaos script; CI green |
| README: all 7 required sections                       | ✅     | Run + click first, layout, schema, coordination, decisions, cuts, 10k docs; **A6** is one wrong attribution |

### Rules and submission

| Item                                      | Status | Notes                                                       |
| ----------------------------------------- | ------ | ----------------------------------------------------------- |
| Session logs as a public gist             | ⏳ S1  | Yours to do; don't commit `.jsonl` files (none are)         |
| No raw logs in the repo                   | ✅     |                                                             |
| Repo link reachable by others             | ✅     | `github.com/mozammalrahat/docflow` returns 200 without signing in |
| Video                                     | ⏳ S2  | Optional bonus; `chaos.mjs` makes a good live demo          |
| Deadline                                  | ⏳     | **Today, 28 Nov 2026, 23:59 UTC**                           |

## Findings

### A1 — High (grader risk) — ✅ fixed: published host ports can make `docker compose up` fail

`docker-compose.yml` publishes Postgres `127.0.0.1:5432`, Redis `127.0.0.1:6379`, the API
`127.0.0.1:3000` and the UI `8080`. A reviewer with a local Postgres, Redis or a dev server on 3000
(all common) gets `port is already allocated`, and the stack doesn't start. That fails the one command
the brief says must work. The app only needs `8080`; the other ports exist for local development and
integration tests.

**Fix:** publish only `8080` by default. Move the 5432, 6379 and 3000 mappings to a
`docker-compose.dev.yml` used as `docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d
postgres redis`, and update the README's dev section. CI uses its own service containers, so it is
unaffected. About 10 minutes.

### A2 — High (grader risk) — ✅ option 1 done: extraction needs a Gemini key

The brief says to "bring your own provider". Reviewers are likely to have Anthropic or OpenAI keys,
not Gemini ones. Without one, every document ends `failed: LLM_NOT_CONFIGURED`. That is correct
failure-as-a-state behaviour, but it means nothing can be reviewed or re-extracted. Options, from
cheapest:

1. **README note (5 min):** a free Gemini key takes about a minute at aistudio.google.com; say so
   right under "Run it".
2. **Deploy (S3):** a live link lets reviewers click around with your key.
3. **Second provider (about 1 h):** an Anthropic or OpenAI `LlmProvider`, picked by whichever key is
   set. The `LlmProvider` interface already isolates this.

Recommendation: do 1 now; do 2 or 3 if time allows.

### A3 — Medium — ✅ fixed: the previous version's review is only partly shown on changed values

For a changed value, the card shows "In v1: $5,230.29 (approved)", or the corrected value with
"(corrected by reviewer)". It does **not** show the previous review's **note**, and for a correction
it doesn't show the originally extracted value. The brief asks for "the previous version's value and
review shown beside it". The API already returns `previous.review.note`, `previous.value` and
`previous.effectiveValue`, so this is a UI-only change of a few lines in `PreviousLine`
(`apps/web/src/components/ValueCard.tsx`).

### A4 — Low — ✅ fixed: an unavailable database returns 500 rather than 503

With Postgres down, uploads fail with `500 INTERNAL_ERROR`. The behaviour is right (nothing is
written, and readiness reports down), but `503 SERVICE_UNAVAILABLE` would tell clients to retry.
Optional: map Prisma connection errors (`P1001`/`P1002`/`P2024`) to 503 in `installErrorHandler`.

### A5 — Low: notes are only collected for corrections

The API accepts a note on approve, but the UI only offers one when correcting. That matches the
brief ("corrections need a value and optionally a note"), so this is noted, not a defect.

### A6 — Low (docs) — ✅ fixed: one test attribution in the README is wrong

README "Tests" lists "review on an old version rejected" under `db` integration tests. That case is
tested in the `api` integration tests (and verified live). Move the phrase to the `api` bullet.

### Notes (no action needed)

- **"Verbatim" means verbatim after light normalisation:** NFKC, quote and dash glyphs, NBSP,
  collapsed whitespace; still case-sensitive and never fuzzy. PDF text extraction inserts line breaks
  mid-sentence, so byte-exact matching would reject true quotes. The README documents this.
- **Gap details explain the rejection.** For `invalid_value_format`, the detail repeats the model's
  rejected text (for example `not a single date: "11/13/2025"`). The value itself is `null` and never
  used. This is deliberate, so the reviewer can see why the field is empty.

## Suggested order before submitting

1. **A1** (ports) and **A2.1** (README key note): small changes that protect the first impression.
2. **A3** (previous review note): directly named in the brief.
3. **A6**, then **A4** if there's time.
4. **S1** gist, **S2** video, **S3** deploy (optional), and submit before 23:59 UTC.
