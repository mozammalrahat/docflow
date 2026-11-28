# Architecture documentation — plan

> **Status: complete.** All six phases are done. The documents are indexed in [README.md](README.md).
> Final verification (phase F): 52 diagrams across 37 files render with Mermaid CLI; 192 links,
> anchors and line references resolve; 110 test names cited in the docs exist in the test suites.
> One finding (stored XSS via the original-PDF endpoint) was fixed in its own commit during the work;
> the rest are listed in the index.

Goal: a reader with no context can follow **every request and every background process** from the
browser click to the database row and back, see **what happens at each step**, which **transaction
and lock** it runs under, and **what happens if that step fails**. The documentation describes the
system as built (commit `82380b1` and later), not as intended. Every claim links to the code that
implements it and the test that proves it.

Everything lives in `docs/architecture/`. Nothing here changes runtime code.

---

## 1. Format decisions

| Decision     | Choice                                                                   | Why                                                                                                                         |
| ------------ | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Diagram tool | **Mermaid inside Markdown**                                              | Renders natively on GitHub where reviewers read it; diffable text, so it's reviewed and versioned like code; no binary assets. |
| Views        | **C4** for structure (context → containers → components), **sequence diagrams** for requests, **state diagrams** for lifecycles, **flowcharts** for decision logic, **ER** for the schema | Each question gets the diagram type that answers it best; mixing them on one canvas is what makes architecture diagrams unreadable. |
| Granularity  | One file per request or process                                          | Each flow is reviewable alone and linkable from the README, PRs and the video.                                              |
| Step detail  | Every sequence diagram uses `autonumber`; a **step table** below it explains each number | Diagrams show *who talks to whom*; the table carries *what, data, tx/lock, failure*. Cramming that into notes makes diagrams unreadable. |
| Verification | Render every diagram with `@mermaid-js/mermaid-cli` (run from the scratchpad, not added to the repo) and check each code reference resolves | A diagram that doesn't render, or points at code that moved, is worse than none. |

### Per-flow template (every `flows/*.md` file follows it)

1. **Trigger** — who/what starts it (user click, timer, process signal) and the entry point.
2. **Sequence diagram** — participants: Browser · nginx · API · Postgres · Redis/BullMQ · Worker · Gemini (only those involved).
3. **Step table** — `# | Component | What happens | Reads / writes | Tx · lock | If this step fails →`.
4. **Responses** — status codes and bodies, including every error code.
5. **Guarantees** — the invariants this flow upholds (e.g. "upload never waits for Redis").
6. **Code** — `file:line` links for each step.
7. **Tests** — which unit/integration/chaos tests cover it.

---

## 2. Target folder layout

```
docs/architecture/
  README.md                      index, legend (colours, arrow meanings), reading order
  PLAN.md                        this file
  01-system-context.md           C4 L1: reviewer, uploader, the system, Gemini
  02-containers-deployment.md    C4 L2: nginx, api, worker×2, postgres, redis, migrate; ports, networks,
                                 compose startup order and health gates
  03-components-modules.md       C4 L3: packages and allowed dependency directions (incl. the lint fence)
  04-data-model.md               ER diagram, every constraint and index, and which invariant each enforces
  05-state-machines.md           run lifecycle, derived document status, value review state, version history
  flows/
    R1-upload-document.md        POST /documents
    R2-upload-version.md         POST /documents/:id/versions (new / dedupe / supersede branches)
    R3-list-documents.md         GET /documents
    R4-get-document.md           GET /documents/:id and /versions/:n (how the detail is assembled)
    R5-get-file.md               GET /documents/:id/versions/:n/file
    R6-get-progress.md           GET /documents/:id/progress
    R7-retry.md                  POST /documents/:id/retry
    R8-review-value.md           POST /values/:id/review (approve / correct / replay / not-current)
    R9-health.md                 GET /healthz, /readyz (ok / degraded / down)
    B1-dispatch.md               API → BullMQ → worker delivery; jobId = runId idempotency
    B2-process-run.md            claim → heartbeat → parse → LLM → validate → fenced commit
    B3-evidence-validation.md    flowchart: LLM candidate → value or gap (with reasons)
    B4-carry-over.md             flowchart: baseline lookup and the "unchanged" rule per field
    B5-reconciler.md             leader election, lease expiry, re-dispatch
    B6-shutdown.md               SIGTERM → grace → abort → release
    B7-startup-migrate-seed.md   compose order, migrations, idempotent seed
    U1-ui-polling.md             adaptive polling, cache invalidation after mutations
    U2-reviewer-journey.md       end to end: approve v1 → upload v2 → exactly 2 pending
  failures/
    F1-redis-down.md             upload during Redis outage → recovery
    F2-flushall-restart.md       FLUSHALL + restart → nothing lost
    F3-worker-killed.md          SIGKILL mid-LLM call → lease expiry → attempt 2
    F4-superseded-mid-run.md     new version during extraction → abort, nothing written
    F5-llm-errors.md             retryable vs permanent classification → backoff or failed
    F6-duplicate-delivery.md     same job twice / racing commits → constraints stop it
    F7-postgres-down.md          what degrades, what stops, what recovers
  cross-cutting/
    X1-transactions-and-locks.md matrix: function × tx boundary × lock (FOR UPDATE / FOR SHARE /
                                 advisory) × fencing check
    X2-timing-budget.md          timeline of lease 60 s, heartbeat 15 s, reconcile 10 s, re-dispatch 30 s,
                                 grace 20 s, LLM timeout 90 s, dispatch timeout 2 s, tx timeout 15 s
                                 and why the ratios matter (heartbeat ≤ lease/2, etc.)
    X3-invariants.md             invariant → enforced by (code / constraint) → proven by (test)
    X4-decisions.md              ADRs: 3 deployables; PG truth / Redis wake-up; annotation corrections;
                                 supersede; stored parsed text; polling; Gemini; "unchanged" rule
    X5-scaling-10k.md            target architecture at 10,000 documents, diffed against today
```

