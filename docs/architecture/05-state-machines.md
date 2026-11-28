# 05 — State machines

Every status in the system, every transition, and the function that performs it. All transitions
are single SQL statements or single transactions in [packages/db/src](../../packages/db/src); none
happen in Redis.

## 1. Extraction run (`extraction_runs.status`)

The core lifecycle. Every arrow out of `extracting` is a **fenced** update:
`WHERE status = 'extracting' AND attempt = <claimed attempt>`. A worker that lost its claim matches
zero rows and gives up without writing.

```mermaid
stateDiagram-v2
  direction TB
  [*] --> queued: new row (upload · new version · retry)
  queued --> extracting: claimRun
  extracting --> succeeded: commitRun
  extracting --> queued: failAttempt · releaseRun · reconcile
  extracting --> failed: failRun · failAttempt · reconcile
  queued --> superseded: addVersion
  extracting --> superseded: addVersion
  succeeded --> [*]
  failed --> [*]
  superseded --> [*]

  note right of extracting
    heartbeat every 15 s extends the lease.
    claimRun may also take an extracting run
    whose lease expired (attempt += 1).
  end note
  note left of failed
    Retry never reopens a run:
    it inserts a new queued row.
  end note
```

| Transition                         | Function (file)                                  | Condition in SQL                                                                     | Side effects                                                                    |
| ---------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| → `queued` (new row)               | `createDocument`, `addVersion`, `retryCurrentVersion`, `seedFixtures` (`documents.ts`, `seed.ts`) | partial unique index allows it only if no other queued/extracting/succeeded run exists for the version | API dispatches `{runId}` after commit                                          |
| `queued → extracting`              | `claimRun` (`runs.ts`)                           | `status = 'queued' AND attempt < max_attempts`                                       | `attempt + 1`, `lease_owner = host:pid`, `lease_expires_at = now + LEASE_MS`, `started_at` set once |
| `extracting → extracting` (steal)  | `claimRun`                                       | `status = 'extracting' AND lease_expires_at < now() AND attempt < max_attempts`      | Same as above; the previous holder's token is now stale                          |
| `extracting → extracting` (renew)  | `heartbeat`                                      | `status = 'extracting' AND attempt = $claimed`                                       | Lease extended. **0 rows ⇒ the worker aborts its LLM call**                       |
| `extracting → succeeded`           | `commitRun`                                      | Inside a tx holding `documents … FOR UPDATE`; fenced on `attempt`                    | Inserts values and carried reviews in the same tx; 0 rows ⇒ `LostLeaseError`, rollback |
| `extracting → queued` (retryable)  | `failAttempt`                                    | fenced; `attempt < max_attempts`                                                     | `error_code/message` kept so the UI can show "retrying: …"; BullMQ re-delivers with backoff |
| `extracting → failed` (budget)     | `failAttempt`                                    | fenced; `attempt >= max_attempts`                                                    | `finished_at` set; error shown with a Retry button                               |
| `extracting → failed` (permanent)  | `failRun`                                        | fenced                                                                               | e.g. `PDF_NO_TEXT`, `LLM_NOT_CONFIGURED`, `LLM_BAD_OUTPUT`                       |
| `extracting → queued` (shutdown)   | `releaseRun`                                     | fenced                                                                               | `max_attempts + 1` (a deploy isn't a failure), `last_dispatched_at = NULL` (re-dispatch at once) |
| `extracting → queued / failed` (dead worker) | `reconcile`                                | `status = 'extracting' AND lease_expires_at < now()`, under advisory lock            | `failed` gets `WORKER_LOST`; `last_dispatched_at = NULL`                         |
| `queued/extracting → superseded`   | `addVersion`                                     | all runs of the document's versions in those states, under the document row lock     | `error_code = SUPERSEDED`; the old worker's next heartbeat or commit fails      |

**Why nothing can be stuck in `extracting`:** the `extraction_runs_lease_shape` CHECK guarantees
every extracting run has a `lease_expires_at`; leases only move forward through heartbeats from a
live owner; and the reconciler turns every expired lease into `queued` or `failed` within one
round (10 s). Worst case for a dead worker: 60 s lease + 10 s reconcile interval.

**Why the attempt budget can't loop forever:** `claimRun` requires `attempt < max_attempts`; every
claim increments `attempt`; only a graceful `releaseRun` raises the budget, and only by the one
attempt it gave back.

## 2. Document status (derived, never stored)

`GET /documents` and `GET /documents/:id` compute it from the **current version's latest run**
(`documentStatusFromRun` in `packages/core/src/review.ts`):

```mermaid
flowchart LR
  cv["current version's<br/>latest run status"] --> q{status}
  q -->|queued| dq[queued]
  q -->|extracting| de[extracting]
  q -->|succeeded| dx[extracted]
  q -->|failed| df[failed]
  q -->|"superseded<br/>(should not happen)"| df
```

| Run status   | Document status | UI                                                     |
| ------------ | --------------- | ------------------------------------------------------ |
| `queued`     | `queued`        | Spinner "Waiting for a worker…", polling every 2 s     |
| `extracting` | `extracting`    | Spinner, "attempt n of m" once n > 1                    |
| `succeeded`  | `extracted`     | Values, progress, review actions                       |
| `failed`     | `failed`        | Error code and message, **Retry** button               |
| `superseded` | `failed`        | Defensive only: a current version's run is never superseded (only older versions' runs are). If it ever happened, the user can retry rather than wait forever. |

