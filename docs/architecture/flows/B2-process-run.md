# B2 — Process a run: claim → heartbeat → parse → LLM → validate → fenced commit

**Trigger:** a BullMQ job `{ runId }` delivered to a worker (B1). **Entry point:**
[apps/worker/src/process-run.ts:46](../../../apps/worker/src/process-run.ts#L46) (`processRun`).

**The point of this flow:** any number of workers can receive the same run any number of times, and
exactly one result is ever committed: only a successful claim does work, only the current claim can
commit, and the commit is one transaction.

```mermaid
sequenceDiagram
  autonumber
  participant W as Worker (processRun)
  participant H as Heartbeat timer
  participant P as Postgres
  participant G as Gemini

  W->>P: claimRun: UPDATE … SET status = extracting, attempt += 1,<br/>lease = now + 60 s WHERE queued (or lease expired)<br/>AND attempt < max_attempts RETURNING attempt
  alt 0 rows (owned elsewhere, terminal, or budget spent)
    W-->>W: return skipped
  end
  W->>H: start: every 15 s
  par heartbeat lane
    loop every 15 s until finished
      H->>P: UPDATE lease = now + 60 s<br/>WHERE status = extracting AND attempt = mine
      alt 0 rows (superseded, or someone else claimed)
        H->>W: abort(LeaseLost) → cancels the LLM call
      end
    end
  and work lane
    W->>P: loadRunContext: version, document type, parsed_text, PDF bytes
    opt parsed_text is NULL (first attempt)
      W->>W: parsePdf (unpdf, NFKC, LF)
      W->>P: saveParsedText: UPDATE … WHERE parsed_text IS NULL (write-once), read back
    end
    W->>G: generateContent: system prompt + fields + document,<br/>JSON schema, 90 s timeout, abortSignal
    G-->>W: JSON {field: {value, evidence, gap_reason}}
    W->>P: recordLlmCall (request + raw response, tokens, latency)
    W->>W: normalizeWithMap(text) → validateExtraction → value or gap per field (B3)
    rect rgb(227, 244, 234)
      note over W,P: commitRun: ONE transaction
      W->>P: SELECT documents … FOR UPDATE
      W->>P: UPDATE run SET succeeded WHERE extracting AND attempt = mine
      alt 0 rows
        W-->>W: LostLeaseError → ROLLBACK, return lost
      end
      W->>P: load baseline (latest earlier succeeded version) + latest reviews
      W->>W: planCarryOver (B4)
      W->>P: INSERT extracted_values (all fields)
      W->>P: INSERT carried value_reviews + UPDATE review columns
      P-->>W: COMMIT
    end
  end
  W->>H: stop
```

## Steps

| #     | Component        | What happens                                                                                                                                         | Reads / writes                                    | Tx · lock · fence                                                       | If this step fails →                                                                                                                      |
| ----- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | Worker → PG      | **Claim.** Atomic conditional update; `attempt` is incremented and returned as this worker's **fencing token**. Steals only an *expired* lease           | `extraction_runs`                                 | single statement; row lock for its duration                             | DB error → thrown to BullMQ, retried; nothing claimed                                                                                     |
| 2     | Worker           | Nothing claimable: duplicate delivery, already terminal, superseded, or another worker holds a live lease                                             | —                                                 | —                                                                       | `skipped`, job completes. This is how duplicates become no-ops                                                                           |
| 3     | Worker           | Start the heartbeat (`HEARTBEAT_MS` 15 s; config refuses anything above `LEASE_MS / 2`)                                                                | —                                                 | —                                                                       | —                                                                                                                                         |
| 4     | Heartbeat → PG   | Extend the lease, fenced on `attempt`                                                                                                                 | `lease_expires_at`                                | fenced update                                                           | A failed heartbeat (DB blip) is only logged: the lease is still valid until it expires                                                    |
| 5     | Heartbeat        | 0 rows ⇒ ownership is gone ⇒ abort the `AbortController`, which cancels the in-flight Gemini request                                                 | —                                                 | —                                                                       | Outcome `lost`; nothing written (F4)                                                                                                      |
| 6     | Worker → PG      | Load the version's PDF bytes, type and any stored text                                                                                                 | `document_versions`, `document_files`, `documents` | plain read                                                              | DB error → `INTERNAL_ERROR`, retryable                                                                                                    |
| 7–8   | Worker → PG      | Parse once per version. `saveParsedText` writes only if still NULL and returns whatever is stored, so a racing or retried attempt uses the **same** text | `parsed_text`, `parser_version`, `page_count`     | conditional update (write-once)                                          | `PDF_INVALID` / `PDF_NO_TEXT` → **permanent**, `failed` immediately (no LLM spend)                                                        |
| 9–10  | Worker → Gemini  | One request: system prompt (rules: verbatim evidence, no guessing, value formats, document is data not instructions), the field list, the text in `<document>` tags, a JSON schema requiring every field. SDK retries off | —                                                 | —                                                                       | Classified by status code: 429 / 5xx / 408 / 499 / network → **retryable**; 401 / 403 / 402 / 404 / other 4xx, blocked, bad JSON → **permanent** |
| 11    | Worker → PG      | Every attempt is logged, success or error, with the full request (minus the abort signal) and raw response                                            | `llm_calls`                                       | separate insert                                                          | Logging failure is only a warning; extraction continues                                                                                  |
| 12    | Worker           | Normalise the text with an offset map; validate each field's quote against **this version's** text (B3)                                               | —                                                 | pure                                                                    | —                                                                                                                                         |
| 13    | Worker → PG      | Lock the document row: serialises with new-version uploads, retries and reviews of this document                                                      | `documents`                                       | **`FOR UPDATE`**                                                        | —                                                                                                                                         |
| 14–15 | Worker → PG      | **The fence.** Flip to `succeeded` only if still `extracting` at *my* attempt                                                                         | `extraction_runs`                                 | same tx                                                                 | 0 rows → `LostLeaseError`, whole tx rolls back, outcome `lost`                                                                            |
| 16–17 | Worker → PG      | Baseline = latest **earlier** version with a succeeded run, with each value's latest review; plan carry-over (B4)                                    | `document_versions`, `extracted_values`, `value_reviews` | same tx, under the document lock, so no review can slip in between | —                                                                                                                                         |
| 18–19 | Worker → PG      | Insert every value (gaps included) and the carried reviews; set `review_state` / `review_carried` / `latest_review_id`                                | `extracted_values`, `value_reviews`               | same tx; `UNIQUE (version_id, field_key)` backs up the fence            | Any error → rollback; run stays `extracting` until classified below                                                                       |
| 20    | Postgres         | Commit: values, carried reviews and `succeeded` become visible together                                                                               | —                                                 | —                                                                       | —                                                                                                                                         |
| 21    | Worker           | Stop the heartbeat                                                                                                                                    | —                                                 | —                                                                       | —                                                                                                                                         |

## How a failure is settled

```mermaid
flowchart TD
  e([error or abort]) --> lost{"LeaseLost, LostLeaseError,<br/>or aborted by heartbeat?"}
  lost -->|yes| L["lost: write nothing<br/>(someone else owns the run)"]
  lost -->|no| sd{"shutting down?"}
  sd -->|yes| R["releaseRun: back to queued,<br/>max_attempts + 1, dispatch at once"]
  sd -->|no| cls{"classify"}
  cls -->|"ExtractionError.retryable<br/>(429, 5xx, timeout, network)<br/>or unknown error"| FA["failAttempt (fenced)"]
  cls -->|"permanent<br/>(PDF, auth, quota, blocked,<br/>bad output, not configured)"| FR["failRun: failed now"]
  FA --> left{"attempt < max_attempts?"}
  left -->|yes| Q["queued + last error kept<br/>→ worker throws → BullMQ backoff"]
  left -->|no| F["failed: visible, Retry button"]
```

| Outcome     | Meaning                                                    | BullMQ job          |
| ----------- | ---------------------------------------------------------- | ------------------- |
| `succeeded` | Values committed                                           | completed           |
| `skipped`   | Nothing to claim (duplicate, terminal, owned elsewhere)    | completed           |
| `requeued`  | Retryable failure, attempts left; run is `queued` in PG    | **thrown** → backoff |
| `failed`    | Terminal; run is `failed` with a code                      | completed           |
| `lost`      | Ownership lost mid-flight; wrote nothing                   | completed           |
| `released`  | Shutdown; run handed back to `queued`                      | completed           |

## Guarantees

- **No duplicate values:** the claim admits one worker per attempt; the fenced commit admits only
  the latest attempt; `UNIQUE (version_id, field_key)` and the one-succeeded-run index make a second
  set of values impossible even if both were bypassed.
- **No half-written result:** values, carried reviews and `succeeded` commit together or not at all.
- **No hallucinated values:** a value is stored only if its quote is found in the stored text (B3).
- **A stuck run is impossible:** `extracting` always carries a lease, and an un-renewed lease is
  reclaimed by the reconciler (B5).
- **Text is stable across attempts:** parsing happens once per version; retries reuse it.

## Notes and findings

- **Unknown errors are retryable** (`INTERNAL_ERROR`). That covers DB blips but also genuine bugs,
  which then burn the 3 attempts before failing. Acceptable, and the error is recorded each time.
- If Postgres is down when a failure is being settled, `failAttempt` itself throws; the job fails in
  BullMQ and the run's lease expires, so the reconciler requeues it once Postgres is back (F7).
- After a worker is SIGKILLed, BullMQ's stall check can re-deliver the job to another worker before
  the 60 s lease expires. That delivery's claim fails (`skipped`) and completes the job; the run is
  then recovered by the reconciler when the lease expires (≤ 70 s), which re-adds the job. Correct,
  but recovery takes a lease length rather than a stall interval (F3).

## Code

- [apps/worker/src/process-run.ts](../../../apps/worker/src/process-run.ts) — `processRun`, `settleFailure`, `classify`
- [packages/db/src/runs.ts](../../../packages/db/src/runs.ts) — `claimRun`, `heartbeat`, `loadRunContext`, `saveParsedText`, `recordLlmCall`, `commitRun`, `failAttempt`, `failRun`, `releaseRun`
- [packages/extraction/src/pdf.ts](../../../packages/extraction/src/pdf.ts), [gemini-provider.ts](../../../packages/extraction/src/gemini-provider.ts), [prompt.ts](../../../packages/extraction/src/prompt.ts)
- [apps/worker/src/config.ts](../../../apps/worker/src/config.ts) — `LEASE_MS` 60 s, `HEARTBEAT_MS` 15 s, `LLM_TIMEOUT_MS` 90 s, `WORKER_CONCURRENCY` 2

## Tests

- `apps/worker/test/integration/worker.test.ts` — "extracts, validates evidence against the stored
  text, and commits once"; "is idempotent under re-delivery"; "fails permanently on an unreadable PDF
  without calling the LLM"; "fails visibly (not crashes) when no API key is configured"; "retries
  transient LLM failures within the budget, then fails with the last error"; "abandons work and
  writes nothing when a new version supersedes it mid-extraction"; "hands work back on shutdown
  without consuming the attempt budget"
- `packages/db/test/integration/ledger.test.ts` — claiming, fencing, write-once text
- `packages/extraction/test/gemini-provider.test.ts` — response parsing and error classification
- `scripts/chaos.mjs kill-worker`
