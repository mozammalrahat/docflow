# R7 — `POST /documents/:id/retry`: retry a failed extraction

**Trigger:** **Retry** on a failed row in the list, or "Retry extraction" on the document page.
**Entry point:** [apps/api/src/routes/documents.ts:104](../../../apps/api/src/routes/documents.ts#L104).

**The point of this flow:** failure is a state, and leaving it is an explicit, audited action. A
retry never reopens the failed run; it creates a new one, so the failed attempt, its error and its
LLM calls stay visible.

```mermaid
sequenceDiagram
  autonumber
  actor U as Reviewer
  participant B as Browser (useRetry)
  participant A as API
  participant P as Postgres
  participant R as Redis

  U->>B: click Retry
  B->>A: POST /api/documents/:id/retry
  rect rgb(227, 244, 234)
    note over A,P: retryCurrentVersion: ONE transaction
    A->>P: SELECT … FROM documents WHERE id = :id FOR UPDATE
    A->>P: current version + its latest run status
    alt latest run is queued / extracting / succeeded
      A-->>B: 409 NOT_RETRYABLE
    else latest run is failed or superseded
      A->>P: INSERT extraction_runs (version_id, status = queued, attempt = 0)
      P-->>A: COMMIT
      A-->>B: 202 {id, status: queued}
      A--)R: dispatch {runId} (fire-and-forget)
    end
  end
  B->>B: toast, invalidate list + document → polling at 2 s
```

## Steps

| #     | Component      | What happens                                                                                     | Reads / writes                      | Tx · lock                              | If this step fails →                                                    |
| ----- | -------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------- | -------------------------------------- | ----------------------------------------------------------------------- |
| 1–2   | Browser → API  | `useRetry().mutate(id)`; no body                                                                 | —                                   | —                                      | Network error → toast "Retry failed"                                   |
| 3     | API → Postgres | Lock the document so a concurrent upload or retry can't interleave                               | `documents`                         | **`FOR UPDATE`**                       | 404 `DOCUMENT_NOT_FOUND`                                                |
| 4     | API → Postgres | Read the current version's latest run                                                            | `document_versions`, `extraction_runs` | same tx                              | No version → 404 `VERSION_NOT_FOUND`                                    |
| 5     | API            | Only `failed` (or, defensively, `superseded`) may be retried                                     | —                                   | —                                      | 409 `NOT_RETRYABLE` with the current status in the message              |
| 6–7   | API → Postgres | New `queued` run with a fresh attempt budget (3)                                                 | `extraction_runs` insert            | same tx; the partial unique index allows it because failed runs are excluded | A second concurrent retry waits on the lock, then sees a `queued` run → 409 |
| 8–9   | API            | 202, then dispatch exactly as in R1                                                              | Redis, `last_dispatched_at`         | after commit                           | Dispatch lost → reconciler (B5)                                         |
| 10    | Browser        | Invalidation makes the row `queued` → polling every 2 s                                          | —                                   | —                                      | —                                                                       |

## Responses

| Status | Body / code                          | When                                                   |
| ------ | ------------------------------------ | ------------------------------------------------------ |
| 202    | `{ id, status: "queued" }`           | New run created                                        |
| 404    | `DOCUMENT_NOT_FOUND`, `VERSION_NOT_FOUND` | Unknown document, or no version                   |
| 409    | `NOT_RETRYABLE`                      | Latest run is `queued`, `extracting` or `succeeded`    |

## Guarantees

- **Retry can't create duplicate work:** the lock serialises retries, and the partial unique index
  allows only one queued/extracting/succeeded run per version.
- **History is kept:** the failed run keeps its error and attempts; `llm_calls` of every attempt
  remain queryable.
- **Retry after fixing configuration works:** e.g. `LLM_NOT_CONFIGURED` → add `GEMINI_API_KEY`,
  restart workers, click Retry.

## Code

- Route: [apps/api/src/routes/documents.ts:104](../../../apps/api/src/routes/documents.ts#L104)
- Transaction: [packages/db/src/documents.ts:99](../../../packages/db/src/documents.ts#L99) (`retryCurrentVersion`)
- UI: [apps/web/src/pages/DocumentsPage.tsx](../../../apps/web/src/pages/DocumentsPage.tsx), [apps/web/src/pages/DocumentPage.tsx](../../../apps/web/src/pages/DocumentPage.tsx), `useRetry` in [apps/web/src/lib/queries.ts](../../../apps/web/src/lib/queries.ts)

## Tests

- `apps/api/test/integration/api.test.ts` — "is refused while queued and accepted after a failure"
- `packages/db/test/integration/ledger.test.ts` — "retry is allowed only from failed, and creates a fresh run"
