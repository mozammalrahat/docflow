# Benchmark results — priority slice

The first slice of [EVALUATION-PLAN.md](../EVALUATION-PLAN.md): the harness pieces it needs (bench
LLM, invariant checks, bench compose profile, open-model load generator) and three tests:

- **B5:** worker scaling.
- **B9.2:** FLUSHALL with a 1,000-run backlog.
- **B3:** the review list against dataset size.

Raw data is in [results/](results/). Each test reproduces with one command (§5).

**Environment.**
- Docker Desktop 27.5.1 on Windows 11 (WSL2), 8 vCPU and 7.7 GiB shared by all containers.
- `main` + bench harness (`bench/slice` branch).
- Limits from `docker-compose.bench.yml`:

| Service  | CPU | Memory  | Notes                |
| -------- | --- | ------- | -------------------- |
| API      | 1   | 512 MiB |                      |
| Postgres | 2   | 2 GiB   | `pg_stat_statements` |
| Redis    | 0.5 | 256 MiB |                      |
| Worker   | 0.5 | 384 MiB | per replica          |

**Bench LLM.** A log-normal latency with median 2.3 s and p99 6 s, matching the Gemini latency
measured earlier. It answers with verbatim quotes, so validation, normalisation and carry-over all run
for real; a unit test checks that the revised invoice still yields exactly the 2 changed values.
After every run, the invariant SQL in [scripts/bench/invariants.sql](../../scripts/bench/invariants.sql)
checks for:

- duplicate values or more than one active run per version
- stuck leases or attempts over budget
- incomplete commits
- `review_state` that doesn't match the latest review
- gaps in version numbers, or a document not pointing at its latest version

## Summary

| Test | Prediction (written before running) | Measured | Verdict |
| --- | --- | --- | --- |
| **B5** extraction scaling | Linear, LLM-bound: `X ≈ slots / S`, USL σ, κ ≈ 0 | **Linear to 128 slots: 0.42 → 49.0 docs/s**, 0.38–0.45 docs/s per slot; USL σ = 0.0028, κ ≈ 0 (no peak) | ✅ confirmed; no infrastructure bottleneck up to 49 docs/s (≈ 176 k docs/hour) |
| **B9.2-A** FLUSHALL under load | 0 lost / 0 duplicated; queue rebuilt by the reconciler | 912 queued jobs wiped mid-drain → **0 lost, 0 duplicated, 0 failed, 0 wasted LLM calls**; throughput 3.10 → 3.08 docs/s; no stall ≥ 1 s | ✅ confirmed |
| **B9.2-B** relay-bound recovery | Re-dispatch capped at 200 per 10 s (20/s): `≈ dispatch-after wait + 1000/20 s ≈ 65–75 s`, below worker capacity | **73.6 s**; effective **16.1 docs/s vs 25.2 docs/s** the same 64 slots reach when fed directly (B5) | ✅ confirmed: after a Redis loss, the **reconciler is the bottleneck** |
| **B3** list vs size | p95 > 1 s around 10 k docs; Postgres-bound | p50 **23 ms** (100) · **214 ms** (1 k) · **2.3 s** (10 k). Only **5 %** (1 k) and **14 %** (10 k) of that is Postgres; the rest is the API (Prisma relation loading + JSON) | ⚠️ cliff is real, at a different place: **the API CPU, not Postgres**, and it arrives earlier under polling |
| **B3** at scale | Slow but working at 50 k | **Hard failure above 32,767 documents**: Prisma's query engine panics; the endpoint answers 500 on every call (32,000 → 200 in 9 s, 14.4 MiB; 33,000 → 500) | ❌ new finding |

Every run in this slice passed the invariant check with **0 violations**: 9 scaling configurations
(4,809 extractions), both FLUSHALL variants, and all list datasets.

## B5 — extraction throughput vs worker slots

Each configuration pre-queues a backlog of about 45 s of work, then starts R workers with
concurrency C. Throughput is measured from Postgres timestamps over the middle 80 % of completions,
which excludes startup and the tail.

| R × C | Slots | Backlog | Throughput (docs/s) | Per slot | Mean service S (s) | p99 service (s) | Little's L = X·S |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 × 1 | 1 | 40 | 0.42 | 0.420 | 2.36 | 4.43 | 1.00 |
| 1 × 2 | 2 | 40 | 0.89 | 0.445 | 2.29 | 4.19 | 2.03 |
| 1 × 4 | 4 | 71 | 1.56 | 0.390 | 2.56 | 4.60 | 4.00 |
| 1 × 8 | 8 | 141 | 2.98 | 0.372 | 2.73 | 6.50 | 8.14 |
| 1 × 16 | 16 | 282 | 6.41 | 0.401 | 2.55 | 5.41 | 16.33 |
| 2 × 8 | 16 | 282 | 6.35 | 0.397 | 2.61 | 5.77 | 16.60 |
| 4 × 8 | 32 | 565 | 12.51 | 0.391 | 2.64 | 6.25 | 33.06 |
| 8 × 8 | 64 | 1,129 | 25.17 | 0.393 | 2.63 | 6.24 | 66.18 |
| 8 × 16 | 128 | 2,259 | **49.03** | 0.383 | 2.70 | 6.47 | 132.36 |

