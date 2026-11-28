# 02 — Containers & deployment

What runs, where, how the pieces talk, and in which order they start. Source of truth:
[docker-compose.yml](../../docker-compose.yml), [docker/Dockerfile](../../docker/Dockerfile),
[docker/nginx.conf](../../docker/nginx.conf).

## Container view

```mermaid
flowchart LR
  browser([Browser<br/>React SPA]):::actor

  subgraph host [Docker Compose project: lomi-extraction]
    direction LR
    web["web<br/>nginx 1.27<br/>:8080 → 80"]:::ours
    api["api<br/>Node 22 · Fastify<br/>:3000"]:::ours
    worker["worker × 2 replicas<br/>BullMQ consumer<br/>+ reconciler"]:::ours
    migrate["migrate<br/>one-shot: prisma<br/>migrate + seed"]:::ours
    pg[("postgres 17<br/>:5432 · volume pgdata")]:::store
    redis[("redis 7<br/>:6379 · AOF, noeviction")]:::store
  end

  gemini[Gemini API]:::external

  browser -->|"HTTP :8080"| web
  web -->|"/api/* → /*"| api
  api ==>|SQL| pg
  api -.->|"add job {runId}"| redis
  redis -->|deliver job| worker
  worker ==>|"SQL: claim · commit<br/>· reconcile"| pg
  worker -->|HTTPS| gemini
  migrate ==>|"DDL + seed"| pg

  classDef actor fill:#fdf3e1,stroke:#b07a1a,color:#3d2a06
  classDef ours fill:#e5ecfb,stroke:#2f5bd3,color:#13265c
  classDef store fill:#e3f4ea,stroke:#2e9d63,color:#123d26
  classDef external fill:#eef0f3,stroke:#6b7482,color:#1c2430,stroke-dasharray: 4 3
  style host fill:#fafbfc,stroke:#c3c9d2
```

| Arrow                 | Protocol            | Detail                                                                                           |
| --------------------- | ------------------- | ------------------------------------------------------------------------------------------------ |
| Browser → web         | HTTP :8080          | Static SPA assets, and `/api/*` calls                                                            |
| web → api             | HTTP :3000          | nginx strips `/api`; re-resolves `api` via Docker DNS every 10 s                                 |
| api → postgres        | SQL over TCP 5432   | Prisma; every write is one transaction                                                           |
| api ⇢ redis           | RESP over TCP 6379  | Fire-and-forget after commit, 2 s timeout, no offline queue                                      |
| redis → worker        | RESP                | BullMQ delivery, concurrency 2 per replica                                                       |
| worker → postgres     | SQL                 | Claim, heartbeat, parsed text, LLM call log, fenced commit, reconcile                            |
| worker → Gemini       | HTTPS               | `@google/genai`, 90 s timeout, abortable, SDK retries off                                        |
| migrate → postgres    | SQL                 | `prisma migrate deploy`, then idempotent seed of fixture v1s                                     |

Note what is **not** connected: `web` never touches Postgres or Redis; `api` never calls Gemini;
nothing reads from Redis except workers, and nothing reads state *from* Redis — jobs only carry a
run id that is looked up in Postgres.

## Services

| Service    | Image / build target            | Port (host → container) | Replicas | Restart          | Health check                          | Role                                                                                     |
| ---------- | ------------------------------- | ----------------------- | -------- | ---------------- | ------------------------------------- | ---------------------------------------------------------------------------------------- |
| `postgres` | `postgres:17-alpine`            | — (dev: 5432)           | 1        | `unless-stopped` | `pg_isready` every 2 s, 30 retries    | System of record. Volume `pgdata`.                                                       |
| `redis`    | `redis:7-alpine`                | — (dev: 6379)           | 1        | `unless-stopped` | `redis-cli ping` every 2 s            | Job transport only. `appendonly yes` (nice to have), `noeviction` (BullMQ requires it).  |
| `migrate`  | Dockerfile `migrate`, `APP=@app/db` | —                   | 1, exits | `no`             | exit code 0                           | `prisma migrate deploy && node dist/seed.js` (seeds v1 of each fixture, idempotent).     |
| `api`      | Dockerfile `node-app`, `APP=@app/api` | — (dev: 3000)     | 1        | `unless-stopped` | `wget /healthz` every 5 s             | HTTP API. Writes to Postgres, dispatches `{runId}` to Redis after commit.                |
| `worker`   | Dockerfile `node-app`, `APP=@app/worker` | —              | **2**    | `unless-stopped` | file age < 60 s, every 15 s        | Extraction + reconciler. `stop_grace_period: 30s` for graceful hand-back.                |
| `web`      | Dockerfile `web` (nginx)        | `${WEB_PORT:-8080}` → 80 | 1        | `unless-stopped` | —                                     | Serves the SPA; proxies `/api/*` to `api:3000` with the prefix stripped.                 |