36 documents. The README's existing diagrams stay, and it gains a link to `docs/architecture/README.md`.

---

## 3. What each diagram must show

### Structure

- **01 Context**: actors (reviewer, uploader), the system as one box, Gemini as the only external
  dependency, and the data crossing each boundary (PDF in, parsed text out to Gemini, JSON back).
- **02 Containers**: every compose service with port, image target, replicas, restart policy and
  health check; protocol on each arrow (HTTP, SQL over TCP 5432, RESP over 6379, HTTPS to Gemini);
  a second diagram showing **startup order**: postgres/redis healthy → migrate exits 0 → api/worker →
  web.
- **03 Modules**: the `@app/*` dependency graph with the forbidden edges drawn dashed red (web → db/
  queue/extraction), and what each package owns. Marks which packages are pure (core) and which do I/O.
- **04 Data model**: ER with cardinalities; then a table of every unique index, partial index and
  CHECK constraint, each mapped to the brief requirement it protects.
- **05 State machines**: `extraction_runs.status` with every transition labelled by the function
  that performs it (`claimRun`, `failAttempt`, `releaseRun`, `reconcile`, `addVersion`…); document
  status as a derivation table; value `review_state` / `review_carried`.

### Requests (R1–R9)

Each shows the path **Browser → nginx (`/api` rewrite) → Fastify (validation, error handler) →
`@app/db` function → Postgres**, and for writes the post-commit dispatch to Redis. Branches
(`alt` blocks) for every distinct outcome, e.g. R2 has three: new version, deduplicated (200),
supersede in-flight run (202 + `supersededRuns`). R8 has four: approve, correct (with type
normalisation), idempotent replay (200), and 409 when the value isn't on the current version.

### Background (B1–B7)

B2 is the centrepiece: worker, Postgres, Gemini and the heartbeat timer as **parallel lanes**
(`par` block), showing where the AbortController can cut the LLM call (lease lost, superseded,
shutdown) and the single commit transaction with its lock and fence check.

### Failures (F1–F7)

Each failure gets a **timeline** sequence diagram: normal state → fault injected → what each
component observes → recovery mechanism → end state, plus the matching `chaos.mjs` scenario and its
assertion. The goal is to make "it never breaks" checkable rather than claimed.

### Cross-cutting (X1–X5)

X1 and X3 are the documents a senior reviewer will check first: **every lock and every invariant in
one place**, each with its code and test link.

---

## 4. Worked example — the standard every flow file will meet

### R1 — `POST /documents`

**Trigger:** the reviewer submits the upload form (type, optional title, PDF). Entry point
`apps/api/src/routes/documents.ts` → `app.post('/documents')`.

