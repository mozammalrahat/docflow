# R3 — `GET /documents`: the document list

**Trigger:** opening the list page (`/`), then automatic polling: every 2 s while any document is
`queued` or `extracting`, every 15 s otherwise, and on window focus. Also invalidated after every
upload, new version and retry. **Entry point:**
[apps/api/src/routes/documents.ts:68](../../../apps/api/src/routes/documents.ts#L68).

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser (useDocuments)
  participant N as nginx
  participant A as API
  participant P as Postgres

  loop every 2 s if any row is queued/extracting, else 15 s (paused while tab hidden)
    B->>N: GET /api/documents
    N->>A: GET /documents
    A->>P: SELECT documents ORDER BY created_at DESC<br/>+ current version (version_no)<br/>+ its latest run<br/>+ its values (review_state, review_carried, is_gap)
    P-->>A: rows
    A->>A: per document: status = documentStatusFromRun(latest run)<br/>progress = computeProgress(values)
    A->>A: toListItem: dates → ISO strings
    A-->>B: 200 {documents: [...]}
    B->>B: render rows: status badge, vN, progress bar,<br/>"N need review", Retry on failed, New version
    B->>B: decide next interval from the statuses
  end
```

## Steps

| #   | Component       | What happens                                                                                                                       | Reads                                                                                       | Tx · lock                         | If this step fails →                                                                                                  |
| --- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 1–2 | Browser → nginx | TanStack Query `useDocuments`; `refetchInterval` returns 2 000 ms if any document is active, else 15 000 ms                        | —                                                                                           | —                                 | Network/5xx/429 → retried up to 3 times; the last good data stays on screen; the health banner explains outages     |
| 3–4 | API → Postgres  | `listDocuments`: one Prisma query with nested selects (Prisma issues a few SQL statements)                                         | `documents`, `document_versions` (current), `extraction_runs` (latest of current), `extracted_values` (3 columns) | no transaction, no locks; plain reads | Postgres down → 500; UI keeps the cached list                                                                         |
| 5   | API             | Document status is **derived** from the current version's latest run (no run → `queued`); progress from the denormalised review columns | —                                                                                           | —                                 | —                                                                                                                     |
| 6–7 | API → Browser   | `toListItem` maps to the `DocumentListItem` contract                                                                               | —                                                                                           | —                                 | —                                                                                                                     |
| 8–9 | Browser         | `DocumentsPage`: "Extracted" rows show the segmented bar and "N need review"; `failed` rows show the error code and **Retry**; `extracting` rows show "attempt n of m" after a retry | —                                                                                           | —                                 | —                                                                                                                     |

## Response

`200 { documents: DocumentListItem[] }`, newest first. Each item: `id, type, title, createdAt,
updatedAt, currentVersionNo, status, run { status, attempt, maxAttempts, errorCode, errorMessage,
model, startedAt, finishedAt }, progress { total, pending, approved, corrected, carriedOver, gaps }`.

## Guarantees

- The status shown can't drift from the truth: it's computed from the run row on every request,
  never stored.
- Progress is a count over denormalised columns updated in the same transaction as each review, so
  it always matches the detail page.

## Notes and findings

- **No pagination.** Every document and every value of every current version is read on each poll.
  Fine at fixture scale; at 10,000 documents this needs cursor pagination and a stored progress row
  (see X5).
- `updated_at` on `documents` only changes when the document row itself is updated (new version),
  not on reviews or extraction, so "updated n min ago" means "last new version".

## Code

- Route: [apps/api/src/routes/documents.ts:68](../../../apps/api/src/routes/documents.ts#L68)
- Query: [packages/db/src/queries.ts:49](../../../packages/db/src/queries.ts#L49) (`listDocuments`)
- Derivations: [packages/core/src/review.ts](../../../packages/core/src/review.ts) (`computeProgress`, `documentStatusFromRun`)
- UI: [apps/web/src/pages/DocumentsPage.tsx](../../../apps/web/src/pages/DocumentsPage.tsx), [apps/web/src/lib/queries.ts](../../../apps/web/src/lib/queries.ts) (`useDocuments`)

## Tests

- `apps/api/test/integration/api.test.ts` — "lists documents with status, version and progress"
- `packages/core/test/review.test.ts` — progress buckets, status derivation
