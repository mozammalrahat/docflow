# B5 — Reconciler: make Redis agree with Postgres

**Trigger:** every worker runs it at start-up and then every `RECONCILE_INTERVAL_MS` (10 s), never
overlapping itself. Only one worker per round does the work (leader by advisory lock). **Code:**
[apps/worker/src/reconciler.ts](../../../apps/worker/src/reconciler.ts) (`reconcileOnce`,
`startReconciler`), [packages/db/src/runs.ts](../../../packages/db/src/runs.ts) (`reconcile`).

**The point of this flow:** Postgres says what should be in flight; this loop makes reality agree.
It is what turns "Redis lost everything" and "a worker died mid-extraction" into non-events.

```mermaid
sequenceDiagram
  autonumber
  participant W as Worker (any replica)
  participant P as Postgres
  participant Q as Redis (BullMQ)

  loop every 10 s after the previous round finishes
    rect rgb(227, 244, 234)
      note over W,P: reconcile: ONE transaction
      W->>P: SELECT pg_try_advisory_xact_lock(7340001)
      alt lock held by another worker
        P-->>W: false → not leader this round, stop
      else leader
        W->>P: UPDATE runs WHERE extracting AND lease_expires_at < now()<br/>→ queued if attempts left, else failed WORKER_LOST<br/>(lease cleared, last_dispatched_at = NULL)
        W->>P: SELECT queued runs WHERE last_dispatched_at IS NULL<br/>OR older than 30 s ORDER BY created_at LIMIT 200
        P-->>W: COMMIT (advisory lock released)
      end
    end
    loop each due run
      W->>Q: dispatchRun(runId) (idempotent, B1)
      alt Redis unreachable
        W-->>W: stop the loop, try again next round
      end
    end
    W->>P: markDispatched(dispatched ids)
  end
```

## Steps

| #   | Component   | What happens                                                                                                                       | Reads / writes        | Tx · lock                                                       | If this step fails →                                                              |
| --- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| 1–2 | Worker → PG | **Leader election per round.** A transaction-scoped advisory lock: whoever gets it does the round, others skip. Released at commit, so there's no stale leader if a worker dies | —                     | `pg_try_advisory_xact_lock`, non-blocking                       | Not leader → nothing to do this round                                             |
| 3   | Worker → PG | **Dead leases.** Every `extracting` run whose lease expired goes back to `queued` (attempts left) or to `failed` with `WORKER_LOST` (budget spent: a PDF that crashes workers every time must not loop forever) | `extraction_runs`     | same tx; uses the partial index on `lease_expires_at WHERE extracting` | DB error → round logged as failed, retried in 10 s                                |
| 4–5 | Worker → PG | **Undispatched runs.** Queued runs never dispatched, or not in the last 30 s (`DISPATCH_AFTER_MS`), oldest first, batches of 200     | `extraction_runs`     | same tx; partial index on `last_dispatched_at WHERE queued`     | —                                                                                 |
| 6–7 | Worker → Redis | Dispatch each, idempotently (an already-pending job is left alone)                                                               | Redis                 | outside the tx (no lock held while talking to Redis)            | Redis down → stop at the first failure; those runs stay due for the next round   |
| 8   | Worker → PG | Record which runs were dispatched                                                                                                  | `last_dispatched_at`  | separate update                                                 | Not recorded → dispatched again next time; harmless                              |

## What each situation looks like to the reconciler

| Situation                                   | What the reconciler sees                                       | Action                               | Time to recovery                     |
| ------------------------------------------- | -------------------------------------------------------------- | ------------------------------------ | ------------------------------------ |
| API couldn't reach Redis at upload          | `queued`, `last_dispatched_at IS NULL`                         | dispatch                             | next round (≤ 10 s after Redis is back) |
| Seeded documents at first start             | `queued`, never dispatched                                     | dispatch                             | first round, at worker start-up      |
| `FLUSHALL`                                  | `queued` with a dispatch < 30 s ago → wait; older → dispatch   | dispatch                             | ≤ 30 s + 10 s                        |
| Worker SIGKILLed mid-extraction             | `extracting`, lease expired                                    | requeue (`last_dispatched_at = NULL`) then dispatch in the same round | ≤ 60 s lease + 10 s                 |
| Worker crashes on this PDF every time       | lease expired, `attempt = max_attempts`                        | `failed`, `WORKER_LOST`              | after the 3rd crash                  |
| Graceful shutdown released a run            | `queued`, `last_dispatched_at = NULL`                          | dispatch                             | next round of any live worker        |
| Run already has a pending job               | `queued`, dispatched < 30 s ago                                | nothing                              | —                                    |

## Guarantees

- **Nothing stays `extracting` without a live owner** for longer than lease + interval.
- **Nothing stays `queued` without a job** for longer than 30 s + interval while Redis is reachable.
- **No double work from the reconciler itself:** one leader per round; dispatch is idempotent; the
  claim in B2 rejects duplicates anyway.
- **Rounds never overlap** within a worker (`setTimeout` after completion, not `setInterval`).

## Notes and findings

- The `LIMIT 200` batch applies to dispatches; requeueing expired leases is unbounded, which is fine
  because it is one indexed `UPDATE`.
- The plan in `docs/PLAN.md` mentioned `SKIP LOCKED` batching; the implementation uses a single
  leader per round instead, which is simpler and sufficient at this scale (see X5).

## Tests

- `packages/db/test/integration/ledger.test.ts` — "requeues expired leases and fails runs that keep
  killing workers"; "re-dispatches queued runs that were never (or long ago) dispatched — the
  FLUSHALL path"; "elects a single leader per round"
- `apps/worker/test/integration/worker.test.ts` — "survives FLUSHALL: the reconciler rebuilds the
  queue from Postgres and nothing is duplicated"; "recovers a run whose worker died mid-extraction
  (expired lease)"
- `scripts/chaos.mjs` — `flushall`, `kill-worker`, `redis-down`
