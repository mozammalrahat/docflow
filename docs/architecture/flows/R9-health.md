# R9 — `GET /healthz` and `GET /readyz`: liveness and readiness

**Triggers:** the Docker health check on `api` calls `/healthz` every 5 s; the UI's `HealthBanner`
calls `/readyz` every 15 s; operators and load balancers can call either. **Entry point:**
[apps/api/src/app.ts:36](../../../apps/api/src/app.ts#L36) and [:42](../../../apps/api/src/app.ts#L42).

**The point of this flow:** separate "is the process alive" from "can it serve", and report Redis
as *degraded*, not *down*, because uploads and reviews don't need it.

```mermaid
sequenceDiagram
  autonumber
  participant D as Docker (api healthcheck)
  participant B as Browser (HealthBanner)
  participant A as API
  participant P as Postgres
  participant R as Redis

  D->>A: GET /healthz (wget, every 5 s)
  A-->>D: 200 {status: ok, checks: {process: up}}

  B->>A: GET /api/readyz (every 15 s, via nginx)
  par
    A->>P: SELECT 1
  and
    A->>R: PING (producer connection, no offline queue)
  end
  alt Postgres up, Redis up
    A-->>B: 200 {status: ok}
    B->>B: no banner
  else Postgres up, Redis down
    A-->>B: 200 {status: degraded, checks: {redis: down}}
    B->>B: banner: "The job queue is unavailable. Uploads and<br/>reviews still save, extraction resumes automatically."
  else Postgres down
    A-->>B: 503 {status: down, checks: {postgres: down}}
    B->>B: banner: "The server is having trouble…"
  end
  opt API unreachable (nginx 502)
    B->>B: banner: "Cannot reach the server…"
  end
```

## Semantics

| Endpoint   | Depends on            | Status codes          | Used by                     | Why this way                                                                                     |
| ---------- | --------------------- | --------------------- | --------------------------- | ------------------------------------------------------------------------------------------------ |
| `/healthz` | nothing               | always 200 if the process answers | compose health check (restart / `--wait`) | A database blip must not make the orchestrator restart a healthy API process.             |
| `/readyz`  | Postgres (required), Redis (reported) | 200 `ok` / 200 `degraded` / 503 `down` | UI banner, load balancers | Postgres is the system of record: without it nothing can be served. Without Redis everything user-facing still works; only extraction waits. |

## Steps

| #     | Component     | What happens                                                                                              | If this step fails →                                                     |
| ----- | ------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 1–2   | Docker → API  | Constant response; no I/O                                                                                 | No answer → container marked unhealthy after 10 retries                  |
| 3–5   | API           | `ping(db)` and `pingQueue(queue)` in parallel; each catches its own error and returns `false`             | A hanging check is bounded by the producer's fail-fast Redis settings    |
| 6–12  | Browser       | `fetchReady` reads the JSON even on 503; a network/502 failure becomes `isError`                          | —                                                                        |

## Notes and findings

- The compose health check uses `/healthz`, so `docker compose up --wait` doesn't wait for Postgres
  readiness; it doesn't need to, because `api` only starts after `migrate` has succeeded against a
  healthy Postgres.
- The worker has no HTTP endpoint; its container health check reads the age of a file the
  reconciler touches every round (stale after 60 s ⇒ unhealthy). See [02](../02-containers-deployment.md).

## Code

- [apps/api/src/app.ts:36](../../../apps/api/src/app.ts#L36) (`/healthz`), [:42](../../../apps/api/src/app.ts#L42) (`/readyz`)
- [packages/db/src/queries.ts:332](../../../packages/db/src/queries.ts#L332) (`ping`), [packages/queue/src/index.ts](../../../packages/queue/src/index.ts) (`pingQueue`)
- UI: `HealthBanner` in [apps/web/src/App.tsx](../../../apps/web/src/App.tsx)

## Tests

- `apps/api/test/integration/api.test.ts` — "stays ready (degraded) without Redis, because Postgres
  is the system of record"
- `scripts/chaos.mjs redis-down` — prints `/readyz` with Redis stopped (observed: `200`,
  `redis: down`); it asserts the upload, not the readiness response
