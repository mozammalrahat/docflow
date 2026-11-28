#!/usr/bin/env node
/**
 * B9.2 — FLUSHALL with a 1 000-run backlog. Two variants:
 *
 *  A "under load":   8 slots (2 workers × 4) are draining the backlog; FLUSHALL at t = 30 s.
 *                    In-flight runs finish (commit is fenced in Postgres, not Redis); every queued
 *                    job is gone; the reconciler rebuilds the queue from Postgres.
 *  B "relay-bound":  workers stopped, backlog dispatched, FLUSHALL, then 64 slots (4 × 16) start.
 *                    Workers could do ~25 runs/s but the reconciler re-dispatches at most 200 runs
 *                    per 10 s round (20/s), so the RELAY becomes the bottleneck.
 *
 * Samples run states every second from Postgres, records lost/duplicated/stuck (must be 0) and
 * compares recovery with the configured bounds.
 *
 *   node scripts/bench/b92-flushall.mjs [A|B]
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
} from './lib.mjs';

const BACKLOG = 1000;

async function sample(timeline, t0) {
  const c = runCounts();
  const dispatchedRecently = Number(
    sql(
      `SELECT count(*) FROM extraction_runs WHERE status = 'queued' AND last_dispatched_at > now() - interval '30 seconds'`,
    )[0][0],
  );
  const redisWaiting = Number(compose('exec -T redis redis-cli LLEN bull:extraction:wait') || 0);
  timeline.push({ t: +((Date.now() - t0) / 1000).toFixed(1), ...c, dispatchedRecently, redisWaiting });
  return c;
}

async function variantA() {
  compose('stop worker');
  resetData();
  await uploadMany(BACKLOG, 32);
  compose('up -d --no-deps --scale worker=2 worker', { WORKER_CONCURRENCY: '4' });
  const t0 = Date.now();
  const timeline = [];
  let flushedAt = null;
  while (Date.now() - t0 < 20 * 60_000) {
    const c = await sample(timeline, t0);
    if (flushedAt === null && Date.now() - t0 >= 30_000) {
      compose('exec -T redis redis-cli FLUSHALL');
      flushedAt = (Date.now() - t0) / 1000;
      console.log(
        `   FLUSHALL at t=${flushedAt.toFixed(1)} s with ${c.succeeded} done, ${c.extracting} in flight, ${c.queued} queued`,
      );
    }
    if (c.succeeded + c.failed >= BACKLOG) break;
    await sleep(1000);
  }
  return summarise('A', timeline, flushedAt, 8);
}

async function variantB() {
  compose('stop worker');
  resetData();
  await uploadMany(BACKLOG, 32);
  compose('exec -T redis redis-cli FLUSHALL');
  const flushedAt = 0;
  const t0 = Date.now();
  compose('up -d --no-deps --scale worker=4 worker', { WORKER_CONCURRENCY: '16' });
  const timeline = [];
  while (Date.now() - t0 < 20 * 60_000) {
    const c = await sample(timeline, t0);
    if (c.succeeded + c.failed >= BACKLOG) break;
    await sleep(1000);
  }
  return summarise('B', timeline, flushedAt, 64);
}

function summarise(variant, timeline, flushedAt, slots) {
  const last = timeline.at(-1);
  // Throughput before and after the flush, from the sampled timeline.
  const rate = (from, to) => {
    const a = timeline.find((p) => p.t >= from);
    const b = [...timeline].reverse().find((p) => p.t <= to);
    return a && b && b.t > a.t ? +((b.succeeded - a.succeeded) / (b.t - a.t)).toFixed(2) : null;
  };
  // Longest stretch after the flush with no completions (the visible "outage").
  let longestStall = 0,
    stallStart = null;
  for (let i = 1; i < timeline.length; i++) {
    if (timeline[i].t < flushedAt) continue;
    if (
      timeline[i].succeeded === timeline[i - 1].succeeded &&
      timeline[i].succeeded + timeline[i].failed < BACKLOG
    ) {
      stallStart ??= timeline[i - 1].t;
      longestStall = Math.max(longestStall, timeline[i].t - stallStart);
    } else stallStart = null;
  }
  const [dupValues] = sql(
    `SELECT count(*) FROM (SELECT 1 FROM extracted_values GROUP BY version_id, field_key HAVING count(*) > 1) d`,
  )[0];
  const [llmCalls, runsWithExtraCalls] = sql(
    `SELECT count(*), count(DISTINCT run_id) FILTER (WHERE attempt > 1) FROM llm_calls`,
  )[0].map(Number);
  const [maxAttempt] = sql(`SELECT max(attempt) FROM extraction_runs`)[0].map(Number);
  const violations = checkInvariants();
  const out = {
    variant,
    slots,
    backlog: BACKLOG,
    flushedAtS: flushedAt,
    completedS: last.t,
    succeeded: last.succeeded,
    failed: last.failed,
    lost: BACKLOG - last.succeeded - last.failed,
    duplicateValueGroups: Number(dupValues),
    llmCalls,
    wastedLlmCalls: llmCalls - last.succeeded,
    runsNeedingASecondAttempt: runsWithExtraCalls,
    maxAttempt,
    throughputBeforeFlush: variant === 'A' ? rate(5, flushedAt) : null,
    throughputAfterFlush: rate(flushedAt + 1, last.t),
    longestStallAfterFlushS: +longestStall.toFixed(1),
    invariantViolations: violations.length,
    timeline,
  };
  console.log(
    `   ${variant}: done in ${out.completedS}s, lost ${out.lost}, dup ${out.duplicateValueGroups}, failed ${out.failed}, ` +
      `X before ${out.throughputBeforeFlush}/s after ${out.throughputAfterFlush}/s, stall ${out.longestStallAfterFlushS}s, ` +
      `LLM calls ${llmCalls} (wasted ${out.wastedLlmCalls}), violations ${violations.length}`,
  );
  if (violations.length) console.log(violations.slice(0, 5));
  return out;
}

const which = process.argv[2] ? [process.argv[2]] : ['A', 'B'];
const results = [];
for (const v of which) {
  console.log(`▶ variant ${v}`);
  results.push(v === 'A' ? await variantA() : await variantB());
}
saveResult('b92-flushall', { host: hostInfo(), results });
compose('up -d --no-deps --scale worker=2 worker', { WORKER_CONCURRENCY: '2' });
