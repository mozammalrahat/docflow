# 04 — Data model

Everything that must survive lives in Postgres. Seven tables, all `snake_case`. Source of truth:
[packages/db/prisma/schema.prisma](../../packages/db/prisma/schema.prisma) and the hand-written SQL
at the end of [the init migration](../../packages/db/prisma/migrations/20261127103623_init/migration.sql).

## Entity–relationship diagram

```mermaid
erDiagram
  documents ||--|{ document_versions : "has versions"
  documents |o--o| document_versions : "current_version_id"
  document_versions ||--|| document_files : "PDF bytes"
  document_versions ||--|{ extraction_runs : "extracted by"
  extraction_runs ||--o{ llm_calls : "one per attempt"
  document_versions ||--o{ extracted_values : "has values"
  extraction_runs ||--o{ extracted_values : "produced"
  extracted_values |o--o{ extracted_values : "previous_value_id (baseline)"
  extracted_values ||--o{ value_reviews : "reviewed by (append-only)"
  extracted_values |o--o| value_reviews : "latest_review_id"
  value_reviews |o--o{ value_reviews : "carried_from_review_id"

  documents {
    text id PK "doc-invoice-001 for seeds, uuid otherwise"
    DocType type "invoice | lease | market_report"
    text title
    uuid current_version_id FK "UNIQUE"
    timestamptz created_at
    timestamptz updated_at
  }
  document_versions {
    uuid id PK
    text document_id FK
    int version_no "UNIQUE with document_id, >= 1"
    text file_sha256 "dedupes identical re-uploads"
    text file_name
    text parsed_text "write-once"
    text parser_version
    int page_count
  }
  document_files {
    uuid version_id PK "FK"
    bytea bytes
    text mime_type
    int size_bytes
  }
  extraction_runs {
    uuid id PK
    uuid version_id FK
    RunStatus status "queued | extracting | succeeded | failed | superseded"
    int attempt "fencing token"
    int max_attempts "default 3"
    text lease_owner "host:pid"
    timestamptz lease_expires_at "set iff extracting"
    timestamptz last_dispatched_at "outbox marker"
    text error_code
    text error_message
    text model
  }
  llm_calls {
    uuid id PK
    uuid run_id FK
    int attempt
    text model
    jsonb request "full prompt + params"
    jsonb response "raw"
    text error
    int input_tokens
    int output_tokens
    int latency_ms
  }
  extracted_values {
    uuid id PK
    uuid version_id FK "UNIQUE with field_key"
    uuid run_id FK
    text field_key
    FieldType field_type "string | date | money | number | percent"
    int position
    text raw_value
    text normalized_value
    text evidence "verbatim quote"
    int evidence_start "offset into parsed_text"
    int evidence_end
    bool is_gap
    text gap_reason
    text gap_detail
    text consistency "ok | value_not_in_evidence"
    ChangeKind change_kind "initial | unchanged | changed | added"
    uuid previous_value_id FK
    ReviewState review_state "denormalised"
    bool review_carried "denormalised"
    uuid latest_review_id FK "UNIQUE"
  }
  value_reviews {
    uuid id PK
    uuid value_id FK
    ReviewAction action "approve | correct"
    text corrected_value "normalised"
    text note
    text reviewer "reviewer | system"
    ReviewSource source "human | carry_over"
    uuid carried_from_review_id FK
    text client_request_id "UNIQUE idempotency key"
  }
```

## How versions, values and reviews relate

```mermaid
flowchart LR
  subgraph v1 [Version 1]
    r1[run v1 · succeeded]
    a1["due_date = 2025-10-14<br/>quote: Due Date: 2025-10-14"]
    b1["vendor_name = MERIDIAN…<br/>quote: MERIDIAN OFFICE…"]
    ra1([review: approve · human])
    rb1([review: approve · human])
    a1 --- ra1
    b1 --- rb1
  end
  subgraph v2 [Version 2 — revised]
    r2[run v2 · succeeded]
    a2["due_date = 2025-11-13<br/>change_kind = changed<br/>review_state = pending"]
    b2["vendor_name = MERIDIAN…<br/>change_kind = unchanged<br/>review_state = approved, carried"]
    rb2([review: approve · carry_over · system])
    b2 --- rb2
  end
  a2 -. previous_value_id .-> a1
  b2 -. previous_value_id .-> b1
  rb2 -. carried_from_review_id .-> rb1
```

- **Versions are never edited or deleted.** A new upload adds a version and moves
  `documents.current_version_id`. Old versions, their values, their text and their reviews stay
  queryable (`GET /documents/:id/versions/:n`).
- **Values are immutable LLM output** after validation. A correction never touches the value: it is
  a `value_reviews` row with `action = correct`. The API derives
  `effectiveValue = latest review's corrected_value ?? normalized_value`.
- **Reviews are append-only.** `latest_review_id`, `review_state` and `review_carried` on the value
  are a denormalised pointer to the newest review, updated in the same transaction that inserts it.
- **Carry-over is explicit data, not inference.** The new value points at the baseline value
  (`previous_value_id`); a carried review is a new row with `source = carry_over`,
  `reviewer = system` and `carried_from_review_id` pointing at the original human review.

