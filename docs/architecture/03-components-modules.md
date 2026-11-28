# 03 — Components & modules

How the code is split inside the monorepo, which package may depend on which, and what each one
owns. pnpm workspaces + Turborepo; three deployable apps, five libraries.

## Dependency graph

Arrows point from a package to what it imports. Every edge below is an actual `import` in the code.

```mermaid
flowchart TB
  subgraph apps [Deployables]
    direction LR
    web["apps/web<br/>React UI"]:::ours
    api["apps/api<br/>Fastify HTTP"]:::ours
    worker["apps/worker<br/>BullMQ consumer + reconciler"]:::ours
  end

  subgraph libs [Libraries]
    direction LR
    contracts["packages/contracts<br/>zod HTTP DTOs"]:::lib
    db["packages/db<br/>Prisma + every state transition"]:::lib
    queue["packages/queue<br/>job schema + dispatch"]:::lib
    extraction["packages/extraction<br/>PDF → text, Gemini"]:::lib
    core["packages/core<br/>PURE domain logic"]:::pure
  end

  web --> contracts
  api --> contracts
  api --> db
  api --> queue
  worker --> db
  worker --> queue
  worker --> extraction
  worker --> core
  db --> core
  extraction --> core

  web -.-x|"lint error"| db
  web -.-x|"lint error"| queue
  web -.-x|"lint error"| extraction

  classDef ours fill:#e5ecfb,stroke:#2f5bd3,color:#13265c
  classDef lib fill:#ffffff,stroke:#2f5bd3,color:#13265c
  classDef pure fill:#e3f4ea,stroke:#2e9d63,color:#123d26,stroke-width:2px
  linkStyle 10,11,12 stroke:#c0392b,color:#c0392b
```

Rules the graph enforces:

- **`core` depends on nothing.** No I/O, no framework, no other package. It holds the decisions that
  can lose a reviewer's work or let a hallucination through, so it must be testable in isolation.
- **Only `db` talks to Postgres.** API and worker never write SQL; they call `db` functions, each of
  which is a complete transaction with its own locks. Both apps therefore share one implementation of
  every state transition.
- **Only `queue` knows the Redis job shape.** The job is `{ runId }`, validated with a strict zod
  schema on both sides.
- **The web app sees the HTTP contract and nothing else.** ESLint `no-restricted-imports` in
  [eslint.config.mjs](../../eslint.config.mjs) fails the build if `apps/web` imports `db`, `queue`
  or `extraction`.
- **No cycles**, and libraries never import apps.

## What each package owns

| Package      | Owns                                                                                                         | Key files                                                                    | I/O         |
| ------------ | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- | ----------- |
| `core`       | Field catalogue per document type; text normalisation with an offset map; evidence validation (value or gap); value normalisation and comparison; carry-over planning; progress buckets; document status derivation | `fields.ts`, `text.ts`, `evidence.ts`, `values.ts`, `carryover.ts`, `review.ts` | none        |
| `extraction` | PDF → text (unpdf, NFKC, LF); prompt and JSON response schema; Gemini provider with timeout, abort and error classification (retryable vs permanent); a fake provider for tests | `pdf.ts`, `prompt.ts`, `gemini-provider.ts`, `errors.ts`, `fake-provider.ts` | HTTPS       |
| `db`         | Prisma schema and migrations (incl. hand-written partial index and CHECKs); uploads, supersede, retry; claim / heartbeat / fail / release / commit; reconcile; reviews; read models; seed | `prisma/schema.prisma`, `documents.ts`, `runs.ts`, `reviews.ts`, `queries.ts`, `seed.ts` | Postgres    |
| `queue`      | Queue name, `{ runId }` job schema, job options (5 transport attempts, exponential backoff), idempotent `dispatchRun` (jobId = runId) | `index.ts`                                                                   | Redis       |
| `contracts`  | Request/response DTOs as zod schemas: `DocumentDetail`, `ExtractedValue`, `ReviewRequest`, `ApiError`…       | `index.ts`                                                                   | none        |

| App      | Owns                                                                                                                      | Key files                                                                                                            |
| -------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `api`    | Routes, multipart parsing and PDF sniffing, error mapping to stable codes, DB-view → DTO serialisation, post-commit dispatch with timeout, health/readiness | `app.ts`, `routes/documents.ts`, `routes/values.ts`, `upload.ts`, `errors.ts`, `serialize.ts`, `dispatcher.ts`        |
| `worker` | BullMQ worker wiring; `processRun` (claim → heartbeat → parse → LLM → validate → commit); failure settlement; reconciler loop; graceful shutdown | `main.ts`, `process-run.ts`, `reconciler.ts`, `lifecycle.ts`, `config.ts`                                            |
| `web`    | Typed API client, polling hooks, document list, review page, evidence highlighting, review ordering                      | `lib/api.ts`, `lib/queries.ts`, `lib/review-order.ts`, `pages/*.tsx`, `components/*.tsx`                             |

## Where a request's logic lives

The same layering applies to every flow in `flows/`:

```mermaid
flowchart LR
  route["api route<br/>parse + validate input<br/>(zod, multipart)"]:::ours --> dbfn["db function<br/>one transaction<br/>locks + fences"]:::lib
  dbfn --> rules["core<br/>pure decisions<br/>(carry-over, validation)"]:::pure
  dbfn ==> pg[(Postgres)]:::store
  route -.->|after commit| q["queue.dispatchRun"]:::lib
  route --> ser["serialize<br/>db view → contract DTO"]:::ours

  classDef ours fill:#e5ecfb,stroke:#2f5bd3,color:#13265c
  classDef lib fill:#ffffff,stroke:#2f5bd3,color:#13265c
  classDef pure fill:#e3f4ea,stroke:#2e9d63,color:#123d26
  classDef store fill:#e3f4ea,stroke:#2e9d63,color:#123d26
```

## Build pipeline (Turborepo)

```mermaid
flowchart LR
  gen["generate<br/>(prisma client, db only)"] --> build["build<br/>(^build first)"]
  gen --> typecheck
  gen --> lint
  gen --> test["test<br/>(unit)"]
  gen --> it["test:integration<br/>(uncached, needs<br/>DATABASE_URL, REDIS_URL)"]
  build -.->|"^build of deps"| typecheck
  build -.-> lint
  build -.-> test
  build -.-> it
```

Every task depends on `^build` (dependencies built first) and `generate` (the Prisma client must
exist before anything type-checks against it). Generation is its own task because running it from
both `build` and `typecheck` raced on Windows file locks. CI runs format check → lint, typecheck,
test, build → integration tests against service containers → a Docker build.

## Findings

- Fixed: `apps/api` listed `@app/core` as a runtime dependency although only its integration test
  imports it. It is now a dev dependency, so the declared graph matches the code and the production
  image no longer bundles it.