A **version's** status (shown in the version dropdown and history) is simply its latest run's
status, so history can show `superseded`.

## 3. Value review state

On `extracted_values`: `review_state` (`pending | approved | corrected`) plus `review_carried`.
Set only together with `latest_review_id`, in the same transaction that inserts the review.

```mermaid
stateDiagram-v2
  direction LR
  [*] --> pending: commitRun, nothing to carry
  [*] --> approved: commitRun carries an approval
  [*] --> corrected: commitRun carries a correction
  pending --> approved: approve
  pending --> corrected: correct
  approved --> corrected: correct
  corrected --> approved: approve
  note right of corrected
    review_carried = true only when the state
    came from carry-over. Any human review
    (including re-approving) sets it to false.
  end note
```

Entering `pending` at commit covers `initial`, `changed` and `added` values, and `unchanged`
values whose baseline was never reviewed. A reviewer can also re-submit the same action
(re-approve, or a new correction); the state stays and a new review row is appended.

| Rule                                         | Enforced by                                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Only the **current** version's values can be reviewed | `submitReview` checks `value.version_id = documents.current_version_id` under `FOR SHARE` → else 409 `VERSION_NOT_CURRENT` |
| A correction is valid for the field type     | `normalizeValue(field_type, value)` → else 422 `INVALID_CORRECTION`                                     |
| A human review clears the carried flag       | `submitReview` sets `review_carried = false`                                                            |
| Reviews are never lost on re-review          | `value_reviews` is append-only; the value only moves its `latest_review_id` pointer                     |
| Gaps are reviewable                          | "Approve" on a gap means "confirmed missing"; "Correct" fills in the value the model couldn't verify    |

### Progress buckets

`computeProgress` puts every value in exactly one bucket (they sum to `total`); `gaps` is an
extra, overlapping count:

| Bucket        | Condition                                         |
| ------------- | ------------------------------------------------- |
| `pending`     | `review_state = pending` (includes unreviewed gaps) |
| `carriedOver` | reviewed and `review_carried = true`              |
| `approved`    | `review_state = approved`, not carried            |
| `corrected`   | `review_state = corrected`, not carried           |

## 4. Change kind (set once, at commit)

`change_kind` records what carry-over decided for each value of a new version; it never changes
afterwards. The rule itself is diagrammed in [B4 — Carry-over](flows/B4-carry-over.md).

| `change_kind` | Meaning                                                                                 | Review state at commit                                  |
| ------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `initial`     | No baseline (first successful version)                                                 | `pending`                                               |
| `unchanged`   | Same value and same or still-present evidence (or gap → gap)                           | Carried from the baseline if it was reviewed, else `pending` |
| `changed`     | Value differs, or the old evidence is gone, or gap ↔ value                             | `pending`, with `previous_value_id` for "In v1: …"       |
| `added`       | The field didn't exist in the baseline (catalogue grew)                                | `pending`                                               |

## 5. Version and document lifecycle

```mermaid
stateDiagram-v2
  direction LR
  [*] --> v1: POST /documents<br/>(document + v1 + run)
  v1 --> vN: POST /documents/:id/versions<br/>(new bytes)
  vN --> vN: POST …/versions with identical bytes<br/>→ 200 deduplicated, nothing created
  vN --> vN1: POST …/versions (new bytes)<br/>vN's in-flight run superseded
  note right of vN1
    Every older version stays readable:
    its text, values and reviews are
    never modified or deleted.
  end note
```

## Code

- Run transitions: [packages/db/src/runs.ts](../../packages/db/src/runs.ts)
- Upload, supersede, retry: [packages/db/src/documents.ts](../../packages/db/src/documents.ts)
- Reviews: [packages/db/src/reviews.ts](../../packages/db/src/reviews.ts)
- Status derivation and progress: [packages/core/src/review.ts](../../packages/core/src/review.ts)

## Tests

- `packages/db/test/integration/ledger.test.ts`: "lets exactly one of many concurrent claimers
  win", "rejects a commit from a worker whose lease expired and was re-claimed (fencing token)",
  "requeues transient failures until the attempt budget is spent, then fails visibly", "a graceful
  release does not consume the attempt budget", "requeues expired leases and fails runs that keep
  killing workers", "cancels the in-flight run; the old worker writes nothing; the new version
  extracts".
- `packages/core/test/review.test.ts`: progress buckets and status derivation.
