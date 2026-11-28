# F5 — LLM and parsing errors: a failure is a state, not an exception

**The brief:** "An LLM or parsing error leaves the document visibly `failed` and retryable."
**Chaos scenario:** none (would need a misbehaving provider); covered by integration tests with a
fake provider, and by running the stack without `GEMINI_API_KEY`.

## Classification

Errors are classified by **status code and type, never by message text**, in
[packages/extraction/src/gemini-provider.ts](../../../packages/extraction/src/gemini-provider.ts)
(`classifyGeminiError`, `parseResponse`) and
[apps/worker/src/process-run.ts](../../../apps/worker/src/process-run.ts) (`classify`).

| Source                         | Condition                                            | Code                   | Kind          |
| ------------------------------ | ---------------------------------------------------- | ---------------------- | ------------- |
| Gemini HTTP                    | 429                                                  | `LLM_RATE_LIMITED`     | retryable     |
| Gemini HTTP                    | 408, 499, 5xx                                        | `LLM_UNAVAILABLE`      | retryable     |
| Network / timeout (90 s)       | fetch error, no status                               | `LLM_NETWORK`          | retryable     |
| Anything unexpected            | DB blip, bug                                         | `INTERNAL_ERROR`       | retryable     |
| Gemini HTTP                    | 401, 403                                             | `LLM_AUTH`             | permanent     |
| Gemini HTTP                    | 402                                                  | `LLM_QUOTA`            | permanent     |
| Gemini HTTP                    | 404 (model name)                                     | `LLM_CONFIG`           | permanent     |
| Gemini HTTP                    | other 4xx                                            | `LLM_REQUEST_REJECTED` | permanent     |
| Gemini response                | no candidate, or `finishReason` ≠ `STOP`             | `LLM_BLOCKED`          | permanent     |
| Gemini response                | not JSON / not an object / field of the wrong shape  | `LLM_BAD_OUTPUT`       | permanent     |
| Configuration                  | no `GEMINI_API_KEY`                                  | `LLM_NOT_CONFIGURED`   | permanent     |
| PDF                            | unreadable                                           | `PDF_INVALID`          | permanent     |
| PDF                            | no extractable text (scanned)                        | `PDF_NO_TEXT`          | permanent     |
| Worker died, budget spent      | reconciler on an expired lease at `max_attempts`     | `WORKER_LOST`          | terminal      |

Retrying a permanent error would burn attempts and tokens for the same answer; not retrying a
transient one would turn a 2-second blip into a manual action.

## Timeline: a transient error that clears

```mermaid
sequenceDiagram
  autonumber
  participant Q as BullMQ
  participant W as Worker
  participant P as Postgres
  participant G as Gemini

  Q->>W: job {runId}
  W->>P: claim (attempt 1)
  W->>G: generateContent
  G-->>W: 503
  W->>P: llm_calls row (error) + failAttempt → queued,<br/>error_code LLM_UNAVAILABLE kept
  W-->>Q: throw → retry in 5 s
  Q->>W: job {runId}
  W->>P: claim (attempt 2)
  W->>G: generateContent
  G-->>W: 200 JSON
  W->>P: commitRun → succeeded (error cleared)
```

While retrying, the run is `queued` with its last error recorded, so the list shows the document as
queued and, after the next claim, "attempt 2 of 3".

## Timeline: a permanent error, then a manual retry

```mermaid
sequenceDiagram
  autonumber
  participant U as Reviewer
  participant W as Worker
  participant P as Postgres
  participant A as API

  W->>P: claim (attempt 1)
  W-->>W: LLM_NOT_CONFIGURED (no API key)
  W->>P: failRun → failed, error shown
  note over U: list row: Failed · LLM_NOT_CONFIGURED · Retry
  U->>U: add GEMINI_API_KEY to .env, docker compose up -d worker
  U->>A: Retry (R7)
  A->>P: new run queued (fresh budget), failed run kept in history
  note over W,P: dispatched, claimed, extracted (B2)
```

## Retry budget arithmetic

| Event                         | `attempt` | `max_attempts` | Status after                 |
| ----------------------------- | --------- | -------------- | ---------------------------- |
| Upload                        | 0         | 3              | queued                       |
| Claim, 503                    | 1         | 3              | queued (retry in ~5 s)       |
| Claim, 503                    | 2         | 3              | queued (retry in ~10 s)      |
| Claim, 503                    | 3         | 3              | **failed** `LLM_UNAVAILABLE` |
| Retry clicked                 | new run: 0 | 3             | queued                       |

A graceful shutdown in the middle adds one to `max_attempts`, so restarts don't eat the budget (B6).

## Guarantees

- **Every error ends in a visible state:** `queued` with the last error (retrying), or `failed` with
  a code and message and a Retry button. Nothing throws away silently, nothing loops forever.
- **Every attempt is auditable:** each LLM call, failed or not, has a row in `llm_calls` with the
  request and the raw response or error.
- **Permanent errors cost nothing extra:** `PDF_*` errors fail before the LLM is called.

## Tests

- `apps/worker/test/integration/worker.test.ts` — "fails permanently on an unreadable PDF without
  calling the LLM"; "fails visibly (not crashes) when no API key is configured"; "retries transient
  LLM failures within the budget, then fails with the last error"
- `packages/extraction/test/gemini-provider.test.ts` — status-code classification and response parsing
- `packages/db/test/integration/ledger.test.ts` — "requeues transient failures until the attempt
  budget is spent, then fails visibly"; "retry is allowed only from failed, and creates a fresh run"
- `apps/api/test/integration/api.test.ts` — "is refused while queued and accepted after a failure"
