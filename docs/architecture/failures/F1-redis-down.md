# F1 — Redis down

**Chaos scenario:** `node scripts/chaos.mjs redis-down` — stops Redis, checks readiness, uploads a
lease, starts Redis, waits for extraction.

**Measured on the live stack (2026-11-28):** `/readyz` → `200 {"postgres":"up","redis":"down"}`;
upload → `202` in **47 ms**; document extracted after Redis came back; whole scenario 15 s including
stopping and starting Redis.

## Timeline

```mermaid
sequenceDiagram
  autonumber
  participant U as Uploader
  participant A as API
  participant P as Postgres
  participant R as Redis
  participant W as Worker

  note over R: Redis stops
  U->>A: GET /readyz
  A->>P: SELECT 1 (ok)
  A->>R: PING (fails fast: no offline queue)
  A-->>U: 200 degraded {redis: down}
  U->>A: POST /documents
  A->>P: tx: document + v1 + run queued (COMMIT)
  A-->>U: 202 in ~50 ms
  A--)R: dispatch fails (≤ 2 s timeout), logged, last_dispatched_at stays NULL
  loop every 10 s while Redis is down
    W->>P: reconcile: run is due (never dispatched)
    W->>R: dispatchRun fails → stop this round
  end
  note over R: Redis starts
  W->>P: reconcile: still due
  W->>R: dispatchRun → job added
  W->>P: markDispatched
  R-->>W: job delivered
  W->>P: claim, parse, Gemini, commit (B2)
  note over P: document extracted
```

## What each component does while Redis is down

| Component          | Behaviour                                                                                                                         |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| API: uploads, new versions, retries | **Work normally.** Commit to Postgres, respond `202`. The post-commit dispatch fails fast (producer: `enableOfflineQueue: false`, `maxRetriesPerRequest: 1`, 2 s timeout) and is only logged |
| API: reviews, reads | **Work normally.** They never touch Redis                                                                                        |
| API: readiness     | `200 degraded`; the UI banner says uploads and reviews still save and extraction resumes automatically                            |
| Workers            | BullMQ connection errors are logged (`worker.on('error')`), never crash the process. No new jobs arrive                            |
| In-flight extraction | Continues: claim, heartbeat and commit are all Postgres. Only BullMQ's own bookkeeping (completing the job) fails; if the job is re-delivered later, its claim is `skipped` |
| Reconciler         | Each round finds the due runs, fails on the first dispatch, and stops until the next round                                        |

## Recovery

| What                                    | When                                           |
| --------------------------------------- | ---------------------------------------------- |
| Runs created during the outage          | Next reconcile round after Redis is back (≤ 10 s) |
| Runs that were queued with a job before the outage | Their jobs survive a restart (AOF); if Redis was wiped, see F2 |

## Guarantees

- **Upload latency doesn't depend on Redis** (47 ms with Redis stopped).
- **Nothing a user does is refused** because of Redis: uploads, reviews and reads all work.
- **No document is stranded:** every run committed during the outage is `queued` with no dispatch
  recorded, which is exactly what the reconciler looks for.

## Tests

- `scripts/chaos.mjs redis-down` (above)
- `apps/api/test/integration/api.test.ts` — "stays ready (degraded) without Redis, because Postgres
  is the system of record"
- `apps/api/test/dispatcher.test.ts` — "returns immediately even when Redis hangs, and gives up after the timeout"
- `packages/db/test/integration/ledger.test.ts` — "re-dispatches queued runs that were never (or long
  ago) dispatched — the FLUSHALL path"

Details: [R1](../flows/R1-upload-document.md), [R9](../flows/R9-health.md), [B1](../flows/B1-dispatch.md),
[B5](../flows/B5-reconciler.md).
