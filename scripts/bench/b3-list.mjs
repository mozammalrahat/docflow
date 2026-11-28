#!/usr/bin/env node
/**
 * B3 — GET /documents (the review list) vs dataset size.
 *
 * Seeds N extracted documents straight into Postgres (5 values each, mixed review states), then
 * measures: (1) unloaded latency — sequential requests, (2) open-model load at the rate the UI's
 * polling would generate (each open list tab polls every 15 s idle, every 2 s while anything is
 * extracting), and (3) server-side query time from pg_stat_statements, response size, API memory.
 *
 *   node scripts/bench/b3-list.mjs [sizes…]    # default 100 1000 10000 50000
 *
 * Env: LIST_PATH (default /documents — the whole list before pagination, the first page after),
 *      DEEP=1 also measures the LAST page via its keyset cursor, BENCH_NAME names the result file,
 *      RATES=1,4,10 overrides the open-model rates.
 */
import { API, compose, hostInfo, openLoad, quantiles, resetData, saveResult, sleep, sql } from './lib.mjs';

const SIZES = process.argv.slice(2).length ? process.argv.slice(2).map(Number) : [100, 1000, 10000, 50000];
// Polling rates to test (requests/s). 1 rps ≈ 15 idle tabs, or 2 tabs while something extracts.
const RATES = (process.env.RATES ?? '1,4,10').split(',').map(Number);
const PATH = process.env.LIST_PATH ?? '/documents';
const NAME = process.env.BENCH_NAME ?? 'b3-list';

/** Cursor for the last page (the deepest keyset seek), built like the API builds it. */
function lastPageCursor(n, pageSize = 25) {
  const [[at, id]] = sql(`SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), id
      FROM documents ORDER BY created_at DESC, id DESC OFFSET ${Math.max(0, n - pageSize - 1)} LIMIT 1`);
  return Buffer.from(JSON.stringify([at, id])).toString('base64url');
}

function seed(n) {
  resetData();
  sql(`
    INSERT INTO documents (id, type, title, created_at, updated_at)
    SELECT 'bench-' || g, (ARRAY['invoice','lease','market_report'])[1 + g % 3]::"DocType",
           'Bench document ' || g, now() - make_interval(secs => g), now()
      FROM generate_series(1, ${n}) g;
    INSERT INTO document_versions (id, document_id, version_no, file_sha256, file_name, parsed_text, parser_version, page_count)
    SELECT gen_random_uuid(), 'bench-' || g, 1, md5(g::text), 'bench.pdf', repeat('Lorem ipsum dolor sit amet. ', 60), 'bench', 1
      FROM generate_series(1, ${n}) g;
    UPDATE documents d SET current_version_id = v.id FROM document_versions v WHERE v.document_id = d.id;
    INSERT INTO extraction_runs (id, version_id, status, attempt, max_attempts, model, started_at, finished_at)
    SELECT gen_random_uuid(), v.id, 'succeeded', 1, 3, 'bench-seed', now(), now() FROM document_versions v;
    INSERT INTO extracted_values (id, version_id, run_id, field_key, field_type, position, raw_value, normalized_value,
                                  evidence, evidence_start, evidence_end, is_gap, consistency, change_kind, review_state)
    SELECT gen_random_uuid(), r.version_id, r.id, 'field_' || p, 'string', p, 'value ' || p, 'value ' || p,
           'Evidence quote for field ' || p, p * 30, p * 30 + 25, false, 'ok', 'initial',
           (ARRAY['pending','approved','corrected'])[1 + abs(hashtext(r.id::text || p)) % 3]::"ReviewState"
      FROM extraction_runs r CROSS JOIN generate_series(0, 4) p;
    VACUUM ANALYZE;`);
  return Number(sql('SELECT count(*) FROM documents')[0][0]);
}

/** Resident memory of the API container's main process, read from /proc (MiB). */
function apiRssMiB() {
  try {
    const kb = compose(`exec -T api sh -c "grep VmRSS /proc/1/status | tr -s ' ' | cut -d' ' -f2"`);
    return Math.round(Number(kb) / 1024);
  } catch {
    return null;
  }
}

