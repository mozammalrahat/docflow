# X3 — Invariants: what always holds, what enforces it, what proves it

The system's promises as checkable statements. For each: the mechanism in the code, the backstop in
the database (if any), and the test that would fail if it broke.

## Data integrity

| #   | Invariant                                                                 | Enforced by (code)                                    | Backstop (database)                                           | Proven by                                                                                         |
| --- | ------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| I1  | A version has at most one set of values                                   | claim + fenced commit (B2)                            | `UNIQUE (version_id, field_key)`; one-succeeded-run index      | ledger: "never re-runs a succeeded extraction", "rejects a commit … (fencing token)"; chaos `kill-worker`, `flushall` |
| I2  | A version has at most one queued / extracting / succeeded run             | upload, retry under `FOR UPDATE`                      | partial unique `extraction_runs_one_active_per_version`        | ledger: "the database refuses a second active run for the same version, whatever the code path"   |
| I3  | Version numbers are unique and gap-free per document                      | `max + 1` under `FOR UPDATE`                          | `UNIQUE (document_id, version_no)`, `version_no >= 1`          | ledger: "concurrent uploads of the same new version produce exactly one version 2"                |
| I4  | A version's parsed text never changes once written                        | `saveParsedText … WHERE parsed_text IS NULL`          | —                                                              | ledger: "keeps parsed text write-once"                                                            |
| I5  | A stored value's quote appears verbatim in its version's text, at its offsets | `validateField` (B3) before commit                 | `gap_shape` CHECK: a value has quote and offsets              | evidence tests: "turns a paraphrased quote into a gap", "validates against THIS version"          |
| I6  | A gap has a reason and no value                                           | `validateField`                                       | `gap_shape` CHECK                                              | evidence tests; CHECK rejects violations                                                          |
| I7  | Extracted values and their quotes are never modified                      | no update path touches them (only the 3 review columns) | —                                                            | api: "stores a correction beside the extracted value"                                             |
| I8  | Reviews are never updated or deleted                                      | append-only inserts                                   | —                                                              | review history returned in full (R4)                                                              |
| I9  | A correction always carries a valid value of the field's type             | `normalizeValue` on submit                            | `correct_needs_value` CHECK                                    | ledger: "rejects corrections that are not valid for the field type"                               |
| I10 | A carried review points at the review it came from                        | `insertPlannedValues`                                 | `carry_shape` CHECK                                            | carryover tests; ledger re-extraction test                                                        |
| I11 | A value's `review_state` matches its latest review                        | updated in the same tx as the review insert           | `latest_review_id` UNIQUE                                      | ledger and api review tests                                                                       |
| I12 | One user action stores at most one review                                 | idempotency-key replay                                | `UNIQUE (client_request_id)`                                   | ledger: "stores a double-submitted review once"                                                   |

## Liveness (nothing gets stuck)

| #   | Invariant                                                                 | Enforced by                                                    | Backstop                                    | Proven by                                                                       |
| --- | ------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------- |
| L1  | An `extracting` run always has a lease                                    | claim sets it, every exit clears it                            | `lease_shape` CHECK                         | CHECK rejects violations                                                        |
| L2  | An expired lease becomes `queued` or `failed` within one reconcile round  | reconciler (B5)                                                | —                                           | ledger: "requeues expired leases and fails runs that keep killing workers"; chaos `kill-worker` |
| L3  | A `queued` run gets a job within `DISPATCH_AFTER_MS` + one round while Redis is up | API dispatch + reconciler                              | —                                           | ledger: "re-dispatches queued runs … the FLUSHALL path"; chaos `flushall`, `redis-down` |
| L4  | A run can't be retried forever                                            | `attempt < max_attempts` on claim; `WORKER_LOST` on budget     | `attempt_range` CHECK                       | ledger: "requeues transient failures until the attempt budget is spent, then fails visibly" |
| L5  | Every failure ends in a visible state (`queued` with error, or `failed` with code) | `settleFailure` classification (F5)                    | —                                           | worker: "fails permanently on an unreadable PDF …", "fails visibly … no API key" |
| L6  | A restart doesn't consume the retry budget                                | `releaseRun` raises `max_attempts` by one                      | —                                           | ledger + worker: "graceful release does not consume the attempt budget"         |

## Behavioural promises from the brief

| #   | Promise                                                                   | Mechanism                                                        | Proven by                                                     |
| --- | ------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------- |
| P1  | Upload never waits for the LLM (or Redis)                                 | commit then fire-and-forget dispatch (R1)                        | api: "accepts a PDF immediately (202)…"; chaos `instant-upload` (~70 ms), `redis-down` (47 ms) |
| P2  | Restart / kill loses no work                                              | leases, release on shutdown, reconciler                          | chaos `kill-worker`, `flushall`                               |
| P3  | FLUSHALL loses nothing                                                    | Redis holds only `{runId}`                                        | chaos `flushall` (13 → 13 documents, 63 → 63 values)          |
| P4  | Revised invoice leaves exactly the changed values to review               | carry-over rule (B4)                                              | carryover unit test, ledger, api, chaos `reextract`           |
| P5  | Earlier versions and their reviews stay queryable                         | no deletes; `GET …/versions/:n`                                   | api: "404s unknown documents and versions" + version views    |
| P6  | Only the current version is reviewable                                    | `VERSION_NOT_CURRENT` under `FOR SHARE`                          | api tests                                                     |
| P7  | An uploaded file is only ever served as a PDF                             | stored and served as `application/pdf` with `nosniff` (R5)       | api: "never serves an upload as anything but a PDF…"          |

## Not enforced (known limits)

| Gap                                                          | Where discussed                    |
| ------------------------------------------------------------ | ---------------------------------- |
| Postgres outage behaviour is reasoned, not tested            | [F7](../failures/F7-postgres-down.md) |
| The detail response is two reads, not one snapshot           | [R4](../flows/R4-get-document.md)  |
| A quote occurring twice is highlighted at its first occurrence | [B3](../flows/B3-evidence-validation.md) |
| No authentication; every review is by `reviewer`             | root README, X5                    |
