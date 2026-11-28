# F2 — `FLUSHALL` and a full restart

**The brief:** "If we run `FLUSHALL` on Redis and restart the stack, no extracted value, review, or
visible job outcome is lost, and any document that was mid-extraction ends up completed or visibly
retryable — never stuck. We will do this."

**Chaos scenario:** `node scripts/chaos.mjs flushall` — counts documents and values, runs
`redis-cli FLUSHALL`, `docker compose restart`, waits until every document is terminal, counts again.

**Measured on the live stack (2026-11-28):** documents **13 → 13**, values **63 → 63**; scenario 23 s
including the restart. (An earlier run on 2026-11-27: 7 → 7 and 37 → 37.)

## Why nothing can be lost

```mermaid
flowchart LR
  subgraph redis [Redis: wiped by FLUSHALL]
    jobs["jobs: {runId} only"]
  end
  subgraph pg [Postgres: untouched]
    docs["documents, versions,<br/>parsed text, PDF bytes"]
    runs["extraction_runs<br/>(status, attempt, lease,<br/>last_dispatched_at, errors)"]
    vals["extracted_values"]
    revs["value_reviews"]
    llm["llm_calls"]
  end
  runs -->|"reconciler rebuilds"| jobs

  style redis fill:#fbe4e1,stroke:#c0392b
  style pg fill:#e3f4ea,stroke:#2e9d63
```

Everything the brief lists (values, reviews, visible job outcomes) is in Postgres. Redis held only
wake-up calls, and every one of them can be re-derived from `extraction_runs`.

## Timeline

```mermaid
sequenceDiagram
  autonumber
  participant O as Operator
  participant R as Redis
  participant W as Workers
  participant P as Postgres
  participant A as API

  O->>R: FLUSHALL (all jobs gone)
  O->>W: docker compose restart (SIGTERM)
  W->>P: in-flight runs: finish within 20 s,<br/>or releaseRun → queued, last_dispatched_at = NULL (B6)
  O->>P: postgres restarts (data on volume pgdata)
  O->>R: redis restarts (empty)
  O->>A: api restarts
  O->>W: workers start
  W->>P: reconciler round 1 (immediately):<br/>expired leases → queued, due runs selected
  W->>R: dispatchRun for every due run
  R-->>W: jobs delivered → claim → extract → commit
  note over P: every run succeeded or failed, values and reviews unchanged
```

## Each kind of run, after the flush

| State before the flush                         | What makes it continue                                                              | Typical delay              |
| ---------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------- |
| `succeeded` / `failed` / `superseded`          | Nothing needed: terminal, in Postgres                                               | —                          |
| `queued`, never dispatched or released on shutdown | `last_dispatched_at IS NULL` → reconciler's first round                        | at worker start-up         |
| `queued`, dispatched < 30 s ago (its job was flushed) | Reconciler waits for `DISPATCH_AFTER_MS` (30 s), then re-dispatches          | ≤ 30 s + 10 s              |
| `extracting`, worker shut down gracefully      | Finished within the grace period, or released → as above                            | immediate                  |
| `extracting`, worker killed (no graceful stop) | Lease expires → reconciler requeues → dispatch                                     | ≤ 60 s + 10 s (F3)         |

## Guarantees

- **No extracted value, review or job outcome is lost:** none of them is stored in Redis.
- **No duplicates after recovery:** the value count is identical before and after; re-dispatch is
  idempotent and the claim/fence/unique constraints apply as always (F6).
- **Nothing stuck:** every non-terminal run is either `queued` (re-dispatched) or `extracting` with a
  lease (expires and is requeued).

## Tests

- `scripts/chaos.mjs flushall` (above)
- `apps/worker/test/integration/worker.test.ts` — "survives FLUSHALL: the reconciler rebuilds the
  queue from Postgres and nothing is duplicated"
- `packages/db/test/integration/ledger.test.ts` — "re-dispatches queued runs that were never (or long
  ago) dispatched — the FLUSHALL path"

Details: [B5](../flows/B5-reconciler.md), [B6](../flows/B6-shutdown.md).