async function sequential(samples, path = PATH) {
  const lat = [];
  let bytes = 0;
  for (let i = 0; i < samples; i++) {
    const t = performance.now();
    const r = await fetch(`${API}${path}`);
    if (r.status !== 200) throw new Error(`${path} → ${r.status}`);
    bytes = (await r.arrayBuffer()).byteLength;
    lat.push(performance.now() - t);
  }
  return { latencyMs: quantiles(lat), bytes };
}

const results = [];
for (const n of SIZES) {
  console.log(`▶ ${n} documents`);
  seed(n);
  sql('CREATE EXTENSION IF NOT EXISTS pg_stat_statements; SELECT pg_stat_statements_reset();');
  await fetch(`${API}${PATH}`); // warm-up (JIT, connection pool, PG cache)
  const samples = n >= 50_000 ? 5 : n >= 10_000 ? 10 : 30;
  const seq = await sequential(samples);
  console.log(
    `   unloaded: p50 ${seq.latencyMs.p50.toFixed(0)} ms, p95 ${seq.latencyMs.p95.toFixed(0)} ms, ${(seq.bytes / 1024).toFixed(0)} KiB`,
  );

  let deep = null;
  if (process.env.DEEP) {
    const path = `${PATH}${PATH.includes('?') ? '&' : '?'}cursor=${lastPageCursor(n)}`;
    deep = await sequential(samples, path);
    console.log(
      `   last page: p50 ${deep.latencyMs.p50.toFixed(0)} ms, p95 ${deep.latencyMs.p95.toFixed(0)} ms, ${(deep.bytes / 1024).toFixed(1)} KiB`,
    );
  }

  const load = [];
  for (const rate of RATES) {
    // Skip rates that would obviously exceed capacity by > 5× (they only measure an unbounded queue).
    if (rate * (seq.latencyMs.p50 / 1000) > 5) {
      load.push({ rate, skipped: `capacity ≈ ${(1000 / seq.latencyMs.p50).toFixed(2)} rps` });
      console.log(`   ${rate} rps: skipped (capacity ≈ ${(1000 / seq.latencyMs.p50).toFixed(2)} rps)`);
      continue;
    }
    const r = await openLoad({ url: `${API}${PATH}`, rate, durationS: 20, timeoutMs: 60_000 });
    load.push(r);
    console.log(
      `   ${rate} rps: p50 ${r.latencyMs.p50.toFixed(0)} ms, p95 ${r.latencyMs.p95.toFixed(0)} ms, p99 ${r.latencyMs.p99.toFixed(0)} ms, errors ${r.errors}/${r.requests}`,
    );
    await sleep(2000);
  }

  // Server-side: total DB time per list request (Prisma issues several statements per call).
  const [[calls, dbMs]] = sql(`
    SELECT coalesce(sum(calls), 0), coalesce(sum(total_exec_time), 0)
      FROM pg_stat_statements WHERE query ILIKE '%extracted_values%' OR query ILIKE '%FROM "public"."documents"%'
         OR query ILIKE '%extraction_runs%' OR query ILIKE '%document_versions%'`);
  const requests = samples * (deep ? 2 : 1) + 1 + load.reduce((a, r) => a + (r.requests ?? 0), 0);
  const res = {
    documents: n,
    responseKiB: +(seq.bytes / 1024).toFixed(1),
    unloaded: seq.latencyMs,
    lastPage: deep && { latencyMs: deep.latencyMs, responseKiB: +(deep.bytes / 1024).toFixed(1) },
    load,
    dbMsPerRequest: +(Number(dbMs) / requests).toFixed(1),
    statementsPerRequest: +(Number(calls) / requests).toFixed(1),
    apiRssMiB: apiRssMiB(),
  };
  console.log(
    `   DB time/request ≈ ${res.dbMsPerRequest} ms over ${res.statementsPerRequest} statements; API RSS ${res.apiRssMiB} MiB`,
  );
  results.push(res);
}
saveResult(NAME, { path: PATH, host: hostInfo(), rates: RATES, results });
resetData();