## Constraints and the promise each one keeps

Indexes and checks are the last line of defence: they hold even if a code path is wrong.

| Constraint                                                                                         | Kind                 | Promise it keeps                                                                                                   |
| -------------------------------------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `extracted_values (version_id, field_key)`                                                         | unique               | **Extracting a version twice can never duplicate values**, whatever the path (retry, crash recovery, double job). |
| `extraction_runs_one_active_per_version` on `(version_id) WHERE status IN ('queued','extracting','succeeded')` | partial unique | At most one live or successful run per version. A second `succeeded` is impossible; retry after `failed` is allowed. |
| `extraction_runs_lease_shape`: `(status = 'extracting') = (lease_expires_at IS NOT NULL)`           | CHECK                | No run is `extracting` without a lease, so the reconciler can always see it expire. **Nothing is stuck forever.**  |
| `extraction_runs_attempt_range`: `attempt >= 0 AND max_attempts >= 1`                               | CHECK                | The fencing token and retry budget are sane.                                                                       |
| `extracted_values_gap_shape`                                                                       | CHECK                | A gap has a reason and no value or evidence; a value always has a normalised value, a quote and its offsets.     |
| `value_reviews_correct_needs_value`: `action <> 'correct' OR corrected_value IS NOT NULL`           | CHECK                | A correction always says what the right value is.                                                                  |
| `value_reviews_carry_shape`: `(source = 'carry_over') = (carried_from_review_id IS NOT NULL)`      | CHECK                | Every carried review points at the human review it came from; human reviews never claim to be carried.            |
| `value_reviews.client_request_id`                                                                  | unique               | A double-clicked or retried review is stored once.                                                                 |
| `document_versions (document_id, version_no)`, `version_no >= 1`                                   | unique + CHECK       | Concurrent uploads can't both become "version 2".                                                                  |
| `documents.current_version_id`, `extracted_values.latest_review_id`                                | unique               | One-to-one pointers stay one-to-one.                                                                               |
| `extraction_runs_queued_dispatch_idx` (`WHERE status = 'queued'`), `extraction_runs_lease_idx` (`WHERE status = 'extracting'`) | partial index | Reconciler scans touch only in-flight runs, so they stay cheap as history grows.                           |

## Modelling decisions

| Decision                         | Choice                                                    | Why                                                                                                                                              |
| -------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Run row as the outbox            | `extraction_runs` is both the job's state and the record that a job must exist | A job is never "only in Redis". If Redis loses it, `status = 'queued'` plus a stale `last_dispatched_at` tells the reconciler to send it again. |
| Fencing token                    | `attempt`, incremented on every claim                     | A worker that lost its lease (slow, partitioned, superseded) can't heartbeat or commit: every write checks `attempt = <the one I claimed>`.     |
| Document status                  | **Derived** from the current version's latest run         | One source of truth; it can't drift. See [05](05-state-machines.md).                                                                           |
| Parsed text                      | Stored on the version, written once (`saveParsedText` only fills NULL) | Version N's evidence is validated and displayed against version N's text forever, even if the parser library is upgraded.           |
| PDF bytes                        | `bytea` in a side table                                   | Listing versions never drags blobs along; one system of record for the stack. At scale they move to object storage.                            |
| Corrections                      | Annotation beside the value, append-only history          | Provenance: what the model said, what it quoted, who changed it and why. Carry-over compares extracted values like with like.                 |
| Denormalised review state        | `review_state`, `review_carried`, `latest_review_id` on the value | Progress is a plain count over values; no "latest row per group" query on every list request.                                           |
| Field catalogue                  | In code (`packages/core/src/fields.ts`), synced with `fixtures/expected-fields.json` by a test | It's versioned configuration that ships with the extractor; a table would add migrations without benefit.                    |
| Document ids                     | Text: fixture ids for seeds (`doc-invoice-001`), UUIDs for uploads | Seeds are idempotent and recognisable; the brief's fixture ids work as URLs.                                                     |

## Who writes what

| Table               | Written by (function in `packages/db/src`)                                                       | Never                                       |
| ------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `documents`         | `createDocument`, `addVersion` (current pointer), `seedFixtures`                                  | deleted                                     |
| `document_versions` | `createDocument`, `addVersion` (insert); `saveParsedText` (fills `parsed_text` once)              | updated after `parsed_text` is set; deleted |
| `document_files`    | `createDocument`, `addVersion`                                                                    | updated, deleted                            |
| `extraction_runs`   | insert: upload, `retryCurrentVersion`; update: `claimRun`, `heartbeat`, `failAttempt`, `failRun`, `releaseRun`, `commitRun`, `addVersion` (supersede), `reconcile`, `markDispatched` | deleted |
| `llm_calls`         | `recordLlmCall` (one per attempt, success or error)                                               | updated, deleted                            |
| `extracted_values`  | `commitRun` (insert, all fields at once); `submitReview` / carry-over (only the three review columns) | any extraction column updated; deleted  |
| `value_reviews`     | `submitReview` (human), `commitRun` (carry-over)                                                  | updated, deleted                            |
