# X1 — Transactions, locks and fences

Every write in the system, in one table: its transaction boundary, the lock it takes, and the fence
it checks. If you change a write path, this is the page to re-read.

## Settings

| Setting                  | Value                                     | Where                                                       |
| ------------------------ | ----------------------------------------- | ----------------------------------------------------------- |
| Isolation level          | Postgres default, **Read Committed**      | no override anywhere                                        |
| Interactive tx timeout   | 15 s (`timeout`), 5 s to start (`maxWait`) | `tx()` in [packages/db/src/client.ts](../../../packages/db/src/client.ts) |
| Locks used               | row `FOR UPDATE` / `FOR SHARE` on `documents`; one transaction-scoped advisory lock | `lockDocument`, `submitReview`, `reconcile` |
| Fencing token            | `extraction_runs.attempt`                 | every update of an `extracting` run                         |

**Why Read Committed is enough.** Each statement sees everything committed before it started. So
once a transaction has acquired the document row lock, every later statement in it sees the latest
committed state of that document (versions, runs, reviews). The lock provides the ordering; no
`SERIALIZABLE` retries are needed.

## Write paths

| Function (package `db`)  | Called by                  | Transaction                       | Lock                                                       | Fence / guard                                                              |
| ------------------------ | -------------------------- | --------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------- |
| `createDocument`         | R1, seed                   | one tx: 4 inserts + 1 update      | none (new rows)                                            | PK on `documents.id` (seed ids)                                            |
| `addVersion`             | R2                         | one tx                            | **`documents` FOR UPDATE**                                 | sha256 dedupe; `UNIQUE (document_id, version_no)`; supersede in the same tx |
| `retryCurrentVersion`    | R7                         | one tx                            | **`documents` FOR UPDATE**                                 | latest run must be `failed`/`superseded`; partial unique index             |
| `submitReview`           | R8                         | one tx (+ replay read before it)  | **`documents` FOR SHARE**                                  | value must be on the current version; `UNIQUE (client_request_id)`         |
| `claimRun`               | worker (B2)                | single `UPDATE … RETURNING`       | the run row, for the statement                             | `status = queued` (or expired lease) and `attempt < max_attempts`          |
| `heartbeat`              | worker (B2)                | single `UPDATE`                   | run row                                                    | `status = extracting AND attempt = mine`                                   |
| `saveParsedText`         | worker (B2)                | single `UPDATE` then read         | version row                                                | `WHERE parsed_text IS NULL` (write-once)                                   |
| `recordLlmCall`          | worker (B2)                | single insert                     | —                                                          | —                                                                          |
| `commitRun`              | worker (B2)                | **one tx**: fence + baseline + values + carried reviews | **`documents` FOR UPDATE**              | `status = extracting AND attempt = mine`; `UNIQUE (version_id, field_key)`; one-succeeded-run index |
| `failAttempt`, `failRun`, `releaseRun` | worker (B2, B6) | single `UPDATE`                 | run row                                                    | `status = extracting AND attempt = mine`                                   |
| `reconcile`              | worker (B5)                | one tx                            | **advisory xact lock 7340001** (try, non-blocking)          | expired leases only; due runs by `last_dispatched_at`                      |
| `markDispatched`         | API (R1/R2/R7), reconciler | single `updateMany`               | run rows                                                   | — (idempotent timestamp)                                                   |

Reads take no locks. `getDocument` runs its reads in one `REPEATABLE READ` transaction so the
detail response is a single snapshot (R4); `listDocuments`, `getProgress` and `getVersionFile` are
single queries outside a transaction.

## Which operations wait for which

All per-document coordination goes through one row: `documents.id`.

| Holding ↓ / Requesting →    | upload version (`FOR UPDATE`) | commit extraction (`FOR UPDATE`) | retry (`FOR UPDATE`) | review (`FOR SHARE`) |
| --------------------------- | ----------------------------- | -------------------------------- | -------------------- | -------------------- |
| upload version              | waits                         | waits                            | waits                | waits                |
| commit extraction           | waits                         | waits                            | waits                | waits                |
| retry                       | waits                         | waits                            | waits                | waits                |
| review                      | waits                         | waits                            | waits                | **runs in parallel** |

```mermaid
flowchart LR
  subgraph excl [Exclusive: FOR UPDATE]
    up[addVersion]
    cm[commitRun]
    rt[retryCurrentVersion]
  end
  subgraph shared [Shared: FOR SHARE]
    rv1[submitReview]
    rv2[submitReview]
  end
  doc[("documents row<br/>(one per document)")]
  up ==> doc
  cm ==> doc
  rt ==> doc
  rv1 --> doc
  rv2 --> doc
```

What this ordering buys:

| Race                                        | Outcome because of the lock                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Review vs new version upload                | Review lands first (and is carried to the new version) or is refused `VERSION_NOT_CURRENT`   |
| Review vs extraction commit of a new version | The commit reads the baseline's reviews after every earlier review committed                |
| Two uploads                                 | Become v2 and v3, never two v2s                                                             |
| Upload vs commit of the previous version    | Commit runs first (and its values become the baseline) or its fence fails (superseded)      |
| Two retries                                 | One new run; the second gets 409                                                            |

Different documents never contend: there is no table-level lock and no global lock on any request
path. The only global lock is the reconciler's advisory lock, which is non-blocking (`try`).

## Deadlock analysis

- Request paths take **at most one** lock (the document row), so they can't deadlock with each other.
- `commitRun` takes the document lock, then updates its own run row; `addVersion` takes the document
  lock, then updates run rows. Both take the document lock **first**, so the order is consistent.
- `claimRun`, `heartbeat`, `fail*`, `releaseRun` lock only a run row and hold no other lock.
- `reconcile` updates run rows inside its transaction without the document lock, so it never waits
  for a document lock. It can wait briefly on a run row held by `commitRun` or `addVersion`.
- The one multi-row overlap is `addVersion` (supersedes a document's in-flight runs) against
  `reconcile` (requeues expired runs across documents). Two multi-row updates could in principle lock
  rows in opposite orders, but because every upload supersedes all older in-flight runs, a document
  has **at most one** in-flight run at a time, so the overlap is at most one row and no cycle can
  form. If one ever did, Postgres would abort one side: the upload would get a 500 and could be
  resent, the reconciler would retry next round.

## Tests

- `packages/db/test/integration/ledger.test.ts` — concurrent claimers, fencing, concurrent uploads,
  supersede, leader election, review idempotency
- [F6](../failures/F6-duplicate-delivery.md) lists every race and what stops it
