#!/usr/bin/env node
/**
 * B5 — extraction throughput vs worker slots (replicas × concurrency), fitted to the Universal
 * Scalability Law. Bench LLM latency: log-normal, median 2.3 s, p99 6 s (Gemini-like).
 *
 * For each configuration: reset data, stop workers, pre-queue a backlog sized to ~45 s of work,
 * start R workers with concurrency C, wait for the backlog to drain, then read timings from
 * Postgres (the system of record): throughput over the steady middle 10 %–90 % of completions,
 * per-run service time, attempts, and the invariant check.
 *
 *   node scripts/bench/b5-scaling.mjs            # default grid
 *   node scripts/bench/b5-scaling.mjs 1x1 4x16   # selected RxC configs
 */
import {
  checkInvariants,
  compose,
  hostInfo,
  resetData,
  runCounts,
  saveResult,
  sleep,
  sql,
  uploadMany,
  waitReady,
} from './lib.mjs';

const GRID = ['1x1', '1x2', '1x4', '1x8', '1x16', '2x8', '4x8', '8x8', '8x16'];
const configs = (process.argv.slice(2).length ? process.argv.slice(2) : GRID).map((s) => {
  const [r, c] = s.split('x').map(Number);
  return { replicas: r, concurrency: c, slots: r * c };
});
const MEAN_S = 2.55; // log-normal mean of the bench LLM (median 2.3 s, p99 6 s) + ~50 ms of local work

const results = [];
for (const cfg of configs) {
  const n = Math.max(40, Math.min(3000, Math.round((cfg.slots * 45) / MEAN_S)));
  process.stdout.write(`▶ ${cfg.replicas}x${cfg.concurrency} (${cfg.slots} slots), backlog ${n} … `);

  compose('stop worker');
  resetData();
  const tUp = Date.now();
  await uploadMany(n, 32);
  const uploadS = (Date.now() - tUp) / 1000;

  compose(`up -d --no-deps --scale worker=${cfg.replicas} worker`, {
    WORKER_CONCURRENCY: String(cfg.concurrency),
  });
  const deadline = Date.now() + 15 * 60_000;
  while (Date.now() < deadline) {
    const c = runCounts();
    if (c.succeeded + c.failed >= n) break;
    await sleep(1000);
  }

  // Timings straight from the ledger. Throughput over the middle 80 % of completions excludes
  // container start-up and the tail where fewer runs remain than slots.
  const [row] = sql(`
    WITH f AS (
      SELECT finished_at, started_at, attempt,
             row_number() OVER (ORDER BY finished_at) AS k, count(*) OVER () AS n
        FROM extraction_runs WHERE status = 'succeeded')
    SELECT
      (SELECT extract(epoch FROM max(finished_at) - min(finished_at)) FROM f
        WHERE k BETWEEN ceil(0.1 * n) AND floor(0.9 * n)) AS window_s,
      (SELECT count(*) FROM f WHERE k BETWEEN ceil(0.1 * n) AND floor(0.9 * n)) AS window_n,
      (SELECT avg(extract(epoch FROM finished_at - started_at)) FROM f) AS mean_service_s,
      (SELECT percentile_cont(0.99) WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - started_at)) FROM f) AS p99_service_s,
      (SELECT extract(epoch FROM max(finished_at) - min(started_at)) FROM f) AS makespan_s,
      (SELECT avg(attempt) FROM f) AS mean_attempts,
      (SELECT count(*) FROM f) AS succeeded`);
  const [windowS, windowN, meanServiceS, p99ServiceS, makespanS, meanAttempts, succeeded] = row.map(Number);
  const throughput = (windowN - 1) / windowS;
  const counts = runCounts();
  const violations = checkInvariants();
  const r = {
    ...cfg,
    backlog: n,
    uploadS: +uploadS.toFixed(1),
    uploadRate: +(n / uploadS).toFixed(1),
    throughputPerS: +throughput.toFixed(2),
    ideal: +(cfg.slots / meanServiceS).toFixed(2),
    efficiency: +((throughput * meanServiceS) / cfg.slots).toFixed(3),
    meanServiceS: +meanServiceS.toFixed(3),
    p99ServiceS: +p99ServiceS.toFixed(3),
    makespanS: +makespanS.toFixed(1),
    meanAttempts: +meanAttempts.toFixed(3),
    succeeded,
    failed: counts.failed,
    // Little's law in the steady window: busy slots L = X · S must not exceed the slot count.
    littleL: +(throughput * meanServiceS).toFixed(2),
    invariantViolations: violations.length,
  };
  results.push(r);
  console.log(
    `X=${r.throughputPerS}/s (ideal ${r.ideal}), eff ${r.efficiency}, S=${r.meanServiceS}s, L=${r.littleL}, violations ${r.invariantViolations}`,
  );
  if (violations.length) console.log(violations.slice(0, 5));
}

// USL fit: X(N) = λN / (1 + σ(N−1) + κN(N−1)). λ from the 1-slot run; σ, κ by least squares on
// the linearised form  N/C(N) − 1 = σ(N−1) + κN(N−1), where C(N) = X(N)/λ.
function fitUsl(rows) {
  const base = rows.find((r) => r.slots === 1);
  if (!base) return null;
  const lambda = base.throughputPerS;
  const pts = rows
    .filter((r) => r.slots > 1)
    .map((r) => ({ n: r.slots, y: r.slots / (r.throughputPerS / lambda) - 1 }));
  let a = 0,
    b = 0,
    c = 0,
    d = 0,
    e = 0; // normal equations for y = σ·u + κ·v, u = n−1, v = n(n−1)
  for (const { n, y } of pts) {
    const u = n - 1,
      v = n * (n - 1);
    a += u * u;
    b += u * v;
    c += v * v;
    d += u * y;
    e += v * y;
  }
  const det = a * c - b * b;
  if (!det) return { lambda, sigma: NaN, kappa: NaN };
  const sigma = (d * c - b * e) / det;
  const kappa = (a * e - b * d) / det;
  const nStar = kappa > 0 ? Math.sqrt((1 - sigma) / kappa) : Infinity;
  return {
    lambda: +lambda.toFixed(3),
    sigma: +sigma.toFixed(5),
    kappa: +kappa.toExponential(3),
    peakSlots: Number.isFinite(nStar) ? Math.round(nStar) : 'none (κ ≤ 0)',
  };
}

const usl = fitUsl(results);
console.log('\nUSL fit:', usl);
saveResult('b5-scaling', { host: hostInfo(), llm: { medianMs: 2300, p99Ms: 6000 }, results, usl });
compose('up -d --no-deps --scale worker=2 worker', { WORKER_CONCURRENCY: '2' });
