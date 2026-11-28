# F7 — Postgres down

Postgres is the system of record, so this is the one failure that stops the system. The design goal
is that it **stops cleanly**: nothing half-written, nothing lost, and everything resumes on its own
when Postgres returns. **Chaos scenario:** `node scripts/chaos.mjs pg-down` — stops Postgres, checks
readiness and liveness, tries an upload, starts Postgres, checks nothing was half-written, then
uploads and extracts a new document without restarting the API or workers.

**Measured on the live stack (2026-11-28):** `/readyz` → `503 {"postgres":"down","redis":"up"}`;
`/healthz` → `200`; upload → `503 DATABASE_UNAVAILABLE` with `Retry-After: 5`; after Postgres returned:
document count unchanged (4 → 4), and a new upload was extracted. (Before the A4 fix in
[AUDIT](../../AUDIT.md) the upload answered `500 INTERNAL_ERROR`.) The in-flight-extraction rows below
are derived from the code paths; the scenario doesn't stop Postgres mid-extraction.

## What each component does

| Component        | While Postgres is down                                                                                                  | When it returns                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| API: writes      | Upload, new version, retry, review → transaction fails → `503 DATABASE_UNAVAILABLE` (retryable). Nothing written, nothing dispatched| Works on the next request (Prisma reconnects)                                                     |
| API: reads       | `503`                                                                                                                   | Works on the next request                                                                         |
| API: health      | `/healthz` 200 (process is fine, don't restart it); `/readyz` **503 `down`**                                            | `/readyz` 200                                                                                     |
| UI               | Keeps the last data it had; queries retry up to 3 times; the banner shows "The server is having trouble…"               | Next poll refreshes; banner disappears within 15 s                                                |
| Worker: new jobs | `claimRun` throws → job fails in BullMQ → re-delivered with backoff (5 s, 10 s, 20 s, 40 s); after 5 transport attempts the job is marked failed in Redis | The run is still `queued` in Postgres, so the reconciler re-dispatches it (it removes the failed leftover job first) |
| Worker: in flight | Heartbeats fail (logged, not fatal). The LLM call may finish, but `commitRun` fails and `failAttempt` also fails, so `processRun` throws and BullMQ retries the job | The run is still `extracting`: once its lease has expired, the next claim takes it over (attempt + 1), or the reconciler requeues it |
| Reconciler       | Each round fails and is logged; it keeps scheduling rounds                                                              | Next round requeues expired leases and re-dispatches due runs                                     |
| Redis            | Unaffected; jobs keep their state                                                                                       | —                                                                                                 |

## Timeline

```mermaid
sequenceDiagram
  autonumber
  participant U as Uploader
  participant A as API
  participant P as Postgres
  participant W as Worker
  participant Q as BullMQ

  note over P: Postgres stops
  U->>A: POST /documents
  A->>P: BEGIN … (connection refused)
  A-->>U: 503 DATABASE_UNAVAILABLE (nothing written)
  Q->>W: job {runId} (queued before the outage)
  W->>P: claimRun (fails)
  W-->>Q: throw → backoff
  note over W: an in-flight run: LLM answered,<br/>commitRun fails, failAttempt fails → throw
  note over P: Postgres returns
  Q->>W: job re-delivered
  W->>P: claimRun → succeeds (queued, or extracting with an expired lease)
  W->>P: … commit
  W->>P: reconciler round: requeue expired leases, re-dispatch due runs
```

## Guarantees

- **No partial writes:** every write path is a single transaction, so an outage mid-request rolls
  back completely.
- **No lost work:** anything committed before the outage is either `queued` (re-dispatched) or
  `extracting` with a lease that will expire (reclaimed).
- **No restart storm:** liveness doesn't depend on Postgres, so the orchestrator doesn't restart
  healthy API processes during a database outage.

## Notes and findings

- **Fixed: this used to be untested.** The `pg-down` chaos scenario now covers the request side
  and recovery. Stopping Postgres in the middle of an extraction is still only reasoned about.
- An LLM answer obtained during the outage is discarded (the commit fails), so the retry calls
  Gemini again. Correct and simple; caching the response per attempt would save tokens if outages
  were frequent.
- Data durability itself is Postgres's: the stack uses one instance with a named volume. Backups,
  replication and point-in-time recovery are deployment concerns (X5).

## Code

- Transactions: [packages/db/src/client.ts](../../../packages/db/src/client.ts) (`tx`, 15 s timeout)
- Health: [apps/api/src/app.ts](../../../apps/api/src/app.ts)
- Worker failure path: [apps/worker/src/process-run.ts](../../../apps/worker/src/process-run.ts) (`settleFailure`)
- Reconciler loop: [apps/worker/src/reconciler.ts](../../../apps/worker/src/reconciler.ts) (`startReconciler` never throws)