**USL fit:** λ = 0.42 docs/s per slot, **σ = 0.0028** (contention), **κ ≈ 0** (coherence; the fit is
−1.7·10⁻⁵, i.e. noise), so there is **no throughput peak** in range.

**Reading it**

- **Per-slot throughput is flat** (0.37–0.45 docs/s ≈ 1/S). Mean service time only rises from 2.36 s
  to 2.70 s (+14 %) between 1 and 128 concurrent runs, so Postgres, the commit lock and the leases
  add almost nothing per run.
- **Little's law holds in every row.** L = X·S is within 3.5 % of the slot count; L slightly above
  slots is window noise, since X and S are measured over slightly different sets of runs. So every
  slot was busy, and nothing queued behind a hidden resource.
- **1 replica × 16 equals 2 replicas × 8** (6.41 vs 6.35 docs/s). Scaling up concurrency and scaling
  out replicas are interchangeable here, because the work is I/O wait on the LLM.
- **The ceiling is outside the system.** At 49 docs/s and ~700 input tokens per document, the
  workers issue about **2,900 LLM requests per minute** and about **2 M input tokens per minute**.
  The provider's per-key rate limit and cost cap throughput long before the workers or Postgres do.
  Worker sizing should follow the quota: `slots ≈ quota_RPM / 60 × S`.
