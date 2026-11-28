# F4 — A new version arrives while the previous one is extracting

**The brief:** "A new version can arrive while the previous one is still extracting. Decide what
happens — reject, queue, supersede — and document it. We will try it."
**Decision: supersede.** **Chaos scenario:** `node scripts/chaos.mjs supersede`.

## Timeline

```mermaid
sequenceDiagram
  autonumber
  participant U as Uploader
  participant A as API
  participant P as Postgres
  participant W1 as Worker (v1's run)
  participant G as Gemini
  participant W2 as Worker (v2's run)

  U->>A: POST /documents (v1)
  A->>P: v1 + run1 queued
  W1->>P: claim run1 (attempt 1, lease 60 s)
  W1->>G: extract v1 (in flight)
  U->>A: POST /documents/:id/versions (v2)
  rect rgb(251, 228, 225)
    note over A,P: addVersion: FOR UPDATE on the document
    A->>P: run1 → superseded (SUPERSEDED: "Superseded by version 2")
    A->>P: v2 + run2 queued, current = v2
  end
  A-->>U: 202 {versionNo: 2, supersededRuns: 1}
  W2->>P: claim run2
  W2->>G: extract v2
  alt W1's heartbeat fires first
    W1->>P: heartbeat WHERE extracting AND attempt = 1 → 0 rows
    W1->>G: abort (AbortController)
    W1-->>W1: outcome lost, nothing written
  else W1's LLM call returns first
    W1->>P: commitRun: FOR UPDATE, fence → 0 rows
    W1-->>W1: LostLeaseError, ROLLBACK, outcome lost
  end
  W2->>P: commitRun: baseline = latest earlier SUCCEEDED version<br/>(v1 never succeeded → no baseline → all initial)
  note over P: v1: superseded, no values · v2: extracted, current
```

| #     | What happens                                                                                                            | Guarantee                                                                         |
| ----- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| 5–8   | The upload supersedes every queued/extracting run of the document **in the same transaction** that makes v2 current     | There is never a moment where v2 is current and v1's run is still considered live |
| 11–13 | Heartbeat path: the old worker finds out within ≤ 15 s and cancels the in-flight LLM call                              | No more tokens spent on a version nobody will review                              |
| 14–15 | Commit path: if the LLM answered before the heartbeat noticed, the fenced commit still refuses                         | **Nothing from v1's run is ever written**                                         |
| 16    | v2's carry-over skips v1 (it never succeeded) and uses the last version that did, if any                                | Reviews from an earlier successful version still carry                            |

## Variants

| Situation                                          | Outcome                                                                                            |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| v1 still `queued` (no worker yet)                  | run1 → `superseded`; when its job is delivered the claim matches nothing (`skipped`)               |
| v1 already `succeeded` (fast LLM)                  | Nothing to supersede (`supersededRuns: 0`); v2 extracts with v1 as baseline and carries reviews    |
| v3 uploaded while v2 is extracting, v1 succeeded   | run2 superseded; v3's baseline is **v1** (latest earlier *succeeded*), so v1's reviews carry to v3 |
| Same bytes as the current version re-uploaded      | Deduplicated: `200`, nothing superseded, no new version                                            |

## Why supersede (and not reject or queue)

| Option        | Problem                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------- |
| Reject (409)  | Pushes a timing problem onto the uploader; a revised document is the newest truth and should be accepted      |
| Queue behind  | Spends LLM tokens and reviewer attention on a version that is already obsolete                                |
| **Supersede** | Reviewers always work on the latest document; no wasted spend; v1 stays in history as "superseded"            |

Cost of the choice: until v2 is extracted there is nothing to review (v1 is read-only). With
extraction taking seconds, that is the right trade.

## Evidence

- `chaos.mjs supersede` against the live stack: v2 accepted with `supersededRuns: 1`, final state
  `v1:superseded v2:succeeded` (or `v1:succeeded` if Gemini finished first; both are asserted as valid).
- `packages/db/test/integration/ledger.test.ts` — "cancels the in-flight run; the old worker writes
  nothing; the new version extracts"
- `apps/worker/test/integration/worker.test.ts` — "abandons work and writes nothing when a new
  version supersedes it mid-extraction"
- `apps/api/test/integration/api.test.ts` — "supersedes an in-flight extraction and deduplicates
  identical re-uploads"

Details of each step: [R2](../flows/R2-upload-version.md), [B2](../flows/B2-process-run.md),
[B4](../flows/B4-carry-over.md).
