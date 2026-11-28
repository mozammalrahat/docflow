# R2 — `POST /documents/:id/versions`: upload a new version

**Trigger:** "New version" on a list row or "Upload new version" on the document page (the file
picker opens directly), or any client posting multipart. **Entry point:**
[apps/api/src/routes/documents.ts:52](../../../apps/api/src/routes/documents.ts#L52).

**The point of this flow:** a revised PDF becomes the current version immediately; any extraction
still running for an older version is **superseded** (cancelled); re-sending identical bytes is a
no-op. All of this is decided under one lock on the document row.

```mermaid
sequenceDiagram
  autonumber
  actor U as Uploader
  participant B as Browser
  participant A as API
  participant P as Postgres
  participant R as Redis
  participant W as Worker holding v1's run

  U->>B: pick revised PDF
  B->>A: POST /api/documents/:id/versions (multipart, via nginx)
  A->>A: readPdfUpload (10 MB, %PDF- check)
  rect rgb(227, 244, 234)
    note over A,P: addVersion: ONE transaction
    A->>P: SELECT … FROM documents WHERE id = :id FOR UPDATE
    A->>P: SELECT current version (sha256, latest run)
    alt same sha256 as the current version
      A->>P: COMMIT (nothing written)
      A->>P: getDocument (current status)
      A-->>B: 200 {versionNo: current, deduplicated: true}
    else new bytes
      A->>P: SELECT max(version_no) → n + 1
      A->>P: UPDATE extraction_runs SET status = superseded<br/>WHERE document's runs are queued / extracting
      A->>P: INSERT version n+1, file, run (queued)
      A->>P: UPDATE documents SET current_version_id = v(n+1)
      P-->>A: COMMIT
      A-->>B: 202 {versionNo: n+1, supersededRuns: k}
      A--)R: dispatch {runId of v(n+1)} (fire-and-forget)
    end
  end
  B->>B: toast, invalidate list + document queries
  opt v1 was still extracting (k > 0)
    W->>P: heartbeat (fenced on attempt) → 0 rows
    W->>W: abort LLM call, write nothing
  end
```

## Steps

| #     | Component      | What happens                                                                                                              | Reads / writes                                                   | Tx · lock                                                  | If this step fails →                                                                                       |
| ----- | -------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 1–3   | Browser → API  | `NewVersionButton` → `useUploadVersion`; same multipart parsing and PDF sniffing as R1                                    | —                                                                | —                                                          | Same 400/413/415 errors as R1; nothing written                                                            |
| 4     | API → Postgres | `lockDocument(…, 'update')`: row lock on the document                                                                     | `documents`                                                      | **`FOR UPDATE`** on the document row, held to commit       | Unknown id → 404 `DOCUMENT_NOT_FOUND`                                                                      |
| 5     | Postgres       | Load the current version's `file_sha256` and latest run                                                                   | `document_versions`, `extraction_runs`                           | same tx                                                    | —                                                                                                          |
| 6–8   | API            | **Dedupe branch.** Identical bytes to the *current* version: nothing is written; the response reports the current status   | `getDocument` (read)                                             | tx commits empty; status read after it                      | —                                                                                                          |
| 9     | API → Postgres | Next version number = max + 1. Safe because every writer of versions holds the same row lock                               | `document_versions`                                              | same tx                                                    | The unique `(document_id, version_no)` would reject a duplicate if a path ever skipped the lock           |
| 10    | API → Postgres | **Supersede:** every `queued`/`extracting` run of this document's versions → `superseded`, `error_code = SUPERSEDED`, lease cleared | `extraction_runs`                                                | same tx                                                    | Rolled back with everything else                                                                           |
| 11–13 | API → Postgres | Insert version n+1, its file and a `queued` run; move `current_version_id`                                                 | 3 inserts + 1 update                                             | same tx                                                    | Rolled back → 500 (503 if Postgres is unreachable), the previous version stays current and its run is *not* superseded                     |
| 14–15 | API            | 202 with the new version number and how many runs were superseded; then fire-and-forget dispatch (as R1)                   | Redis, `last_dispatched_at`                                      | after commit                                               | Dispatch failure → reconciler (B5)                                                                         |
| 16    | Browser        | Toast: "Version n uploaded" (+ "The older in-progress extraction was stopped" if k > 0) or "identical to version n"         | —                                                                | —                                                          | —                                                                                                          |
| 17–18 | Old worker     | Its next heartbeat matches 0 rows (status is no longer `extracting`) → aborts the LLM call via its `AbortController`; even if the call had finished, `commitRun`'s fence would fail and roll back | —                                                                | fenced `UPDATE … WHERE status = 'extracting' AND attempt = $n` | Nothing from the old run is written. See F4.                                                              |

## Branches and responses

| Branch                                   | Status | Body                                                            |
| ---------------------------------------- | ------ | --------------------------------------------------------------- |
| New bytes, nothing in flight             | 202    | `{ id, versionNo: n+1, status: "queued", deduplicated: false, supersededRuns: 0 }` |
| New bytes, older run queued / extracting | 202    | same, `supersededRuns: k`                                       |
| Same bytes as the current version        | 200    | `{ id, versionNo: n, status: <current>, deduplicated: true, supersededRuns: 0 }` |
| Unknown document                         | 404    | `DOCUMENT_NOT_FOUND`                                            |
| Bad upload                               | 400 / 413 / 415 | as R1                                                  |

## Concurrency: why one row lock is enough

```mermaid
sequenceDiagram
  participant A1 as Upload A (v2)
  participant A2 as Upload B (v2?)
  participant P as documents row
  A1->>P: FOR UPDATE (granted)
  A2->>P: FOR UPDATE (waits)
  A1->>P: insert v2, COMMIT (lock released)
  P-->>A2: granted
  A2->>P: max(version_no) = 2 → insert v3, supersede v2's queued run
```

The same lock is taken by `commitRun` (`FOR UPDATE`), `retryCurrentVersion` (`FOR UPDATE`) and
`submitReview` (`FOR SHARE`). So for one document, uploading a version, committing an extraction,
retrying and reviewing are serialised: a review either lands before the new version becomes current
(and is carried over) or is refused with `VERSION_NOT_CURRENT`; an extraction commit never
interleaves with a version switch.

## Guarantees

- **Supersede policy:** reviewers always work on the latest document; no tokens are spent finishing
  an extraction nobody will review; the superseded version stays in history.
- **Carry-over still works:** v(n+1) is compared with the latest *succeeded* earlier version, so a
  superseded v(n) is skipped (B4).
- **Exactly one version per upload**, even with concurrent uploads.
- **Impatient double upload** of the same file creates one version, not two.

## Notes and findings

- Dedupe compares only against the **current** version. Re-uploading the bytes of an *older*
  version creates a new version (intentional: it is a real revert, and carry-over handles it).
- The file is fully read (up to 10 MB) before the document's existence is checked, so a 404 costs
  an upload. Acceptable; a cheap existence check before reading the body would avoid it.

## Code

- Route: [apps/api/src/routes/documents.ts:52](../../../apps/api/src/routes/documents.ts#L52)
- Transaction: [packages/db/src/documents.ts:50](../../../packages/db/src/documents.ts#L50) (`addVersion`), `lockDocument`, `insertVersion`
- Old worker side: [apps/worker/src/process-run.ts](../../../apps/worker/src/process-run.ts) (heartbeat → abort), [packages/db/src/runs.ts](../../../packages/db/src/runs.ts) (`heartbeat`, `commitRun` fence)
- UI: [apps/web/src/components/UploadForm.tsx](../../../apps/web/src/components/UploadForm.tsx) (`NewVersionButton`)

## Tests

- `packages/db/test/integration/ledger.test.ts` — "re-uploading identical bytes returns the existing
  version instead of minting a new one"; "concurrent uploads of the same new version produce exactly
  one version 2"; "cancels the in-flight run; the old worker writes nothing; the new version extracts"
- `apps/worker/test/integration/worker.test.ts` — "abandons work and writes nothing when a new
  version supersedes it mid-extraction"
- `apps/api/test/integration/api.test.ts` — "supersedes an in-flight extraction and deduplicates
  identical re-uploads"; "carries over unchanged reviews and leaves exactly the changed values pending"
- `scripts/chaos.mjs` — `supersede`, `reextract`
