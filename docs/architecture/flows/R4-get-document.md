# R4 — `GET /documents/:id` and `GET /documents/:id/versions/:n`: the review page

**Trigger:** opening `/documents/:id` (current version) or `/documents/:id?v=n` (any version,
read-only unless it is current). Polls every 2 s while the document or viewed version is `queued` /
`extracting`, every 15 s otherwise, and refetches after every review, upload and retry.
**Entry points:** [apps/api/src/routes/documents.ts:72](../../../apps/api/src/routes/documents.ts#L72)
and [:78](../../../apps/api/src/routes/documents.ts#L78).

**The point of this flow:** assemble everything a reviewer needs in one response: each value with
its quote and offsets into *that version's* text, its review history, and for changed values the
previous version's value and review.

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser (useDocument)
  participant A as API
  participant P as Postgres

  B->>A: GET /api/documents/:id  (or …/versions/:n)
  A->>A: zod: id ≤ 200 chars, n positive int
  A->>P: Q1: document + all versions (id, version_no, created_at)<br/>+ each version's latest run status
  alt document missing
    A-->>B: 404 DOCUMENT_NOT_FOUND
  else n given but no such version
    A-->>B: 404 VERSION_NOT_FOUND
  end
  A->>A: status = documentStatusFromRun(current version's latest run)<br/>target = requested version, else current
  A->>P: Q2: target version: parsed_text, latest run,<br/>values ORDER BY position, each with latest review,<br/>full review history, previous value (+ its version_no, latest review)
  A->>A: per value: effectiveValue = correction ?? normalized_value<br/>(same for the previous value), progress = computeProgress
  A->>A: toDetail → DocumentDetail contract
  A-->>B: 200 DocumentDetail
  B->>B: groupValues: needs review (changed first) · gaps · reviewed<br/>evidenceSegments: split text at every quote boundary
  B->>B: render value cards beside the highlighted text
```

## Steps

| #     | Component      | What happens                                                                                                                         | Reads                                                                                                         | Tx · lock                    | If this step fails →                                                   |
| ----- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------- |
| 1–2   | Browser → API  | `useDocument(id, v?)`; URL `?v=n` selects a version, absent means current                                                             | —                                                                                                             | —                            | Network error → retried; cached view stays                            |
| 3     | API → Postgres | `getDocument` Q1: the document and the list of versions with each one's latest run status (for the version dropdown)                  | `documents`, `document_versions`, `extraction_runs`                                                           | plain read                   | —                                                                      |
| 4–5   | API            | 404s                                                                                                                                 | —                                                                                                             | —                            | UI shows "Could not load this document" with a link back              |
| 6     | API            | Document status derived from the **current** version, even when viewing an older one                                                 | —                                                                                                             | —                            | —                                                                      |
| 7     | API → Postgres | `getVersionView` Q2: everything about the target version                                                                             | `document_versions.parsed_text`, `extraction_runs`, `extracted_values`, `value_reviews` (latest + history), previous `extracted_values` and their latest review | plain read, separate from Q1 | —                                                                      |
| 8     | API            | `effectiveValue` for each value and its previous value; progress buckets                                                             | —                                                                                                             | —                            | —                                                                      |
| 9–10  | API → Browser  | `toDetail`: `normalized_value` → `value`, `parsed_text` → `text`, dates → ISO                                                         | —                                                                                                             | —                            | —                                                                      |
| 11    | Browser        | `groupValues` orders the queue; `evidenceSegments` builds highlight spans (overlapping quotes get both value ids)                    | —                                                                                                             | —                            | —                                                                      |
| 12    | Browser        | Renders by version status: queued/extracting → spinner (+ "View v(n-1) meanwhile"); failed → error + Retry; superseded → explanation; succeeded → value cards + text. A non-current version shows the read-only banner and no actions | —                                                                                                             | —                            | —                                                                      |

## What a value in the response carries

| Field                                   | Source                                             | Used by the UI for                                           |
| --------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------ |
| `value`, `rawValue`                     | `normalized_value`, `raw_value`                    | Display (formatted by type); canonical value in a tooltip     |
| `effectiveValue`                        | latest review's correction, else `value`           | The value shown as "current truth"; extracted one struck out |
| `evidence`, `evidenceStart/End`         | validated quote + offsets into `text`              | Quote under the value; highlight and scroll in the text pane |
| `isGap`, `gapReason`, `gapDetail`       | validation result                                  | "Not found" group with the reason label                      |
| `consistency`                           | `value_not_in_evidence` check                      | Amber "Check: value not visible in the quote" chip           |
| `changeKind`, `previous`                | carry-over plan, baseline value + its latest review | "Changed" chip, "In v1: … (approved)"                         |
| `reviewState`, `reviewCarried`, `latestReview`, `reviewHistory` | denormalised columns + `value_reviews` | Chips, "Carried over from the previous version", history list |

## Guarantees

- **Version N is always shown against version N's text.** Offsets were computed against that exact
  `parsed_text` when the value was validated, and the text is write-once.
- **Old versions stay complete:** `…/versions/:n` returns their values, reviews and text exactly as
  they were, including superseded and failed versions.

## Notes and findings

- **Q1 and Q2 are separate reads, not one snapshot.** If a new version is committed between them,
  the response can momentarily disagree with itself (e.g. `versions` doesn't list the version that
  `version` describes, or `isCurrent` is stale). Harmless here because the next poll (≤ 2 s while
  extracting) corrects it and writes are guarded server-side (`VERSION_NOT_CURRENT`). Running both
  reads in one `REPEATABLE READ` transaction would remove it.
- Every value's full review history is returned on every poll. Fine at this size; at scale the
  history would load on demand.
- `gapDetail` is in the response, but the UI doesn't show it (finding 2 in the index).

## Code

- Routes: [apps/api/src/routes/documents.ts:72](../../../apps/api/src/routes/documents.ts#L72), [:78](../../../apps/api/src/routes/documents.ts#L78)
- Queries: [packages/db/src/queries.ts:160](../../../packages/db/src/queries.ts#L160) (`getDocument`), [:206](../../../packages/db/src/queries.ts#L206) (`getVersionView`)
- Serialisation: [apps/api/src/serialize.ts](../../../apps/api/src/serialize.ts)
- UI: [apps/web/src/pages/DocumentPage.tsx](../../../apps/web/src/pages/DocumentPage.tsx), [apps/web/src/components/ValueCard.tsx](../../../apps/web/src/components/ValueCard.tsx), [apps/web/src/components/EvidencePane.tsx](../../../apps/web/src/components/EvidencePane.tsx), [apps/web/src/lib/review-order.ts](../../../apps/web/src/lib/review-order.ts)

## Tests

- `apps/api/test/integration/api.test.ts` — "returns values beside their evidence with offsets into
  that version's text"; "404s unknown documents and versions"; "carries over unchanged reviews and
  leaves exactly the changed values pending"
- `apps/web/test/review-order.test.ts` — ordering and overlapping highlight segments
