# X2 — Timing budget

Every timeout, interval and limit in the system, and the relationships between them that matter.
Correctness never depends on these numbers (fences and constraints handle every race); they only
decide how fast things recover and how much waiting is tolerated.

## All the numbers

| Name                         | Value    | Where                                           | Controls                                                         |
| ---------------------------- | -------- | ----------------------------------------------- | ---------------------------------------------------------------- |
| `LEASE_MS`                   | 60 s     | worker env, [config.ts](../../../apps/worker/src/config.ts) | How long a claim is valid without a heartbeat; also BullMQ `lockDuration` |
| `HEARTBEAT_MS`               | 15 s     | worker env                                      | Lease renewal; also how fast a superseded run notices            |
| `LLM_TIMEOUT_MS`             | 90 s     | worker env                                      | Max time for one Gemini call                                     |
| `RECONCILE_INTERVAL_MS`      | 10 s     | worker env                                      | Pause between reconcile rounds                                   |
| `DISPATCH_AFTER_MS`          | 30 s     | worker env                                      | When a queued run counts as "not dispatched recently"           |
| `SHUTDOWN_GRACE_MS`          | 20 s     | worker env                                      | How long in-flight work may finish on SIGTERM                    |
| Lifecycle deadline           | 25 s     | grace + 5 s, [main.ts](../../../apps/worker/src/main.ts) | Hard stop for all shutdown closers                         |
| `stop_grace_period`          | 30 s     | [docker-compose.yml](../../../docker-compose.yml) | Docker's SIGKILL after SIGTERM                                 |
| `WORKER_CONCURRENCY`         | 2        | worker env (× 2 replicas)                       | Parallel extractions per worker                                  |
| BullMQ `stalledInterval`     | 30 s     | worker main.ts                                  | Stall check for jobs whose lock expired                          |
| BullMQ `maxStalledCount`     | 2        | worker main.ts                                  | Stalls before BullMQ fails a job                                 |
| BullMQ attempts / backoff    | 5, exponential from 5 s | [queue](../../../packages/queue/src/index.ts) | Transport re-delivery (5, 10, 20, 40 s)               |
| Job retention                | completed 1 h / 1 000, failed 24 h | queue `JOB_OPTIONS`                | Redis memory                                                    |
| `max_attempts`               | 3        | `extraction_runs` default                       | Real retry budget per run                                        |
| API dispatch timeout         | 2 s      | [dispatcher.ts](../../../apps/api/src/dispatcher.ts) | Max time a background enqueue may hang                    |
| Interactive tx timeout       | 15 s (5 s to start) | [client.ts](../../../packages/db/src/client.ts) | Max time a transaction can hold row locks              |
| Fastify `requestTimeout`     | 30 s     | [app.ts](../../../apps/api/src/app.ts)          | Max request duration                                             |
| Fastify `bodyLimit`          | 1 MB     | app.ts                                          | JSON bodies (reviews)                                            |
| Upload file limit            | 10 MB    | [upload.ts](../../../apps/api/src/upload.ts)    | PDF size                                                         |
| nginx `client_max_body_size` | 12 MB    | [nginx.conf](../../../docker/nginx.conf)        | Above the API's limit, so the API's error is the one users see   |
| nginx `proxy_read_timeout`   | 30 s     | nginx.conf                                      | Matches the API's request timeout                                |
| nginx DNS re-resolve         | 10 s     | nginx.conf                                      | Picks up a restarted API's new address                           |
| UI poll, active / idle       | 2 s / 15 s | [queries.ts](../../../apps/web/src/lib/queries.ts) | Freshness (U1)                                             |
| UI readiness poll            | 15 s     | App.tsx                                         | Health banner                                                    |
| Compose health checks        | pg/redis 2 s × 30, api 5 s × 10 | docker-compose.yml       | Startup gates                                                    |

## Relationships that must hold

| Relationship                                  | Values           | Why                                                                                                     | Enforced                     |
| --------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `HEARTBEAT_MS ≤ LEASE_MS / 2`                 | 15 ≤ 30          | A lease survives at least one missed heartbeat (here: three)                                            | **config refuses to start otherwise** |
| `SHUTDOWN_GRACE_MS` < lifecycle deadline < `stop_grace_period` | 20 < 25 < 30 | There is always time to release runs before Docker kills the process                         | by construction (deadline = grace + 5) |
| `max_attempts` < BullMQ attempts              | 3 < 5            | The Postgres budget, not Redis's, decides when a run fails                                             | by values                    |
| `DISPATCH_AFTER_MS` > typical dispatch-to-claim | 30 s ≫ < 1 s   | The reconciler doesn't re-dispatch runs whose job is merely waiting                                     | by values (harmless if violated: dispatch is idempotent) |
| API dispatch timeout ≪ request time           | 2 s, async       | A hung Redis can't slow uploads or pile up promises                                                    | fire-and-forget              |
| tx timeout < Fastify timeout                  | 15 s < 30 s      | A stuck transaction fails the request rather than the proxy timing out first                           | by values                    |
| nginx body limit > API file limit             | 12 MB > 10 MB    | The API's typed 413 is what clients see, not nginx's HTML page (for files between 10 and 12 MB)         | by values                    |
| LLM timeout > lease                           | 90 s > 60 s      | Fine because the heartbeat keeps extending the lease during the call; a call can't outlive a *lost* lease because the heartbeat aborts it | heartbeat abort |

## Recovery times that follow

| Event                                  | Worst-case delay before work resumes |
| -------------------------------------- | ------------------------------------ |
| Lost job (FLUSHALL, dropped dispatch)  | 30 s + 10 s                          |
| Worker SIGKILL                         | 60 s + 10 s after the last heartbeat |
| Graceful restart                       | grace (≤ 20 s), then immediate       |
| Upload during a Redis outage           | ≤ 10 s after Redis returns           |
| New version supersedes a running extraction | the old worker stops within 15 s (next heartbeat) |
| Transient LLM error                    | 5 s, then 10 s backoff               |

## Tuning notes

- **Lease length** is the main knob: shorter recovers faster after crashes but risks stealing from a
  slow-but-alive worker (which the fence makes safe, but wasteful). 60 s suits one-page documents
  that extract in ~2–3 s.
- **`DISPATCH_AFTER_MS`** trades duplicate dispatch attempts for recovery speed after a flush; both
  are cheap, so 30 s is conservative.
- At higher volume the 2 s UI poll and 10 s reconcile interval are the first to revisit (X5).
