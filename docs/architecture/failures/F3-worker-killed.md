# F3 — Worker killed mid-extraction

**The brief:** "If we `docker compose restart` (or kill a container) mid-extraction, the system comes
back and the document either completes or is visibly retryable — never stuck in `extracting`
forever, never silently lost."

**Chaos scenario:** `node scripts/chaos.mjs kill-worker` — uploads a market report, waits until it is
`extracting`, sends **SIGKILL** to every worker (`docker compose kill worker`, so no graceful
release), starts them again, waits.

**Measured on the live stack (2026-11-28):** extracted on **attempt 2** with **6 values** (no
duplicates); 77 s from upload to extracted, dominated by the 60 s lease. A graceful
`docker compose restart` is faster: runs are released and re-dispatched at once (B6).

## Timeline

```mermaid
sequenceDiagram
  autonumber
  participant P as Postgres
  participant W1 as Worker (killed)
  participant Q as Redis (BullMQ)
  participant W2 as Worker (restarted)
  participant G as Gemini

  W1->>P: claim (attempt 1, lease until t+60 s)
  W1->>G: extract (in flight)
  note over W1: SIGKILL: no heartbeat, no release, no commit
  W2->>P: reconciler round at start-up: lease not expired yet, nothing to do
  opt BullMQ stall check (job lock expired)
    Q-->>W2: job re-delivered
    W2->>P: claimRun → 0 rows (lease still live) → skipped, job completes
  end
  note over P: t+60 s: lease expires
  W2->>P: reconciler: extracting with expired lease → queued,<br/>last_dispatched_at = NULL (same round selects it as due)
  W2->>Q: dispatchRun (removes the completed leftover, adds the job)
  Q-->>W2: job
  W2->>P: claim (attempt 2)
  W2->>G: extract
  W2->>P: commit fenced on attempt 2 → succeeded
```

| #     | What happens                                                                                                  |
| ----- | ------------------------------------------------------------------------------------------------------------- |
| 1–2   | Normal start; the lease is renewed every 15 s while the worker lives                                          |
| 3     | The new workers' first reconcile round sees an `extracting` run whose lease is still valid, so it leaves it   |
| 4–5   | BullMQ may re-deliver the stalled job early; the claim refuses it because the lease is live (correct: the old worker *could* still be alive somewhere) |
| 6–8   | Once the lease expires, the reconciler requeues the run and dispatches it in the same round                   |
| 9–11  | A fresh claim with attempt 2; the fence means even a resurrected attempt-1 worker couldn't commit             |

## Bounds

| Quantity                                  | Value                                                          |
| ----------------------------------------- | -------------------------------------------------------------- |
| Time to recovery after SIGKILL            | ≤ lease (60 s) + reconcile interval (10 s) after the last heartbeat |
| Attempts consumed                         | 1 per crash                                                    |
| A PDF that crashes the worker every time  | After `max_attempts` (3) crashes: `failed`, `WORKER_LOST`, Retry button |
| Duplicate values                          | Impossible (fence + `UNIQUE (version_id, field_key)`)          |

## Why the lease isn't shorter

A shorter lease recovers faster but risks stealing work from a worker that is merely slow (a long
LLM call, a GC pause). 60 s with a 15 s heartbeat tolerates three missed beats; correctness never
depends on the number, only recovery time does. With the fence, even a wrong guess can't produce
duplicates.

## Tests

- `scripts/chaos.mjs kill-worker` (above)
- `apps/worker/test/integration/worker.test.ts` — "recovers a run whose worker died mid-extraction
  (expired lease)"
- `packages/db/test/integration/ledger.test.ts` — "requeues expired leases and fails runs that keep
  killing workers"; "rejects a commit from a worker whose lease expired and was re-claimed (fencing token)"

Details: [B2](../flows/B2-process-run.md), [B5](../flows/B5-reconciler.md), [05 run lifecycle](../05-state-machines.md).
