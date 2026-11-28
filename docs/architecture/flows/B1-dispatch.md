# B1 — Dispatch: from a committed run to a worker

**Triggers:** after every committed upload, new version or retry (API, R1/R2/R7), and every
reconciler round for runs nobody has dispatched recently (B5). **Code:**
[packages/queue/src/index.ts](../../../packages/queue/src/index.ts) (`dispatchRun`),
[apps/api/src/dispatcher.ts](../../../apps/api/src/dispatcher.ts),
[apps/worker/src/reconciler.ts](../../../apps/worker/src/reconciler.ts).

**The point of this flow:** Redis is a doorbell, not a ledger. A job carries `{ runId }` only, its
BullMQ job id **is** the run id, and dispatching the same run any number of times, from any number
of places, results in at most one pending job.

```mermaid
sequenceDiagram
  autonumber
  participant S as Sender (API after commit, or reconciler)
  participant Q as BullMQ queue "extraction" (Redis)
  participant P as Postgres
  participant W as Worker (BullMQ Worker, concurrency 2)

  S->>Q: getJob(runId)
  alt job exists and is waiting / active / delayed / prioritized
    Q-->>S: already-pending (nothing added)
  else job exists but finished (completed / failed)
    S->>Q: remove leftover job
    S->>Q: add("extract", {runId}, jobId = runId, attempts 5, backoff exp 5 s)
  else no job
    S->>Q: add("extract", {runId}, jobId = runId, …)
  end
  S->>P: UPDATE extraction_runs SET last_dispatched_at = now()
  Q-->>W: deliver job (lock = 60 s, stall check every 30 s)
  W->>W: parseExtractionJob: strict zod {runId: uuid}
  W->>W: processRun(runId) → B2
  alt outcome = requeued (retryable failure, attempts left in Postgres)
    W-->>Q: throw → BullMQ re-delivers after 5 s, 10 s, 20 s … (≤ 5 transport attempts)
  else succeeded / failed / skipped / lost / released
    W-->>Q: return → job completed (removed after 1 h)
  end
```

## Steps

| #     | Component       | What happens                                                                                                                  | If this step fails →                                                                                                           |
| ----- | --------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1–2   | Sender → Redis  | Look up the job by id = run id. A pending job means someone already rang the bell                                              | Redis down → API: times out after 2 s and logs; reconciler: stops this round's dispatch loop and retries next round           |
| 3–4   | Sender → Redis  | A finished leftover (e.g. from an earlier attempt) blocks re-adding the same id, so it is removed first                        | Removal races (another sender) are ignored; `add` with the same id is deduplicated by BullMQ                                   |
| 5     | Sender → Redis  | Add the job                                                                                                                    | As 1–2                                                                                                                         |
| 6     | Sender → PG     | `markDispatched`: records the dispatch so the reconciler leaves this run alone for 30 s                                        | Not written → the reconciler dispatches again later; harmless because dispatch is idempotent                                  |
| 7     | Redis → Worker  | BullMQ hands the job to a free slot (2 per replica, so 4 in the default stack)                                                 | Worker dies holding it → BullMQ's stall check re-delivers it; the run itself is recovered by its lease (B5)                     |
| 8     | Worker          | The payload is validated strictly; anything but `{ runId: uuid }` is rejected                                                  | Malformed job → throws, BullMQ retries then fails it; no run is touched                                                       |
| 9     | Worker          | `processRun` — everything that matters happens in Postgres (B2)                                                               | —                                                                                                                              |
| 10–11 | Worker → BullMQ | Only `requeued` throws, to borrow BullMQ's exponential backoff for the next attempt. Every other outcome completes the job    | After 5 transport attempts the job is marked failed in Redis; the run's truth (`queued` or `failed`) is already in Postgres   |

## Two retry counters, deliberately

| Counter                         | Where             | Limit | Survives FLUSHALL | Decides                                                       |
| ------------------------------- | ----------------- | ----- | ----------------- | ------------------------------------------------------------- |
| `extraction_runs.attempt` / `max_attempts` | Postgres | 3     | yes               | **Whether the run is retried at all**, and when it becomes `failed` |
| BullMQ job `attempts`           | Redis             | 5     | no                | Only *when* the next wake-up arrives (backoff)                 |

The Postgres counter is authoritative; the BullMQ counter is set higher so it never cuts a run short.
If Redis is flushed mid-backoff, the reconciler re-dispatches the `queued` run after 30 s.

## Guarantees

- **Duplicate jobs are harmless:** a second delivery's `claimRun` matches no `queued` row (B2 step 1)
  and returns `skipped`.
- **Lost jobs are recovered:** every `queued` run with a stale or NULL `last_dispatched_at` is
  re-dispatched by the reconciler.
- **Redis holds no state anyone needs:** jobs contain no document data, so losing all of them loses
  nothing (F2).

## Code

- [packages/queue/src/index.ts](../../../packages/queue/src/index.ts) — `EXTRACTION_QUEUE`, `ExtractionJob`, `JOB_OPTIONS`, `dispatchRun`
- [apps/worker/src/main.ts](../../../apps/worker/src/main.ts) — `new Worker(…)` with `concurrency`, `lockDuration = LEASE_MS`, `stalledInterval: 30 000`, `maxStalledCount: 2`
- [packages/db/src/runs.ts](../../../packages/db/src/runs.ts) — `markDispatched`

## Tests

- `packages/queue/test/job.test.ts` — strict job schema
- `apps/worker/test/integration/worker.test.ts` — "survives FLUSHALL: the reconciler rebuilds the
  queue from Postgres and nothing is duplicated"; "is idempotent under re-delivery: a second run of
  the same job does nothing"
- `apps/api/test/dispatcher.test.ts` — "returns immediately even when Redis hangs, and gives up after the timeout"
