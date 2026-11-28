# R3 — `GET /documents`: the document list (paginated)

**Trigger:** opening the list page (`/`), then automatic polling **of the page on screen**: every
2 s while any row on it is `queued` or `extracting`, every 15 s otherwise, and on window focus. Also
invalidated after every upload, new version and retry. **Entry point:**
[apps/api/src/routes/documents.ts:84](../../../apps/api/src/routes/documents.ts#L84).

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser (useDocuments(cursor))
  participant N as nginx
  participant A as API
  participant P as Postgres

  loop every 2 s if a row on this page is queued/extracting, else 15 s (paused while tab hidden)
    B->>N: GET /api/documents?limit=25[&cursor=…]
    N->>A: GET /documents?limit=25[&cursor=…]
    A->>A: validate limit (1–200), decode cursor → (created_at, id) or 400 INVALID_CURSOR
    par one statement for the page
      A->>P: documents WHERE (created_at, id) < cursor<br/>ORDER BY created_at DESC, id DESC LIMIT 26<br/>+ LATERAL latest run of the current version<br/>+ LATERAL progress counts (FILTER aggregates)
    and total
      A->>P: SELECT count(*) FROM documents
    end
    P-->>A: ≤ 26 rows (+ total)
    A->>A: status = documentStatusFromRun(latest run); 26th row ⇒ nextCursor
    A-->>B: 200 {documents: [≤ 25], nextCursor, total}
    B->>B: render rows + pager ("1–25 of N", ← Newer / Older →)
  end
```

## Steps

| # | Component | What happens | Reads | Tx · lock | If this step fails → |
| --- | --- | --- | --- | --- | --- |
| 1–2 | Browser → nginx | `useDocuments(cursor)`. The query key includes the cursor; the previous page stays on screen while the next loads (`keepPreviousData`). `DocumentsPage` keeps a stack of cursors for **Newer / Older** | — | — | Network/5xx/429 → retried up to 3 times; the last good data stays on screen |
| 3 | API | `DocumentListQuery` validates `limit` (default 50, 1–200). The cursor is opaque base64url of `[createdAt ISO, id]` | — | — | 400 `INVALID_REQUEST` (limit) or `INVALID_CURSOR` |
| 4–5 | API → Postgres | `listDocuments`: **one statement** for the page (keyset seek on `documents_created_at_id_idx`; `LATERAL` latest run via `extraction_runs(version_id, created_at)`; `LATERAL` `count(*) FILTER (…)` over the current version's values via `extracted_values(version_id, field_key)`), plus `count(*)` for `total` | `documents`, `document_versions`, `extraction_runs`, `extracted_values` | no transaction, no locks; plain reads | Postgres down → 503 `DATABASE_UNAVAILABLE`; the UI keeps the cached page |
| 6 | API | Status derived from the latest run (no run → `queued`). If a 26th row came back, the 25th row's `(created_at, id)` becomes `nextCursor` | — | — | — |
| 7–8 | API → Browser | `toListItem` maps to the `DocumentListItem` contract | — | — | — |

## Response

`200 { documents: DocumentListItem[], nextCursor: string | null, total: number }`, newest first.
Each item: `id, type, title, createdAt, updatedAt, currentVersionNo, status, run { status, attempt,
maxAttempts, errorCode, errorMessage, model, startedAt, finishedAt }, progress { total, pending,
approved, corrected, carriedOver, gaps }`.

## Guarantees

- **Cost is O(page size), independent of how many documents exist.** Measured on the bench profile
  (1 API CPU): 5–11 ms p50 from 100 to 100,000 documents, first page and last page alike, and over
  100 rps sustained with 0 errors ([bench results](../../bench/RESULTS.md)). Before pagination:
  214 ms at 1 k, 2.3 s at 10 k, and HTTP 500 above 32,767 documents.
- **Stable paging.** Keyset on `(created_at, id)` visits each document exactly once, with ties
  broken by id. New uploads appear on the first page and never shift the pages already being read.
- **Progress matches the detail page.** The `FILTER` buckets mirror `computeProgress` in
  `@app/core`, which an integration test asserts after carry-over and a correction.
- **Status can't drift.** It is computed from the run row on every request, never stored.

## Notes and findings

- `total` is an exact `count(*)`, O(N). It stays within the ~11 ms end-to-end at 100 k documents;
  at millions it would move to `pg_class.reltuples` or a counter.
- `updated_at` on `documents` only changes when the document row itself changes (a new version),
  not on reviews or extraction, so "updated n min ago" means "last new version".
- **Next:** server-side filters ("needs review", type, status). They need the same
  keyset-plus-index treatment per filter.

## Code

- Route: [apps/api/src/routes/documents.ts:84](../../../apps/api/src/routes/documents.ts#L84) (cursor encode/decode above it)
- Query: [packages/db/src/queries.ts:99](../../../packages/db/src/queries.ts#L99) (`listDocuments`)
- Index: [packages/db/prisma/migrations/20261129090000_list_keyset_index](../../../packages/db/prisma/migrations/20261129090000_list_keyset_index/migration.sql)
- Contract: `DocumentList`, `DocumentListQuery` in [packages/contracts/src/index.ts](../../../packages/contracts/src/index.ts)
- UI: [apps/web/src/pages/DocumentsPage.tsx](../../../apps/web/src/pages/DocumentsPage.tsx), [apps/web/src/lib/queries.ts](../../../apps/web/src/lib/queries.ts) (`useDocuments`)

## Tests

- `packages/db/test/integration/ledger.test.ts`, "review list (keyset pagination, progress in SQL)":
  every document exactly once across pages, including same-timestamp ties; progress equals the
  detail view's.
- `apps/api/test/integration/api.test.ts`, "pages the list with an opaque cursor and validates
  paging input".
- `scripts/bench/b3-list.mjs` (`LIST_PATH='/documents?limit=25' DEEP=1`): latency and capacity vs
  dataset size.
