# Architecture

How the document extraction & review system is built, and how every request and background
process flows through it. Written against the code as it is, not as it was planned: where the two
differ, these documents follow the code. The plan for this folder is in [PLAN.md](PLAN.md).

## Reading order

| If you want to know…                                        | Read                                                         |
| ----------------------------------------------------------- | ------------------------------------------------------------ |
| What the system is and what it talks to                     | [01 — System context](01-system-context.md)                  |
| What runs where, on which port, started in which order      | [02 — Containers & deployment](02-containers-deployment.md)  |
| How the code is split and which package may use which       | [03 — Components & modules](03-components-modules.md)        |
| What is stored, and which constraint protects which promise | [04 — Data model](04-data-model.md)                          |
| Every status a run, document, version and value can be in   | [05 — State machines](05-state-machines.md)                  |
| Each HTTP request, step by step                             | `flows/R1`–`R9` _(phase B)_                                  |
| Workers, reconciler, startup and shutdown                   | `flows/B1`–`B7`, `U1`–`U2` _(phase C)_                       |
| What happens when something breaks                          | `failures/F1`–`F7` _(phase D)_                               |
| All locks, timeouts, invariants and decisions in one place  | `cross-cutting/X1`–`X5` _(phase E)_                          |

## The one rule

> **Postgres is the truth for every state transition. Redis only says "go look at run X".**

A job in Redis carries `{ runId }` and nothing else. Every job can be lost, duplicated or delivered
late without consequence: the `extraction_runs` row decides what happens, and a reconciler rebuilds
Redis from Postgres. Every diagram in this folder is an application of that rule.

## Legend

All diagrams are Mermaid and render on GitHub. The same colours and arrow styles mean the same
thing everywhere:

```mermaid
flowchart LR
  person([Person]):::actor
  app[Our process]:::ours
  store[(Data store)]:::store
  ext[External service]:::external
  bad[Forbidden / failure path]:::danger

  person -->|synchronous request| app
  app -.->|async / fire-and-forget| store
  app ==>|transaction boundary| store
  app -->|HTTPS| ext
  app -.-x|not allowed| bad

  classDef actor fill:#fdf3e1,stroke:#b07a1a,color:#3d2a06
  classDef ours fill:#e5ecfb,stroke:#2f5bd3,color:#13265c
  classDef store fill:#e3f4ea,stroke:#2e9d63,color:#123d26
  classDef external fill:#eef0f3,stroke:#6b7482,color:#1c2430,stroke-dasharray: 4 3
  classDef danger fill:#fbe4e1,stroke:#c0392b,color:#5c140c
```

| Element                 | Meaning                                                                    |
| ----------------------- | -------------------------------------------------------------------------- |
| Blue box                | A process we build and run (api, worker, web)                             |
| Green cylinder          | A data store (Postgres, Redis)                                             |
| Grey dashed box         | Something outside our control (Gemini, the browser's network)              |
| Solid arrow `-->`       | Synchronous call; the caller waits                                         |
| Dotted arrow `-.->`     | Asynchronous or fire-and-forget; the caller does not wait                  |
| Thick arrow `==>`       | Happens inside one database transaction                                    |
| Red / `x` arrow         | A path that is forbidden, or a failure                                     |

**Sequence diagrams** number every message (`autonumber`); the step table under each diagram
explains each number: what happens, what is read or written, the transaction and lock, and what
happens if that step fails.

## Vocabulary

| Term             | Meaning                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| Document         | A logical document (e.g. "Invoice — Meridian Office Supplies"). Has versions and one current version.       |
| Version          | One uploaded PDF of a document. Its parsed text is written once and never changes.                           |
| Run              | One extraction job for one version (`extraction_runs` row). The ledger of the job, and its outbox.           |
| Attempt          | A worker's claim on a run. Incremented on every claim; doubles as the **fencing token**.                     |
| Lease            | `lease_expires_at` on a run: how long the claiming worker owns it. Extended by heartbeats.                   |
| Value            | One extracted field of one version, with verbatim evidence, or a **gap** with a reason. Immutable.           |
| Review           | An approve or correct decision on a value. Append-only. A correction sits beside the value, never over it.   |
| Carry-over       | Copying a review from the previous version's value to the new one when the evidence is unchanged.            |
| Baseline         | The latest earlier version whose extraction succeeded; what carry-over compares against.                    |
| Reconciler       | A loop in every worker (one leader at a time) that expires dead leases and re-dispatches queued runs.        |
| Supersede        | What happens to an older version's in-flight run when a new version is uploaded: it is cancelled.            |

## Findings while documenting

Things noticed while checking the diagrams against the code. Recorded here, not fixed in a
documentation commit:

1. **The worker has no health check.** The compose file defines one for postgres, redis and api,
   but not for the worker, so `docker compose ps` shows a hung worker as healthy. The reconciler
   still recovers its runs via lease expiry, so this is an observability gap, not a correctness one.
2. **The UI never shows `gap_detail`.** For gaps, the worker stores only `gap_reason` and
   `gap_detail` (`raw_value` and `evidence` stay NULL, and the `extracted_values_gap_shape` CHECK
   requires `evidence` to be NULL). The detail holds the useful part: the model's own explanation
   for `not_found`, or the rejected quote for `evidence_not_in_document`. The gap card shows only the
   generic reason label, and its "Model suggested" / "Unverified quote" lines can never render.
   Small fix: show `gapDetail` on gap cards and drop the dead lines.
3. **Development-only exposure.** Postgres (5432) and Redis (6379) are published to the host and
   use `app`/`app` credentials. Fine for a local stack; a deployment must not do this.
