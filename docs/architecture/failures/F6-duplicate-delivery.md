# F6 — Duplicates and races: the same thing happening twice

**The brief:** "Extracting the same document version twice must not duplicate values — however the
second run happens (a retry, a crash recovery, an impatient user)."

Duplicates are stopped in **layers**: the code avoids them, and the database refuses them even if
the code is wrong. Each row below names both.

## Where a duplicate can come from, and what stops it

| Source of the duplicate                                   | First line (code)                                                     | Last line (database)                                              |
| --------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Same job delivered twice (BullMQ stall, reconciler + API both dispatching) | `jobId = runId` dedupes in Redis; `claimRun` matches no `queued` row → `skipped` | —                                                         |
| Two workers claim the same run at the same instant         | `claimRun` is one conditional `UPDATE`: Postgres row locking lets exactly one win | —                                                     |
| A slow worker's lease expired and another worker re-claimed | Every write is fenced on `attempt`; the slow worker's heartbeat and commit match 0 rows | `UNIQUE (version_id, field_key)`                      |
| A commit that somehow bypassed the fence                   | —                                                                     | `UNIQUE (version_id, field_key)`; partial unique index allows one `succeeded` run per version |
| User double-clicks Retry                                   | `retryCurrentVersion` under `FOR UPDATE`: the second sees `queued` → 409 | partial unique index: one queued/extracting/succeeded run per version |
| User double-clicks Upload new version with the same file   | Second request (after the lock) sees identical `sha256` → deduplicated `200` | `UNIQUE (document_id, version_no)`                        |
| Two different files uploaded as new versions concurrently  | Serialised by `FOR UPDATE`: they become v2 and v3, v2's run superseded | `UNIQUE (document_id, version_no)`                                |
| User double-clicks Approve, or the response is lost and the UI retries | Same `Idempotency-Key` → stored review returned (`200`, `replayed`) | `UNIQUE (client_request_id)`; the racing loser returns the replay |

## Timeline: two workers, one run

```mermaid
sequenceDiagram
  autonumber
  participant W1 as Worker A
  participant W2 as Worker B
  participant P as Postgres

  par same job delivered to both
    W1->>P: UPDATE runs SET extracting, attempt = attempt + 1<br/>WHERE id = r AND status = queued RETURNING attempt
  and
    W2->>P: same UPDATE
  end
  P-->>W1: attempt = 1 (row lock acquired first)
  P-->>W2: 0 rows (status is no longer queued when its turn comes)
  W2-->>W2: skipped
  W1->>P: … extract, commit fenced on attempt = 1
```

## Timeline: a stale worker comes back

```mermaid
sequenceDiagram
  autonumber
  participant W1 as Worker A (paused, e.g. long GC or network partition)
  participant R as Reconciler
  participant W2 as Worker B
  participant P as Postgres

  W1->>P: claim (attempt 1), then stalls, no heartbeats
  R->>P: lease expired → queued
  W2->>P: claim (attempt 2)
  W2->>P: commit fenced on attempt 2 → succeeded, 5 values
  W1->>P: wakes, commit fenced on attempt 1
  P-->>W1: 0 rows → LostLeaseError, ROLLBACK
  note over P: still exactly 5 values
```

## Guarantees

- **Exactly one set of values per version**, whatever the sequence of retries, crashes, stalls and
  duplicate deliveries.
- **Exactly one stored review per user action**, even when the network loses the response.
- **Exactly one new version per distinct upload.**

## Evidence

- `chaos.mjs kill-worker` asserts 6 values (not 12) after a crash and recovery; `flushall` asserts
  the value count is identical before and after.
- `packages/db/test/integration/ledger.test.ts` — "lets exactly one of many concurrent claimers
  win"; "never re-runs a succeeded extraction (retry / redelivery is a no-op)"; "rejects a commit
  from a worker whose lease expired and was re-claimed (fencing token)"; "the database refuses a
  second active run for the same version, whatever the code path"; "concurrent uploads of the same
  new version produce exactly one version 2"; "stores a double-submitted review once (idempotency key)"
- `apps/worker/test/integration/worker.test.ts` — "is idempotent under re-delivery: a second run of
  the same job does nothing"
- `apps/api/test/integration/api.test.ts` — "approves, and replays an identical request with the
  same Idempotency-Key"
