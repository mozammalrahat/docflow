# 01 — System context

The system seen from outside: who uses it, what it depends on, and what data crosses each boundary.

```mermaid
flowchart LR
  reviewer([Reviewer<br/>approves / corrects values]):::actor
  uploader([Uploader<br/>sends PDFs and revisions]):::actor

  subgraph sys [Document extraction & review system]
    direction TB
    ui[Review UI<br/>React SPA]:::ours
    core[API + workers<br/>Postgres + Redis]:::ours
    ui --> core
  end

  gemini[Google Gemini API<br/>gemini-3.5-flash-lite]:::external

  uploader -->|"PDF + document type<br/>(multipart, ≤ 10 MB)"| ui
  reviewer -->|"approve / correct + note"| ui
  ui -->|"status, values, quotes,<br/>highlighted text"| reviewer
  core -->|"HTTPS: parsed text + field list<br/>+ JSON response schema"| gemini
  gemini -->|"JSON: value, evidence quote,<br/>gap_reason per field"| core

  classDef actor fill:#fdf3e1,stroke:#b07a1a,color:#3d2a06
  classDef ours fill:#e5ecfb,stroke:#2f5bd3,color:#13265c
  classDef external fill:#eef0f3,stroke:#6b7482,color:#1c2430,stroke-dasharray: 4 3
  style sys fill:#f6f8fd,stroke:#2f5bd3
```

## Actors

| Actor    | Does                                                                                                   | Sees                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Uploader | Uploads a PDF with its type (`invoice`, `lease`, `market_report`); later uploads revised versions      | The document's status (`queued → extracting → extracted / failed`) without waiting    |
| Reviewer | Approves or corrects each value against its quote; confirms or fills gaps; reviews what changed       | Values beside their verbatim quote, gaps with reasons, carried-over vs pending values |

In this build they are the same person with no login (see "What I cut" in the root README).

## External dependency: Gemini

The **only** external system. Everything else (Postgres, Redis, nginx) runs inside the stack.

| Aspect            | How it's handled                                                                                                  |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| What is sent      | The version's parsed text inside `<document>` tags, the field list for its type, and a JSON schema requiring every field |
| What comes back   | Per field: `value`, `evidence` (a quote), `gap_reason` — never trusted until validated against the text           |
| Trust             | Zero. Every quote must appear verbatim in the stored text or the field becomes a gap (see `flows/B3`)             |
| Outage / 429 / 5xx | Retryable: the run returns to `queued` with backoff, up to 3 attempts, then `failed` with the error shown         |
| Bad key / blocked / bad JSON | Permanent: `failed` immediately with an error code; the user clicks Retry after fixing                  |
| Audit             | Every attempt's full request and raw response is stored in `llm_calls`                                            |
| Replaceable       | Behind the `LlmProvider` interface in `packages/extraction`; the model is `GEMINI_MODEL`                         |

## Boundary rules

- **Nothing the user does waits on Gemini.** Uploads return as soon as Postgres commits; extraction
  happens in a worker.
- **Nothing from Gemini is stored as a value without verification.** It is stored raw in `llm_calls`
  for debugging, and as values only after evidence validation.
- **PDF bytes never leave the system.** Only parsed text is sent to the LLM.

## Code

- LLM boundary: [packages/extraction/src/gemini-provider.ts](../../packages/extraction/src/gemini-provider.ts),
  [prompt.ts](../../packages/extraction/src/prompt.ts), [provider.ts](../../packages/extraction/src/provider.ts)
- Upload boundary: [apps/api/src/upload.ts](../../apps/api/src/upload.ts)
