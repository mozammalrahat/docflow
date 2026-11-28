# U2 — The reviewer's journey, end to end

The brief's core scenario across every component: review v1 of the invoice, upload the revised PDF,
and end with **exactly the two changed values** to re-review. This stitches together R1–R8 and
B1–B5; each step links to the flow that explains it in detail.

```mermaid
sequenceDiagram
  autonumber
  actor U as Reviewer
  participant B as Browser
  participant A as API
  participant P as Postgres
  participant Q as Redis
  participant W as Worker
  participant G as Gemini

  note over P,W: start-up seeded v1 and extracted it (B7, B2)
  U->>B: open the list
  B->>A: GET /documents (R3)
  A-->>B: Invoice: extracted, v1, "5 need review"
  U->>B: open the invoice
  B->>A: GET /documents/doc-invoice-001 (R4)
  A-->>B: 5 values with quotes and offsets into v1's text
  loop for each of the 5 values
    U->>B: Approve
    B->>A: POST /values/:id/review + Idempotency-Key (R8)
    A->>P: tx: FOR SHARE doc, insert review, update value
    A-->>B: 201, refetch → progress 1/5 … 5/5
  end
  U->>B: New version → invoice-001.v2.pdf
  B->>A: POST /documents/doc-invoice-001/versions (R2)
  A->>P: tx: FOR UPDATE doc, v2 + run queued, current = v2
  A-->>B: 202 {versionNo: 2}
  A--)Q: add {runId} (B1)
  B->>B: page shows "Extracting…", polls every 2 s (U1)
  Q-->>W: job
  W->>P: claim (attempt 1, lease 60 s), parse v2, store text (B2)
  W->>G: extract 5 fields from v2's text
  G-->>W: values + quotes
  W->>W: validate quotes against v2's text (B3)
  W->>P: tx: FOR UPDATE doc, fence, baseline = v1 + its reviews,<br/>plan carry-over (B4), insert 5 values + 3 carried reviews
  B->>A: GET /documents/doc-invoice-001 (poll)
  A-->>B: v2 extracted: 2 pending (due_date, total_amount),<br/>3 carried over, each changed value with "In v1: …"
  U->>B: review the two changed values
  B->>A: POST /values/:id/review ×2 (R8)
  A-->>B: progress 5/5 (3 carried over + 2 approved)
```

## What the reviewer sees at each stage

| Stage                  | List row                                  | Document page                                                                                     |
| ---------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------- |
| After start-up         | Extracted · v1 · "5 need review"          | 5 cards under "Needs review", each with its quote; quotes highlighted in the text                 |
| After approving all    | Extracted · v1 · "All reviewed"           | "Nothing left to review", 5 under "Reviewed"                                                       |
| Right after v2 upload  | Extracting · v2                           | "Extracting fields from the document…" + "View v1 meanwhile" (read-only)                          |
| After v2 extraction    | Extracted · v2 · "2 need review"          | `due_date` and `total_amount` under "Needs review", tagged **Changed**, with "In v1: Oct 14, 2025 (approved)" / "In v1: $5,230.29 (approved)"; 3 under "Reviewed" tagged **Carried over** |
| Version dropdown → v1  | —                                         | Read-only banner; v1's values, quotes, text and the original 5 approvals, unchanged               |

## Timing (measured on the live stack with real Gemini)

| Step                                   | Typical time        |
| -------------------------------------- | ------------------- |
| Upload request (R1/R2)                 | ~70 ms              |
| Dispatch to claim                      | < 100 ms            |
| Parse + Gemini call                    | ~2–3 s              |
| Commit                                 | tens of ms          |
| UI notices                             | ≤ 2 s (next poll)   |

## Tests

- `scripts/chaos.mjs reextract` — automates this exact journey against the live stack: approves v1,
  uploads v2, asserts `due_date` and `total_amount` are the only pending values and 3 are carried over
- `apps/api/test/integration/api.test.ts` — "carries over unchanged reviews and leaves exactly the
  changed values pending" (same journey through the HTTP API with a stand-in extractor)
- `packages/db/test/integration/ledger.test.ts` — "leaves exactly the two changed values for
  re-review, with their previous value and review"