- **Caveat:** the bench LLM waits without using CPU, as real network I/O does, and the fixture PDFs
  are one page. B11.3 in the plan (large PDFs parsed on the worker's event loop) is the test that can
  break this linearity.

## B9.2 — FLUSHALL with a 1,000-run backlog

| Variant | Setup | Done in | Lost | Duplicated | Failed | LLM calls | Throughput | Longest stall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| **A** under load | 2 × 4 = 8 slots draining; FLUSHALL at t = 32.7 s (80 done, 8 in flight, 912 queued) | 331 s | 0 | 0 | 0 | 1,000 (0 wasted) | 3.10 → **3.08** docs/s | **0 s** |
| **B** relay-bound | Backlog dispatched, FLUSHALL, then 4 × 16 = 64 slots start | **73.6 s** | 0 | 0 | 0 | 1,000 (0 wasted) | **16.1** docs/s (64 slots can do 25.2) | 14.1 s at start |

**Variant A.** The 8 in-flight runs finished normally, because their commits are fenced in Postgres
and don't depend on Redis. The reconciler then rebuilt the queue: 912 runs, re-dispatched at up to
200 per round. That is far faster than 8 slots consume work (3.1/s), so the workers never ran dry.
**FLUSHALL was invisible in the throughput.**

**Variant B.** The relay is the bottleneck. A run is re-dispatched only once its last dispatch is
more than 30 s old (`DISPATCH_AFTER_MS`). Uploads had finished ~16 s before the flush, which
explains the **14 s start stall**. After that, the reconciler sends **200 runs per 10 s round = 20/s**.
Effective throughput was 16.1/s (the stall dilutes the average), only **64 % of the 25.2/s** these
64 slots reach when fed directly. The prediction `wait + 1000/20 s ≈ 65–75 s` matched the measured
73.6 s.

**Implication.** Recovery from a Redis loss takes `30 s + backlog / 20 s`: about 80 s for 1 k runs,
about 42 min for 50 k. It is always correct, and only slow at large backlogs. Fixes, smallest first:

1. **Drain mode:** keep reconciling in back-to-back rounds while a round hits the 200-row limit,
   instead of waiting 10 s.
2. **Scale the batch to fleet size:** `limit = slots × rounds_per_interval`.
3. **Shorten `DISPATCH_AFTER_MS`** when Redis reports an empty `wait` list while Postgres has
   `queued` rows. An empty queue with work waiting in the ledger can only mean the queue was lost.

## B3 — `GET /documents` (review list) vs dataset size

Documents are seeded directly (5 values each, mixed review states). "Unloaded" is sequential
requests. "Open-model" fires requests at a constant rate and measures from the *scheduled* start, so
queueing delay is visible.

| Documents | Response | Unloaded p50 / p95 | Postgres time per request | Capacity ≈ 1/p50 | Open model 1 rps | 4 rps | 10 rps |
| ---: | ---: | --- | ---: | ---: | --- | --- | --- |
| 100 | 45 KiB | 23 / 33 ms | 1.6 ms | ~40 rps | p99 71 ms | p99 81 ms | p99 81 ms |
| 1,000 | 456 KiB | 214 / 312 ms | 10.7 ms (5 %) | ~4.7 rps | p99 301 ms | p99 588 ms | **p50 10.6 s, 66/200 failed** |
| 10,000 | 4.5 MiB | **2,289 / 2,861 ms** | 314 ms (14 %) | ~0.44 rps | **p50 19.2 s, 7/20 failed** | — | — |
| 32,000 | 14.4 MiB | 9.0 s (single request) | — | ~0.1 rps | — | — | — |
| ≥ 32,768 | — | **500 on every request** | — | **0** | — | — | — |

### Finding L1: the list is API-bound, not database-bound

Postgres takes about 5–14 % of each request. The rest is the API's single CPU: Prisma's engine
assembles nested relations (documents → current version → latest run + all values), then Node maps
and serialises 5 values per document into JSON. Throughput is therefore about 1/p50 on one API
process, and the cost is linear in documents (~460 bytes and ~0.22 ms of API CPU per document).

### Finding L2: polling makes the cliff arrive early

UI load per open list tab is 1/15 rps when idle and 1/2 rps while anything is extracting. Capacity is
about 4.7 rps at 1 k documents and 0.44 rps at 10 k. That gives:

| Documents | Idle tabs to saturate the API | Tabs to saturate while something extracts |
| ---: | ---: | ---: |
| 1,000 | ≈ 70 | ≈ 9 |
| 10,000 | ≈ 6 | **1** |

Past saturation, requests queue for Prisma's 9-connection pool. After the pool's 10 s wait they fail
with **503 `DATABASE_UNAVAILABLE`**, the A4 fix working as intended. Overload is visible and
non-destructive, but the page is unusable. Note that saturating the API slows **every** endpoint,
including uploads and reviews, because they share the one process.

### Finding L3: hard failure above 32,767 documents

Prisma loads relations with `WHERE version_id IN ($1, …, $n)`, one bind parameter per document.
Postgres's protocol allows at most **32,767** parameters. Past that the query engine **panics**
(`PrismaClientRustPanicError: no entry found for key`) and the endpoint answers 500 on every call.
Bisected: 32,000 documents → 200; 33,000 → 500. During the 50 k run the API container also
restarted once.

**Fix (one change addresses L1–L3):**
- **Paginate:** cursor on `(created_at, id)`, limit 50.
- **Aggregate in SQL:** compute each page's progress with
  `GROUP BY version_id, review_state, review_carried, is_gap` instead of loading values. Response size
  and cost then become constant per page, and no query has more than one page of parameters.
- **Make polling cheap:** an `ETag` / `If-None-Match` (or `?updatedSince=`) poll lets unchanged lists
  return 304 without touching relations.
- **Already expected:** the README's "At 10,000 documents" anticipated pagination and a progress
  table. This benchmark gives the numbers and adds the 32,767 hard limit, which wasn't anticipated.

## B3 after the fix — paginated list (branch `fix/list-pagination`)

**Change:**
- **Keyset pagination:** `GET /documents?limit=&cursor=` (default 50, maximum 200; the UI uses 25)
  over a new `(created_at DESC, id DESC)` index.
- **One SQL statement per page:** the latest run and the progress counts are computed per row by
  `LATERAL` subqueries.
- **Result:** no values are shipped to the API, and no query binds more than one page's worth of
  parameters.

Same bench environment and seeding as before. Open-model load at **10× higher rates** than the
first run (up to 100 rps).

| Documents | Response | First page p50 / p95 | **Last** page p50 / p95 | Postgres time per request | 10 rps p99 | 50 rps p99 | 100 rps p99 | Errors |
| ---: | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | 11 KiB | 7 / 11 ms | 8 / 15 ms | 1.2 ms | 30 ms | 31 ms | 364 ms¹ | 0 / 3,220 |
| 1,000 | 11 KiB | 5 / 12 ms | 6 / 8 ms | 0.8 ms | 32 ms | 32 ms | 34 ms | 0 / 3,220 |
| 10,000 | 11 KiB | 6 / 11 ms | 7 / 19 ms | 0.9 ms | 31 ms | 30 ms | 34 ms | 0 / 3,220 |
| 50,000 | 11 KiB | 9 / 25 ms | 8 / 19 ms | 0.9 ms | 42 ms | 39 ms | 43 ms | 0 / 3,220 |
| 100,000 | 11 KiB | 11 / 19 ms | 12 / 13 ms | 1.1 ms | 58 ms | 44 ms | 166 ms | 0 / 3,220 |

¹ One short burst in the first run, while the stack was still warming up; the 1,000-document run at
the same rate had a p99 of 34 ms.

**Before → after:**

| Documents | p50 before | p50 after | Speed-up | Response size before → after |
| ---: | ---: | ---: | ---: | --- |
| 1,000 | 214 ms | 5 ms | ~40× | 456 KiB → 11 KiB |
| 10,000 | 2,289 ms | 6 ms | ~380× | 4.5 MiB → 11 KiB |
| ≥ 32,768 | HTTP 500 | 8–11 ms | — | — |

**What changed in each finding**

- **L1, L2:** the cost is now flat in the number of documents. Capacity went from ≈ 4.7 rps
  (1 k docs) and 0.44 rps (10 k) to **> 100 rps at every size**, the highest rate tested; the
  measured ceiling is now the test, not the endpoint. The polling arithmetic changes accordingly: at
  100 rps, about 1,500 idle tabs or about 200 tabs during extraction, at any dataset size.
- **L3:** fixed. 50 k and 100 k documents answer in about 10 ms; the deepest page costs the same as
  the first (keyset seek, not `OFFSET`).
- **Postgres time is about 1 ms per page** at every size. `total` comes from a `count(*)` that
  is O(N) but stays inside the ~11 ms end-to-end at 100 k. At millions of rows it would move to an
  estimate or a counter.

**Verification**
- New db tests:
  - paging visits every document exactly once, including same-timestamp ties
  - list progress equals the detail view's progress after carry-over and a correction
- API tests for cursor paging, invalid cursors and limit bounds.
- `chaos flushall` pages through the full list (37 → 37 documents, 131 → 131 values).
- Browser: the pager steps 1–25 → 26–37 → back, with the buttons disabled at the ends.

Raw data: [results/b3-list-paged-100k.json](results/b3-list-paged-100k.json) for 100 k, and
[results/b3-paged.log](results/b3-paged.log) for 100–50 k. That run's JSON wasn't written: its 100 k
step hit a client-side `ECONNRESET` on a stale keep-alive connection after the long seeding pause.
No container restarted and nothing was logged, and a fresh process re-ran 100 k cleanly.

## Incidental measurements

- **Upload rate:** 60–72 uploads/s sustained while filling backlogs (32 concurrent clients, fixture
  PDFs, API limited to 1 CPU), with 0 errors over 6,809 uploads. That is a lower bound, since the
  client was the limiter. B1 in the plan finds the real knee.
- **Prisma's pool is 9 connections** in the API container (`2 × physical cores + 1` of the host,
  since Prisma ignores the container's CPU limit). It isn't set explicitly. Plan item B4.

## Findings ranked

| # | Severity | Finding | Fix | Effort |
| --- | --- | --- | --- | --- |
| L3 | ~~High~~ **Fixed** | List endpoint fails (500) above 32,767 documents | Pagination + SQL aggregation (done; 100 k docs → 11 ms) | done |
| L1/L2 | ~~High~~ **Fixed** | List costs ~0.22 ms API CPU per document; ~9 polling tabs saturate the API at 1 k docs, 1 tab at 10 k; saturation slows every endpoint | Same fix (done; > 100 rps at any size). A conditional 304 poll is no longer needed | done |
| R1 | Medium | Re-dispatch after a Redis loss is capped at 20 runs/s plus a 30 s wait: 64 % of fleet capacity in B9.2-B; ~42 min for 50 k | Drain mode / batch scaled to fleet / empty-queue detection | ~1 h |
| P1 | Low | Prisma pool size implicit (host-core dependent) | Set `connection_limit` per deployable | 10 min |
| ✓ | — | Extraction scales linearly to 128 slots (49 docs/s); no infrastructure bottleneck; capacity is set by the LLM quota | Size workers from the quota; add a rate limiter before scaling out | — |
| ✓ | — | FLUSHALL under load: 0 lost, 0 duplicated, 0 wasted LLM calls, no throughput dip | — | — |

## Reproduce

```sh
COMPOSE_PROJECT_NAME=docflow-bench WEB_PORT=8090 \
  docker compose -f docker-compose.yml -f docker-compose.bench.yml up -d --build --wait
node scripts/bench/b5-scaling.mjs            # ~20 min, writes results/b5-scaling.json
node scripts/bench/b92-flushall.mjs          # ~7 min,  writes results/b92-flushall.json
node scripts/bench/b3-list.mjs               # ~10 min, writes results/b3-list.json
COMPOSE_PROJECT_NAME=docflow-bench docker compose -f docker-compose.yml -f docker-compose.bench.yml down -v
```

The bench project is separate from the normal stack (its own containers, volumes and port 8090).
The scripts refuse to reset the normal stack's data.