```mermaid
sequenceDiagram
  autonumber
  actor U as Reviewer
  participant B as Browser (React)
  participant N as nginx
  participant A as API (Fastify)
  participant P as Postgres
  participant R as Redis (BullMQ)
  participant W as Worker

  U->>B: choose type + PDF, click Upload
  B->>N: POST /api/documents (multipart)
  N->>A: POST /documents (prefix stripped)
  A->>A: stream multipart, ≤10 MB, sniff %PDF- bytes, validate type
  A->>P: BEGIN
  A->>P: INSERT documents, document_versions(v1, sha256), document_files(bytes), extraction_runs(queued)
  A->>P: UPDATE documents.current_version_id
  A->>P: COMMIT
  A-->>N: 202 {id, versionNo:1, status:queued} + Location
  N-->>B: 202
  B->>B: invalidate list query → row shows "Queued", polling at 2 s
  par fire-and-forget after commit (2 s timeout)
    A->>R: queue.add({runId}, jobId = runId)
    A->>P: UPDATE extraction_runs.last_dispatched_at
  end
  R-->>W: deliver job → B2 process-run
```

| #     | Component | What happens                                                                 | Reads / writes                                    | Tx · lock                          | If this step fails →                                                                                       |
| ----- | --------- | ---------------------------------------------------------------------------- | ------------------------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 2–3   | nginx     | proxies `/api/*` to `api:3000`, re-resolving the upstream via Docker DNS      | —                                                 | —                                  | API down → 502; the UI shows the error, nothing was written                                                |
| 4     | API       | `readPdfUpload`: one `file` part, 10 MB cap, magic-byte check; zod on `type` | request body                                      | —                                  | 400 `FILE_REQUIRED` / `INVALID_TYPE`, 415 `NOT_A_PDF`, 413; nothing written                                 |
| 5–8   | API → PG  | `createDocument`: document + v1 + file + queued run, then current pointer    | 4 inserts, 1 update                               | **one tx** (15 s timeout)          | any error rolls back everything → 500; no half-created document can exist                                  |
| 9–11  | API → UI  | respond **before** any Redis or LLM work                                     | —                                                 | —                                  | client disconnect is harmless: the document exists and will extract                                       |
| 12–14 | API → Redis | `dispatchRun` (idempotent, jobId = runId) then `markDispatched`              | Redis job; `last_dispatched_at`                   | separate, after commit             | Redis down/slow → logged and dropped; `last_dispatched_at` stays NULL, so the reconciler dispatches it (B5) |

**Guarantees:** upload latency is independent of Redis and the LLM (~70 ms measured); a document
either exists completely with a queued run, or not at all; a lost dispatch is always recovered.

**Code:** `apps/api/src/routes/documents.ts`, `apps/api/src/upload.ts`, `packages/db/src/documents.ts`
(`createDocument`), `apps/api/src/dispatcher.ts`, `packages/queue/src/index.ts` (`dispatchRun`).

**Tests:** `apps/api/test/integration/api.test.ts` (upload cases and error codes),
`packages/db/test/integration/ledger.test.ts` ("creates document, version 1 and a queued run
atomically"), `apps/api/test/dispatcher.test.ts`, `chaos.mjs instant-upload`, `chaos.mjs redis-down`.

---

## 5. Implementation order

Each phase ends in one commit and leaves the folder consistent (index links only to files that exist).

| Phase | Content                                                         | Files |
| ----- | --------------------------------------------------------------- | ----- |
| **A** | Index + legend, context, containers/deployment, modules, data model, state machines | `README.md`, `01`–`05` |
| **B** | Request flows                                                   | `flows/R1`–`R9` |
| **C** | Background flows + UI flows                                     | `flows/B1`–`B7`, `U1`, `U2` |
| **D** | Failure timelines, each tied to its chaos scenario              | `failures/F1`–`F7` |
| **E** | Locks matrix, timing budget, invariants, ADRs, 10k view         | `cross-cutting/X1`–`X5` |
| **F** | Verification pass: render all diagrams with mermaid-cli, check every `file:line` and test name against the code, link from the root README | — |

Order rationale: A gives the vocabulary (names of containers, tables and states) that every later
diagram reuses; B and C are what a reviewer reads first; D proves the fault-tolerance claims; E
summarises and is easiest to write once everything else exists.

### Accuracy rules while writing

- Read the code for each step before drawing it, including the exact SQL in `packages/db/src/*.ts`
  for locks and fences. No step is drawn from memory or from `docs/PLAN.md` (which was the intent,
  not the result).
- Where the code and the earlier plan differ (e.g. the reconciler uses an advisory lock and `LIMIT`
  batching, not `SKIP LOCKED`), the diagram follows the code and the difference is noted.
- If documenting a flow exposes a real bug or gap, it is written down in the flow's file and raised
  separately, not silently fixed inside a docs commit.

### Optional, after F

A single-page rendered view (all diagrams on one scrollable page) for the walkthrough video, and
SVG exports of the four key diagrams (containers, B2, run state machine, F2).
