# B6 — Graceful shutdown: hand work back, don't lose it

**Trigger:** `SIGTERM` or `SIGINT` to a worker (`docker compose stop/restart`, a deploy, Ctrl-C).
The API has its own, simpler shutdown (below). **Code:**
[apps/worker/src/lifecycle.ts](../../../apps/worker/src/lifecycle.ts),
[apps/worker/src/main.ts](../../../apps/worker/src/main.ts),
[apps/worker/src/process-run.ts](../../../apps/worker/src/process-run.ts) (`settleFailure`),
[packages/db/src/runs.ts](../../../packages/db/src/runs.ts) (`releaseRun`).

**The point of this flow:** a restart is not a failure. In-flight extractions either finish within
the grace period or are handed back to `queued` immediately, without spending an attempt, so another
worker (or this one after restart) picks them up at once instead of waiting for a lease to expire.

```mermaid
sequenceDiagram
  autonumber
  participant D as Docker
  participant L as Lifecycle (worker)
  participant Rc as Reconciler loop
  participant BW as BullMQ Worker
  participant J as In-flight processRun
  participant P as Postgres
  participant Q as Redis

  D->>L: SIGTERM (stop_grace_period 30 s)
  L->>L: closers in reverse order, overall deadline 25 s
  L->>Rc: stop(): no new rounds, await the current one
  L->>BW: worker.close(): stop taking jobs, wait for active ones
  alt jobs finish within 20 s (the usual case: ~2–3 s per extraction)
    J->>P: commitRun as normal
    J-->>BW: done
  else still running at 20 s
    L->>J: shutdown.abort() → AbortController → LLM call cancelled
    J->>P: releaseRun: UPDATE SET queued, lease cleared,<br/>max_attempts + 1, last_dispatched_at = NULL<br/>WHERE extracting AND attempt = mine
    J-->>BW: released (job completes)
  end
  L->>Q: queue.close()
  L->>P: db.$disconnect()
  L->>D: exit 0 (before Docker's 30 s SIGKILL)
  note over P,Q: any live worker's next reconcile round<br/>dispatches the released run at once
```

## Steps

| #     | Component           | What happens                                                                                                   | If this step fails →                                                                                       |
| ----- | ------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 1     | Docker → worker     | `SIGTERM`; Docker waits `stop_grace_period: 30s` before `SIGKILL`                                              | —                                                                                                          |
| 2     | Lifecycle           | Runs registered closers in **reverse** registration order, bounded by `SHUTDOWN_GRACE_MS + 5 s` = 25 s           | A closer that throws is logged and the next one still runs                                                 |
| 3     | Reconciler          | Stops scheduling rounds and awaits the one in progress                                                          | —                                                                                                          |
| 4     | BullMQ worker       | `close()` stops fetching and waits for active jobs                                                             | —                                                                                                          |
| 5–6   | processRun          | Most extractions finish normally inside the grace period                                                       | —                                                                                                          |
| 7     | Lifecycle → job     | After `SHUTDOWN_GRACE_MS` (20 s) the shutdown signal aborts in-flight work; `settleFailure` sees `ShuttingDown`  | —                                                                                                          |
| 8     | Job → PG            | `releaseRun`, fenced on the attempt: back to `queued`, **budget extended by one** (the claim already spent it), `last_dispatched_at = NULL` so it's dispatched at once | Fence fails (run already superseded or re-claimed) → `lost`, nothing to hand back                           |
| 9     | Job                 | Returns `released`; the BullMQ job completes                                                                   | —                                                                                                          |
| 10–11 | Lifecycle           | Close the Redis connection, then Postgres                                                                      | —                                                                                                          |
| 12    | Process             | Exits 0 within 25 s, before Docker escalates to `SIGKILL` at 30 s                                               | If somehow still running at 30 s → SIGKILL → the lease path recovers the run (F3)                          |

## Timing budget

```mermaid
gantt
  dateFormat ss
  axisFormat %Ss
  title Worker shutdown (seconds after SIGTERM)
  section Worker
  Wait for active jobs (grace)        :a1, 00, 20s
  Abort and release leftovers         :a2, after a1, 2s
  Close Redis and Postgres            :a3, after a2, 1s
  Lifecycle deadline (25 s)           :milestone, m1, 25, 0s
  section Docker
  stop_grace_period then SIGKILL      :milestone, m2, 30, 0s
```

Ordering of the numbers: grace (20 s) < lifecycle deadline (25 s) < Docker's kill (30 s), so a
graceful path always exists; and the lease (60 s) is only the fallback for when it doesn't.

## The API's shutdown

On `SIGTERM` the API calls `app.close()` (stop accepting connections, finish in-flight requests),
then closes Redis and Postgres and exits. Requests are short and every write is a single transaction,
so an interrupted request either committed or rolled back. A dispatch that was cut off is recovered
by the reconciler (B5).

## Guarantees

- **A restart never consumes the retry budget:** `max_attempts + 1` on release.
- **No waiting for a lease after a clean stop:** released runs are dispatched on the next reconcile
  round.
- **A shutdown can't hang forever:** the lifecycle deadline exits before Docker's SIGKILL.

## Tests

- `apps/worker/test/lifecycle.test.ts` — closers run in reverse order, failures don't stop the rest,
  the deadline is enforced
- `apps/worker/test/integration/worker.test.ts` — "hands work back on shutdown without consuming the
  attempt budget"
- `packages/db/test/integration/ledger.test.ts` — "a graceful release does not consume the attempt budget"
- `scripts/chaos.mjs flushall` — includes a full `docker compose restart`
