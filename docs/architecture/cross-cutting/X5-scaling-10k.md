# X5 — At 10,000 documents (and beyond)

What changes when the system holds 10,000 documents with many reviewers, and what stays. The core
design (Postgres ledger, `{runId}` jobs, leases and fences, carry-over rule) does not change: it is
already per-document and per-run, with no global locks on request paths. What changes is storage,
read paths, LLM throughput and operations.

## Target architecture

```mermaid
flowchart LR
  browser([Reviewers]):::actor --> cdn["CDN + static SPA"]:::ours
  browser --> lb["Load balancer<br/>(TLS, auth)"]:::ours
  lb --> api["api × N<br/>(stateless)"]:::ours
  api ==> pgp[("Postgres primary<br/>+ PITR backups")]:::store
  api -.-> rr[("read replica<br/>(lists, history)")]:::store
  api -.->|"{runId}"| redis[("Redis<br/>(managed)")]:::store
  api -->|"signed upload URL"| obj[("Object storage<br/>PDF bytes")]:::store
  redis --> wk["workers × M<br/>(autoscaled on queue depth)"]:::ours
  wk ==> pgp
  wk --> obj
  wk -->|"rate-limited per key,<br/>Batch API for backfills"| llm[Gemini]:::external
  api -.->|"SSE: status changes"| browser
  otel["OpenTelemetry<br/>traces, metrics, alerts"]:::ours -.- api
  otel -.- wk

  classDef actor fill:#fdf3e1,stroke:#b07a1a,color:#3d2a06
  classDef ours fill:#e5ecfb,stroke:#2f5bd3,color:#13265c
  classDef store fill:#e3f4ea,stroke:#2e9d63,color:#123d26
  classDef external fill:#eef0f3,stroke:#6b7482,color:#1c2430,stroke-dasharray: 4 3
```

## Today → at scale

| Concern               | Today                                                       | At 10,000 documents                                                                                                 | Why it changes                                                                 |
| --------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| PDF bytes             | `bytea` in `document_files`                                 | Object storage, content-addressed by sha256; Postgres keeps the key and metadata; uploads via signed URL            | Backups, replication and vacuum get slow with large blobs in the database      |
| Document list         | All documents, all current-version values, every poll       | Cursor pagination, server-side filters ("needs my review", type, status), sort by activity                          | R3 is O(documents × fields) per poll                                           |
| Progress counts       | `computeProgress` over the values on each read              | A `document_progress` row updated in the review / commit transaction (same lock already held)                       | List queries become O(page size)                                                |
| Detail page           | Two reads; full review history on every poll                | One `REPEATABLE READ` snapshot; history loaded on demand                                                             | Consistency (R4 finding) and payload size                                       |
| UI freshness          | Poll 2 s / 15 s                                              | SSE per document list / document, fed by `LISTEN/NOTIFY` on run and review changes; polling as fallback              | Many reviewers × idle polling becomes most of the API's traffic                |
| LLM throughput        | 2 workers × 2 concurrency, no rate limit                    | BullMQ rate limiter per API key; autoscale workers on queue depth; Gemini Batch API for bulk backfills; context caching for the fixed prompt | Provider rate limits become the bottleneck; batch is cheaper for non-interactive work |
| Large documents       | One request with the whole text                              | Page-chunked extraction; evidence carries a page number; validation stays linear via the offset map                 | Context limits and cost                                                         |
| Reconciler            | Single leader per round, batch 200                           | Same shape; add a dispatch epoch to skip per-run Redis lookups; alert on oldest queued / expired lease age           | Already scans only active runs via partial indexes                              |
| Tenancy and fairness  | Single tenant                                                | `tenant_id` + row-level security; per-tenant queues or group rate limits                                             | One client's backfill must not starve another's uploads                        |
| Auth and audit        | None; reviewer = `reviewer`                                  | SSO; the reviewer on every review row (the column exists); per-tenant roles                                          | Accountability is the point of a review trail                                   |
| Database operations   | One container, one volume                                    | Managed Postgres with PITR, a read replica for lists and history, connection pooling (PgBouncer)                    | Durability and connection counts from many api/worker replicas                 |
| Scanned PDFs          | Fail with `PDF_NO_TEXT`                                      | OCR step (e.g. Document AI) producing the same `parsed_text` contract; evidence matching then needs an OCR-confidence design | Real-world documents                                                    |
| Observability         | Structured logs                                              | OpenTelemetry traces api → queue → worker → LLM; metrics: queue depth, run age, failure codes, LLM cost per document, carry-over rate | Operating it at volume                                         |

## Rough numbers

| Quantity                                         | Estimate                                                                 |
| ------------------------------------------------ | ------------------------------------------------------------------------ |
| Extraction size (one page)                       | ~700 input tokens per call (measured), a few hundred output tokens; multiply by 10,000 and the current price of the configured model (the `llm_calls` table records exact token counts per call) |
| Extraction time per document                     | ~2–3 s; 4 parallel slots ≈ 1.5–2 documents/s ≈ 10,000 in ~1.5–2 h         |
| Rows                                             | ~10,000 documents × ~5 fields × versions ≈ 50–100k values: trivial for Postgres |
| What hits limits first                           | the LLM rate limit, then list-page queries without pagination, then idle polling |

## What deliberately stays the same

- Postgres as the single source of truth and `{ runId }`-only jobs (ADR-002).
- Leases, fencing and the one-transaction commit (ADR-003).
- The per-document row lock: contention is per document, so it scales with the number of documents.
- The carry-over rule and verbatim evidence (ADR-006, ADR-007).

## Known gaps to close before production (from this documentation)

| Gap                                                    | Where                                        |
| ------------------------------------------------------ | -------------------------------------------- |
| Worker health check                                    | [README finding 1](../README.md#findings-while-documenting) |
| `gap_detail` not shown in the UI                       | finding 2                                    |
| Detail response is not one snapshot                    | [R4](../flows/R4-get-document.md)            |
| Postgres outage untested                               | [F7](../failures/F7-postgres-down.md)        |
| Ambiguous quotes not flagged                           | [B3](../flows/B3-evidence-validation.md)     |
| Postgres and Redis ports published, default credentials | finding 9                                   |
