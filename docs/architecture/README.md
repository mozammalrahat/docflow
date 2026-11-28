# Architecture

How the document extraction & review system is built, and how every request and background
process flows through it. Written against the code as it is, not as it was planned: where the two
differ, these documents follow the code. The plan for this folder is in [PLAN.md](PLAN.md).

## Reading order

| If you want to know…                                        | Read                                                         |
| ----------------------------------------------------------- | ------------------------------------------------------------ |
| What the system is and what it talks to                     | [01 — System context](01-system-context.md)                  |
| What runs where, on which port, started in which order      | [02 — Containers & deployment](02-containers-deployment.md)  |
| How the code is split and which package may use which       | [03 — Components & modules](03-components-modules.md)        |
| What is stored, and which constraint protects which promise | [04 — Data model](04-data-model.md)                          |
| Every status a run, document, version and value can be in   | [05 — State machines](05-state-machines.md)                  |
| Each HTTP request, step by step                             | [Request flows](#request-flows) below                        |
| Workers, reconciler, startup and shutdown                   | [Background and UI flows](#background-and-ui-flows) below    |
| What happens when something breaks                          | [Failure timelines](#failure-timelines) below                |
| All locks, timeouts, invariants and decisions in one place  | [Cross-cutting views](#cross-cutting-views) below            |

## Request flows

| Flow                                                  | Request                                       | What to look for                                                       |
| ----------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------- |
| [R1 — Upload a document](flows/R1-upload-document.md) | `POST /documents`                             | One transaction, response before Redis, dispatch after commit          |
| [R2 — Upload a version](flows/R2-upload-version.md)   | `POST /documents/:id/versions`                | Dedupe vs new version vs supersede, all under one row lock             |
| [R3 — List documents](flows/R3-list-documents.md)     | `GET /documents`                              | Derived status, adaptive polling                                       |
| [R4 — Document detail](flows/R4-get-document.md)      | `GET /documents/:id`, `…/versions/:n`         | How values, quotes, history and previous values are assembled          |
| [R5 — Original PDF](flows/R5-get-file.md)             | `GET /documents/:id/versions/:n/file`         | Fixed security finding: always served as PDF, never the declared type    |
| [R6 — Progress](flows/R6-get-progress.md)             | `GET /documents/:id/progress`                 | Exclusive buckets                                                      |
| [R7 — Retry](flows/R7-retry.md)                       | `POST /documents/:id/retry`                   | New run, history kept                                                  |
| [R8 — Review a value](flows/R8-review-value.md)       | `POST /values/:id/review`                     | Idempotency, current-version check, lock interplay with uploads        |
| [R9 — Health](flows/R9-health.md)                     | `GET /healthz`, `GET /readyz`                 | Redis down is "degraded", not "down"                                   |

## Background and UI flows

| Flow                                                                  | What it covers                                                                  |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [B1 — Dispatch](flows/B1-dispatch.md)                                 | Idempotent jobs (job id = run id), two retry counters and which one decides     |
| [B2 — Process a run](flows/B2-process-run.md)                         | Claim, heartbeat, parse once, Gemini, validate, fenced one-transaction commit   |
| [B3 — Evidence validation](flows/B3-evidence-validation.md)           | The hallucination defence: every gap reason, what "verbatim" means, offsets     |
| [B4 — Carry-over](flows/B4-carry-over.md)                             | Baseline choice, the "unchanged" rule, the fixture field by field               |
| [B5 — Reconciler](flows/B5-reconciler.md)                             | Leader per round, dead leases, re-dispatch; recovery time per situation         |
| [B6 — Graceful shutdown](flows/B6-shutdown.md)                        | Grace, abort, release without spending an attempt; the timing budget            |
| [B7 — Startup, migrate, seed](flows/B7-startup-migrate-seed.md)       | Health gates, idempotent seed, first extraction via the reconciler              |
| [U1 — UI polling](flows/U1-ui-polling.md)                             | Adaptive intervals, cache invalidation per action                               |
| [U2 — Reviewer journey](flows/U2-reviewer-journey.md)                 | v1 review → v2 upload → exactly 2 values to re-review, across every component   |

## Failure timelines

Each one is checked against the running stack by `scripts/chaos.mjs` where a scenario exists.
Measurements are from 2026-11-28 with real Gemini.

| Failure                                                         | Chaos scenario   | Measured result                                               |
| --------------------------------------------------------------- | ---------------- | ------------------------------------------------------------- |
| [F1 — Redis down](failures/F1-redis-down.md)                    | `redis-down`     | readiness `200 degraded`, upload `202` in 47 ms, extracted after Redis returned |
| [F2 — FLUSHALL + restart](failures/F2-flushall-restart.md)      | `flushall`       | documents 13 → 13, values 63 → 63                             |
| [F3 — Worker killed (SIGKILL)](failures/F3-worker-killed.md)    | `kill-worker`    | extracted on attempt 2, 6 values, 77 s end to end             |
| [F4 — New version mid-extraction](failures/F4-superseded-mid-run.md) | `supersede` | `supersededRuns: 1`, v1 superseded, v2 extracted              |
| [F5 — LLM and parsing errors](failures/F5-llm-errors.md)        | —                | integration tests with a fake provider                        |
| [F6 — Duplicates and races](failures/F6-duplicate-delivery.md)  | (asserted inside `kill-worker`, `flushall`) | no duplicate values in any run              |
| [F7 — Postgres down](failures/F7-postgres-down.md)              | `pg-down`        | readiness `503`, upload `503` (nothing written), recovered without restarts |

## Cross-cutting views

| View                                                                       | Use it to…                                                                        |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [X1 — Transactions, locks and fences](cross-cutting/X1-transactions-and-locks.md) | check any change to a write path: every write's tx, lock and fence; lock interplay; deadlock analysis |
| [X2 — Timing budget](cross-cutting/X2-timing-budget.md)                    | see every timeout and interval, the relationships that must hold, recovery times  |
| [X3 — Invariants](cross-cutting/X3-invariants.md)                          | map each promise to the code that keeps it, the database backstop, and the test   |
| [X4 — Decision records](cross-cutting/X4-decisions.md)                     | read why each major choice was made and what was rejected (ADR-001 to ADR-011)    |
| [X5 — At 10,000 documents](cross-cutting/X5-scaling-10k.md)                | see the target architecture and what changes, what stays                          |

## The one rule

> **Postgres is the truth for every state transition. Redis only says "go look at run X".**

A job in Redis carries `{ runId }` and nothing else. Every job can be lost, duplicated or delivered
late without consequence: the `extraction_runs` row decides what happens, and a reconciler rebuilds
Redis from Postgres. Every diagram in this folder is an application of that rule.

## Legend

All diagrams are Mermaid and render on GitHub. The same colours and arrow styles mean the same
thing everywhere:

```mermaid
flowchart LR
  person([Person]):::actor
  app[Our process]:::ours
  store[(Data store)]:::store
  ext[External service]:::external
  bad[Forbidden / failure path]:::danger

  person -->|synchronous request| app
  app -.->|async / fire-and-forget| store
  app ==>|transaction boundary| store
  app -->|HTTPS| ext
  app -.-x|not allowed| bad

  classDef actor fill:#fdf3e1,stroke:#b07a1a,color:#3d2a06
  classDef ours fill:#e5ecfb,stroke:#2f5bd3,color:#13265c
  classDef store fill:#e3f4ea,stroke:#2e9d63,color:#123d26
  classDef external fill:#eef0f3,stroke:#6b7482,color:#1c2430,stroke-dasharray: 4 3
  classDef danger fill:#fbe4e1,stroke:#c0392b,color:#5c140c
```

| Element                 | Meaning                                                                    |
| ----------------------- | -------------------------------------------------------------------------- |
| Blue box                | A process we build and run (api, worker, web)                             |
| Green cylinder          | A data store (Postgres, Redis)                                             |
| Grey dashed box         | Something outside our control (Gemini, the browser's network)              |
| Solid arrow `-->`       | Synchronous call; the caller waits                                         |
| Dotted arrow `-.->`     | Asynchronous or fire-and-forget; the caller does not wait                  |
| Thick arrow `==>`       | Happens inside one database transaction                                    |
| Red / `x` arrow         | A path that is forbidden, or a failure                                     |

**Sequence diagrams** number every message (`autonumber`); the step table under each diagram
explains each number: what happens, what is read or written, the transaction and lock, and what
happens if that step fails.

## Vocabulary

| Term             | Meaning                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| Document         | A logical document (e.g. "Invoice — Meridian Office Supplies"). Has versions and one current version.       |
| Version          | One uploaded PDF of a document. Its parsed text is written once and never changes.                           |
| Run              | One extraction job for one version (`extraction_runs` row). The ledger of the job, and its outbox.           |
| Attempt          | A worker's claim on a run. Incremented on every claim; doubles as the **fencing token**.                     |
| Lease            | `lease_expires_at` on a run: how long the claiming worker owns it. Extended by heartbeats.                   |
| Value            | One extracted field of one version, with verbatim evidence, or a **gap** with a reason. Immutable.           |
| Review           | An approve or correct decision on a value. Append-only. A correction sits beside the value, never over it.   |
| Carry-over       | Copying a review from the previous version's value to the new one when the evidence is unchanged.            |
| Baseline         | The latest earlier version whose extraction succeeded; what carry-over compares against.                    |
| Reconciler       | A loop in every worker (one leader at a time) that expires dead leases and re-dispatches queued runs.        |
| Supersede        | What happens to an older version's in-flight run when a new version is uploaded: it is cancelled.            |

## Findings while documenting

Things noticed while checking the diagrams against the code. Recorded here; any fix lands in its
own commit and is marked "Fixed" below.

1. **Fixed — the worker had no health check.** The reconciler now touches `/tmp/worker-alive`
   after every round (every 10 s, leader or not), and the compose health check fails if the file is
   older than 60 s, so a hung worker shows as unhealthy. Verified: fresh file → exit 0, file
   back-dated 2 minutes → exit 1, next round → exit 0. See [02](02-containers-deployment.md).
2. **Fixed — the UI never showed `gap_detail`.** Gap cards now show it: the model's own
   explanation for `not_found`, or the rejected quote for `evidence_not_in_document`. The two lines
   that could never render (`rawValue` / `evidence` are always NULL on gaps) are gone.
3. **Fixed — stored cross-site scripting through the original-PDF endpoint.** Uploads kept the
   client-declared content type and `GET …/file` served it back `inline` from the app's own origin
   (verified: HTML uploaded as `text/html` came back as `text/html`). Uploads now always store, and
   the endpoint always serves, `application/pdf` with `X-Content-Type-Options: nosniff`, covered by
   a regression test. Details in [R5](flows/R5-get-file.md).
4. **Fixed — the detail response was two reads, not one snapshot.** `getDocument` now reads the
   document, its versions and the viewed version in one `REPEATABLE READ` transaction. See
   [R4](flows/R4-get-document.md).
5. **Fixed — the root README overstated review timing.** It said a review made while v2 is
   extracting is carried over; in fact v1 stops being reviewable the moment v2 is uploaded (see
   [R8](flows/R8-review-value.md)).
6. **Open — recovery after a SIGKILLed worker takes a lease length.** BullMQ's stall check
   re-delivers the job sooner, but the run's lease is still live, so that delivery is skipped; the
   reconciler recovers the run once the 60 s lease expires (≤ 70 s). Correct, just not faster.
   Shortening it means a shorter lease (X2). See [B2](flows/B2-process-run.md), [B5](flows/B5-reconciler.md).
7. **Open — ambiguous quotes highlight their first occurrence.** The number of matches is computed
   but not stored or shown; fixing it needs a new column. See [B3](flows/B3-evidence-validation.md).
8. **Fixed — Postgres outages were not tested.** New chaos scenario `pg-down`: readiness `503`,
   liveness `200`, upload `503 DATABASE_UNAVAILABLE` with nothing written, then everything recovers without restarting
   any app container. See [F7](failures/F7-postgres-down.md).
9. **Partly fixed — development-only exposure.** Only the UI port (8080, or `WEB_PORT`) is
   published. Postgres, Redis and the API stay on the compose network, so nothing clashes with a
   reviewer's own services; `docker-compose.dev.yml` publishes them on `127.0.0.1` for local
   development. The `app`/`app` credentials remain local-development defaults; a deployment must use
   real secrets.
10. **Fixed — the `db` integration tests wiped the local stack.** They truncated the default schema,
    the same one the running stack uses, so `pnpm test:integration` with the README's
    `DATABASE_URL` deleted all documents and reviews (found when `pg-down` counted 3 documents
    instead of 13). They now run in their own `db_it` schema like the API (`api_it`) and worker
    (`worker_it`) suites. Verified: the stack's document count is unchanged across a full run.
11. **Fixed — `@app/core` looked unused in the API.** No source file imports it, but the
    integration test does; it is now a dev dependency, so the production image no longer bundles it.
