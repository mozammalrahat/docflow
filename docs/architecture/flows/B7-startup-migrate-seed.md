# B7 — Startup: migrate, seed, first extraction

**Trigger:** `docker compose up` on a fresh machine (or any later `up`). **Code:**
[docker-compose.yml](../../../docker-compose.yml), [docker/Dockerfile](../../../docker/Dockerfile)
(`migrate` target), [packages/db/src/seed.ts](../../../packages/db/src/seed.ts),
[packages/db/prisma/migrations](../../../packages/db/prisma/migrations).

**The point of this flow:** one command gets a reviewer from nothing to three extracted documents,
and running it again changes nothing.

```mermaid
sequenceDiagram
  autonumber
  participant C as docker compose up
  participant PG as postgres
  participant RD as redis
  participant M as migrate (one-shot)
  participant A as api
  participant W as worker × 2
  participant G as Gemini

  C->>PG: start, health check pg_isready every 2 s
  C->>RD: start, health check redis-cli ping every 2 s
  PG-->>C: healthy
  C->>M: start
  M->>PG: prisma migrate deploy (applies pending migrations,<br/>incl. hand-written partial index and CHECKs)
  M->>PG: seed: for each fixture in documents.json,<br/>skip if the id exists, else createDocument(v1)
  M-->>C: exit 0
  RD-->>C: healthy
  par
    C->>A: start (needs migrate done + redis healthy)
    A-->>C: /healthz ok
  and
    C->>W: start × 2
    W->>PG: reconciler first round (immediately)
    W->>RD: dispatch the 3 seeded queued runs
    W->>G: extract (B2)
    W->>PG: commit values
  end
  C->>C: start web (after api)
```

## Steps

| #     | Component         | What happens                                                                                                                                        | If this step fails →                                                                                    |
| ----- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 1–3   | compose           | Postgres and Redis start with health checks (30 retries × 2 s)                                                                                       | Postgres never healthy → migrate never starts → api/worker never start: a visible, stopped stack       |
| 4–5   | migrate           | `prisma migrate deploy` applies only migrations not yet recorded in `_prisma_migrations`                                                             | Migration error → exit ≠ 0 → api/worker don't start (`service_completed_successfully`)                  |
| 6     | migrate           | `seedFixtures`: reads `fixtures/documents.json`, creates **version 1 only** of each document with its fixture id (`doc-invoice-001` …) through the same `createDocument` transaction as an upload. Existing ids are skipped | Error → exit 1, same as above. Re-running is a no-op: `created []`, `already present [3 ids]`          |
| 7     | migrate           | Exits 0                                                                                                                                              | —                                                                                                       |
| 8–10  | api               | Starts once migrate succeeded and Redis is healthy; health check on `/healthz`                                                                        | —                                                                                                       |
| 11–15 | workers           | The reconciler's **first round runs at start-up**: seeded runs are `queued` with `last_dispatched_at = NULL`, so they are dispatched at once and extracted | No `GEMINI_API_KEY` → each run fails permanently with `LLM_NOT_CONFIGURED`, visible with a Retry button |
| 16    | web               | nginx starts after the api container has started                                                                                                     | —                                                                                                       |

The seed doesn't dispatch anything itself: it only creates `queued` runs, exactly like an upload
whose dispatch was lost. The normal recovery path (B5) is the start-up path, so it is exercised on
every fresh start.

## Guarantees

- **Idempotent:** `docker compose up` any number of times seeds each fixture once; existing data and
  reviews are untouched.
- **Never half-migrated:** apps can't start against an old schema.
- **v2 of the invoice is not seeded:** it exists for the reviewer (and the graders) to upload, which
  exercises re-extraction (R2, B4).

## Notes

- The seed's existence check and insert aren't one atomic step, which is fine because only one
  `migrate` container runs; two concurrent seeds would fail on the primary key rather than duplicate.
- Seeded documents use readable ids (the brief's fixture ids) so their URLs are stable:
  `/documents/doc-invoice-001`.

## Tests

- `packages/db/test/integration/ledger.test.ts` — "seeds version 1 of each fixture and is idempotent"
- CI's Docker build job builds every target, including `migrate`
