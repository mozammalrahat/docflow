# R1 — `POST /documents`: upload a new document

**Trigger:** the uploader submits the "Upload a document" form (type, optional title, PDF), or any
client posts multipart to the API. **Entry point:**
[apps/api/src/routes/documents.ts:28](../../../apps/api/src/routes/documents.ts#L28).

**The point of this flow:** the response returns as soon as Postgres has committed. It never waits
for parsing, the LLM, or even Redis.

```mermaid
sequenceDiagram
  autonumber
  actor U as Uploader
  participant B as Browser (React)
  participant N as nginx (web)
  participant A as API (Fastify)
  participant P as Postgres
  participant R as Redis (BullMQ)

  U->>B: choose type + PDF, click Upload
  B->>N: POST /api/documents (multipart)
  N->>A: POST /documents (prefix stripped)
  A->>A: readPdfUpload: stream parts, 10 MB cap,<br/>"%PDF-" in first 1 KB, zod on type
  rect rgb(227, 244, 234)
    note over A,P: createDocument: ONE transaction
    A->>P: INSERT documents (uuid, type, title)
    A->>P: INSERT document_versions (v1, sha256, file_name)
    A->>P: INSERT document_files (bytes, mime_type, size)
    A->>P: INSERT extraction_runs (status = queued, attempt = 0)
    A->>P: UPDATE documents SET current_version_id
    P-->>A: COMMIT
  end
  A-->>N: 202 {id, versionNo: 1, status: queued} + Location
  N-->>B: 202
  B->>B: toast, invalidate list query →<br/>row shows "Queued", list polls every 2 s
  par fire-and-forget after commit (2 s timeout)
    A->>R: getJob(runId) then add({runId}, jobId = runId)
    A->>P: UPDATE extraction_runs SET last_dispatched_at = now()
  end
  note over R: a worker picks the job up → B2 process-run
```

## Steps

| #     | Component     | What happens                                                                                                                                                       | Reads / writes                                   | Tx · lock                                   | If this step fails →                                                                                                                                       |
| ----- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1–2   | Browser       | `useUpload` → `api.upload` builds `FormData` (`type`, `title?`, `file`) and posts to `/api/documents`                                                                | —                                                | —                                           | Network error → toast "Upload failed: Cannot reach the server"; nothing written                                                                            |
| 3     | nginx         | `location /api/` strips the prefix, proxies to `api:3000` (re-resolved via Docker DNS), caps bodies at 12 MB, 30 s read timeout                                    | —                                                | —                                           | API down → 502; body > 12 MB → 413 from nginx; nothing written                                                                                              |
| 4     | API           | `readPdfUpload`: rejects non-multipart (415); reads one `file` part with a 10 MB limit; requires `%PDF-` in the first 1 KB; `type` must be a known `DocType`; title defaults to the file name, max 300 chars | request body only                                | —                                           | 415 `UNSUPPORTED_MEDIA_TYPE`, 400 `FILE_REQUIRED`, 415 `NOT_A_PDF`, 400 `INVALID_TYPE`, 413 `FST_REQ_FILE_TOO_LARGE`; nothing written                          |
| 5–10  | API → Postgres | `createDocument`: document, version 1, file bytes and a `queued` run, then the `current_version_id` pointer                                                       | 4 inserts + 1 update                             | **one transaction** (15 s timeout); no row locks needed: the document is new | Any error rolls back all five statements → 500 `INTERNAL_ERROR` (503 `DATABASE_UNAVAILABLE` if Postgres is unreachable). A half-created document cannot exist.                                     |
| 11–12 | API → Browser | Responds **before** any Redis or LLM work. `Location: /documents/:id`                                                                                              | —                                                | —                                           | Client disconnects after commit: harmless, the document exists and will be extracted                                                                       |
| 13    | Browser       | Success toast; TanStack Query invalidates `['documents']`; the new row is `queued`, so the list polls every 2 s until it is terminal                               | —                                                | —                                           | —                                                                                                                                                          |
| 14–15 | API → Redis   | `createDispatcher`: `dispatchRun` (idempotent: an existing waiting/active job is left alone; a finished leftover with the same id is removed and re-added) then `markDispatched` | Redis job `extraction:{runId}`; `last_dispatched_at` | separate statement, after the commit      | Redis down or slow → times out after 2 s (producer has `enableOfflineQueue: false`, `maxRetriesPerRequest: 1`), logged as a warning. `last_dispatched_at` stays NULL, so the reconciler dispatches the run on its next round (≤ 10 s). See B5, F1. |

## Responses

| Status | Body                                                        | When                                                             |
| ------ | ----------------------------------------------------------- | ---------------------------------------------------------------- |
| 202    | `{ id, versionNo: 1, status: "queued", deduplicated: false, supersededRuns: 0 }` + `Location` | Committed                                                        |
| 400    | `FILE_REQUIRED`, `INVALID_TYPE`                             | No/empty file; unknown type                                      |
| 413    | `FST_REQ_FILE_TOO_LARGE` (API) or nginx HTML (> 12 MB)       | File over 10 MB                                                  |
| 415    | `UNSUPPORTED_MEDIA_TYPE`, `NOT_A_PDF`                       | Not multipart; bytes aren't a PDF (declared type is ignored)     |
| 500    | `INTERNAL_ERROR`                                            | Postgres unavailable or unexpected error; nothing was written    |

## Guarantees

- **Instant:** latency is one Postgres transaction. Measured ~70 ms, including with Redis stopped
  (`chaos.mjs instant-upload`, `redis-down`).
- **Atomic:** a document exists completely (with version 1, its bytes and a queued run) or not at all.
- **Never lost:** a run committed as `queued` is always dispatched eventually, by the API or by the
  reconciler. The partial unique index means there is exactly one such run for the version.

## Notes and findings

- **The declared content type is ignored.** The bytes decide whether the file is a PDF, and
  `document_files.mime_type` is always `application/pdf`. Before the fix the declared type was stored
  and served back, a stored-XSS hole (see R5).
- The oversized-file error code comes from Fastify (`FST_REQ_FILE_TOO_LARGE`) rather than one of
  ours; clients matching on codes would need to know it.

## Code

- Route: [apps/api/src/routes/documents.ts:28](../../../apps/api/src/routes/documents.ts#L28)
- Upload parsing: [apps/api/src/upload.ts](../../../apps/api/src/upload.ts)
- Transaction: [packages/db/src/documents.ts:30](../../../packages/db/src/documents.ts#L30) (`createDocument`, `insertVersion`)
- Dispatch: [apps/api/src/dispatcher.ts](../../../apps/api/src/dispatcher.ts), [packages/queue/src/index.ts](../../../packages/queue/src/index.ts) (`dispatchRun`)
- UI: [apps/web/src/components/UploadForm.tsx](../../../apps/web/src/components/UploadForm.tsx), [apps/web/src/lib/queries.ts](../../../apps/web/src/lib/queries.ts) (`useUpload`)

## Tests

- `packages/db/test/integration/ledger.test.ts` — "creates document, version 1 and a queued run atomically"
- `apps/api/test/integration/api.test.ts` — "accepts a PDF immediately (202) with a queued status
  and dispatches its run"; "rejects …" for `INVALID_TYPE`, `NOT_A_PDF`, `FILE_REQUIRED`,
  `UNSUPPORTED_MEDIA_TYPE` (each also asserts nothing was dispatched). The 413 path is not
  automated; it was checked by hand with an 11 MB file.
- `apps/api/test/dispatcher.test.ts` — dispatch never blocks or throws into the request
- `scripts/chaos.mjs` — `instant-upload`, `redis-down`
