# B4 — Carry-over: does a reviewer's earlier judgement still hold?

**Trigger:** inside `commitRun` (B2 steps 16–17), under the document row lock, for every field of the
new version. **Code:** [packages/core/src/carryover.ts](../../../packages/core/src/carryover.ts)
(`planCarryOver`, `isUnchanged`); baseline loading in
[packages/db/src/runs.ts](../../../packages/db/src/runs.ts) (`loadBaseline`, `insertPlannedValues`).

**The point of this flow:** after a revised document is uploaded, the reviewer re-checks exactly what
changed, and nothing else. On the fixture, uploading `invoice-001.v2.pdf` leaves exactly `due_date`
and `total_amount` pending.

## Which version is the baseline

```mermaid
flowchart LR
  v1["v1 · succeeded<br/>(reviewed)"]:::ok
  v2["v2 · superseded"]:::muted
  v3["v3 · failed"]:::muted
  v4["v4 · being committed"]:::ours
  v4 -.->|"baseline = latest EARLIER version<br/>with a succeeded run"| v1
  classDef ok fill:#e3f4ea,stroke:#2e9d63,color:#123d26
  classDef muted fill:#eef0f3,stroke:#6b7482,color:#1c2430
  classDef ours fill:#e5ecfb,stroke:#2f5bd3,color:#13265c
```

Versions whose extraction was superseded or failed have no values to compare with, so they are
skipped. The baseline's **latest review per value** is loaded in the same transaction that holds the
document lock, so a review cannot land between "read the baseline" and "write the new version".

## The decision per field

```mermaid
flowchart TD
  s(["new field result + baseline"]) --> nb{"any baseline<br/>version?"}
  nb -->|no| initial["initial<br/>pending"]:::pend
  nb -->|yes| has{"field exists<br/>in baseline?"}
  has -->|no| added["added<br/>pending"]:::pend
  has -->|yes| gap{"gap in either<br/>version?"}
  gap -->|"both gaps"| un1["unchanged"]:::same
  gap -->|"only one is a gap"| ch1["changed<br/>pending + previous shown"]:::pend
  gap -->|"neither"| sv{"same extracted value?<br/>(strings case-insensitive,<br/>others canonical-equal)"}
  sv -->|no| ch2["changed<br/>pending + previous shown"]:::pend
  sv -->|yes| eq{"same normalised quote,<br/>OR old quote still verbatim<br/>somewhere in the new text?"}
  eq -->|no| ch3["changed<br/>pending + previous shown"]:::pend
  eq -->|yes| un2["unchanged"]:::same
  un1 --> rv{"baseline value<br/>was reviewed?"}
  un2 --> rv
  rv -->|yes| carry["carry: new review row<br/>source = carry_over, reviewer = system,<br/>carried_from_review_id = original<br/>state approved / corrected, carried"]:::ok
  rv -->|no| keep["pending<br/>(unchanged, never reviewed)"]:::pend

  classDef pend fill:#fff1e4,stroke:#b0621a,color:#5c2e05
  classDef same fill:#e5ecfb,stroke:#2f5bd3,color:#13265c
  classDef ok fill:#e3f4ea,stroke:#2e9d63,color:#123d26
```

## Why "unchanged" is defined this way

| Design choice                                   | Reason                                                                                                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Content, never position**                     | v2 inserts "(REVISED)" in the header and a new paragraph, shifting every offset. Offsets or line numbers would mark everything as changed.                               |
| **Value must match**                            | A changed number is never auto-carried, even if the model happened to cite an unchanged line.                                                                           |
| **"Old quote still present" is enough**         | The model is non-deterministic: on v2 it may quote the new sentence "supersedes the version issued on 2025-09-14" for `issue_date`. The approved passage "Issue Date: 2025-09-14" is still there, so the approval still holds. |
| **Compare extracted values, not corrected ones** | Like with like. If v1 was corrected X → Y and v2 extracts X from the same passage again, the correction Y carries. If v2's document now *says* Y, that's a change and the reviewer confirms it. |
| **Gap → gap is unchanged**                      | A confirmed absence ("Confirm missing") carries forward.                                                                                                                  |
| **Strings compare case-insensitively**          | The model varies casing between runs ("Meridian" vs "MERIDIAN"); that isn't a change.                                                                                    |

## The fixture, field by field

| Field            | v1 (approved)                        | v2 extracted                         | Rule outcome                                | Result            |
| ---------------- | ------------------------------------ | ------------------------------------ | ------------------------------------------- | ----------------- |
| `invoice_number` | INV-2025-0847                        | INV-2025-0847                        | same value, same quote                      | carried over      |
| `issue_date`     | 2025-09-14                           | 2025-09-14                           | same value, old quote still present         | carried over      |
| `vendor_name`    | MERIDIAN OFFICE SUPPLIES LLC         | MERIDIAN OFFICE SUPPLIES LLC         | same value, same quote                      | carried over      |
| `due_date`       | 2025-10-14                           | 2025-11-13                           | value differs                               | **pending**, "In v1: Oct 14, 2025 (approved)" |
| `total_amount`   | 5230.29                              | 6126.45                              | value differs                               | **pending**, "In v1: $5,230.29 (approved)"    |

## What gets written

| Plan                  | `change_kind` | `previous_value_id` | New review row                   | `review_state` / `review_carried` |
| --------------------- | ------------- | ------------------- | -------------------------------- | --------------------------------- |
| initial               | `initial`     | NULL                | —                                | `pending` / false                 |
| added                 | `added`       | NULL                | —                                | `pending` / false                 |
| changed               | `changed`     | baseline value      | —                                | `pending` / false                 |
| unchanged, unreviewed | `unchanged`   | baseline value      | —                                | `pending` / false                 |
| unchanged, reviewed   | `unchanged`   | baseline value      | copy of the latest review, `carry_over` | `approved` or `corrected` / **true** |

Carried reviews chain: if v3 carries from v2's carried review, `carried_from_review_id` points at
v2's carried row, which points at v1's human review.

## Tests

- `packages/core/test/carryover.test.ts` — "leaves exactly the two changed fields for re-review";
  "links changed values to their previous version so the reviewer sees what changed"; "carries over
  when the model quotes a DIFFERENT passage for an unchanged value"; "does not report a change when
  the model varies string casing between runs"; "never carries when the value differs, even if the
  old passage still exists"; "carries a correction (not just approvals) for an unchanged passage";
  "keeps unchanged-but-never-reviewed values pending"; "treats a v2 hallucination (gap) of a
  previously approved value as changed"; "gap → gap is unchanged and carries the review"; "gap →
  value and value → gap are changes"; "marks fields absent from the baseline as added"
- `packages/db/test/integration/ledger.test.ts` — "leaves exactly the two changed values for
  re-review, with their previous value and review"
- `scripts/chaos.mjs reextract` — the same assertion against the live stack and real Gemini