Environment shared by `api` and `worker` (from the `x-node-app` anchor):
`DATABASE_URL=postgres://app:app@postgres:5432/app`, `REDIS_URL=redis://redis:6379`, plus `.env`
(optional) for `GEMINI_API_KEY`. The worker also gets `GEMINI_MODEL` (default
`gemini-3.5-flash-lite`).

## Startup order and health gates

```mermaid
flowchart LR
  pg[(postgres)]:::store -->|service_healthy| migrate[migrate]:::ours
  migrate -->|service_completed_successfully| api[api]:::ours
  migrate -->|service_completed_successfully| worker[worker × 2]:::ours
  redis[(redis)]:::store -->|service_healthy| api
  redis -->|service_healthy| worker
  api -->|started| web[web]:::ours

  classDef ours fill:#e5ecfb,stroke:#2f5bd3,color:#13265c
  classDef store fill:#e3f4ea,stroke:#2e9d63,color:#123d26
```

| Gate                                    | Why it exists                                                                                             |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| postgres healthy → migrate              | Migrations need a server that accepts connections, not just a started container.                          |
| migrate **exited 0** → api, worker      | Apps never run against an old schema. A failed migration stops the stack visibly instead of half-starting. |
| redis healthy → api, worker             | Avoids a burst of connection errors at boot. Not a correctness need: both survive Redis going away later. |
| api started → web                       | Ordering only. nginx re-resolves `api` per request (`resolver 127.0.0.11 valid=10s`), so an api restart with a new IP doesn't strand it. |

After startup the gates no longer matter: any container can restart on its own and the system
converges (Redis restart → reconciler re-dispatches; worker restart → released runs picked up;
api restart → nginx re-resolves).

## Build pipeline (one Dockerfile, four targets)

```mermaid
flowchart LR
  base["base<br/>node:22-alpine + openssl<br/>pnpm 9.15 + turbo 2.11"] --> pruner["pruner<br/>turbo prune APP --docker"]
  pruner --> builder["builder<br/>pnpm install (pruned lockfile)<br/>turbo build --filter APP<br/>pnpm deploy --prod /prod"]
  builder --> nodeapp["node-app<br/>USER node<br/>node dist/main.js"]
  builder --> mig["migrate<br/>+ /fixtures<br/>prisma migrate deploy && seed"]
  builder --> webimg["web<br/>nginx + apps/web/dist"]
```

`turbo prune` cuts the workspace down to the app's own dependency graph, so changing the web app
never invalidates the worker image's install layer. Runtime images contain only production
dependencies and run as the unprivileged `node` user. `openssl` is installed because the Prisma
query engine needs it on Alpine.

## Network and security notes

- All services share the default compose network; service names are DNS names.
- **Only `web` is published.** Postgres, Redis and the API are reachable only on the compose
  network, so a reviewer's own services on 5432/6379/3000 can't clash with the stack.
  `docker-compose.dev.yml` publishes them on `127.0.0.1` for local development and integration
  tests. The `app`/`app` credentials are local-development defaults.
- nginx limits upload bodies to 12 MB (the API enforces 10 MB on the file itself) and times out
  upstream reads after 30 s; no API request is expected to take more than a few hundred ms.
