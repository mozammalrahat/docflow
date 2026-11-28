#!/usr/bin/env node
/**
 * Runs the brief's failure scenarios against the live docker compose stack and asserts outcomes.
 *
 *   docker compose up -d --wait        # with GEMINI_API_KEY in .env
 *   node scripts/chaos.mjs             # all scenarios
 *   node scripts/chaos.mjs reextract kill-worker   # selected scenarios
 *
 * Scenarios: reextract, instant-upload, supersede, kill-worker, redis-down, pg-down, flushall
 */
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = process.env.API_URL ?? 'http://localhost:8080/api';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const pdf = (name) => readFileSync(join(ROOT, 'fixtures/documents', `${name}.pdf`));
const sh = (cmd) => execSync(cmd, { cwd: ROOT, stdio: 'pipe' }).toString().trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function api(path, init) {
  let res;
  // Containers may still be starting right after a restart: retry connection errors briefly.
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch(`${API}${path}`, init);
      if (res.status === 502 && attempt < 60) throw new Error('bad gateway');
      break;
    } catch (err) {
      if (attempt >= 60) throw err;
      await sleep(500);
    }
  }
  const body = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  return { status: res.status, body };
}

async function uploadNew(type, file, title) {
  const form = new FormData();
  form.append('type', type);
  form.append('title', title);
  form.append('file', new Blob([pdf(file)], { type: 'application/pdf' }), `${file}.pdf`);
  return api('/documents', { method: 'POST', body: form });
}

async function uploadVersion(id, file) {
  const form = new FormData();
  form.append('file', new Blob([pdf(file)], { type: 'application/pdf' }), `${file}.pdf`);
  return api(`/documents/${id}/versions`, { method: 'POST', body: form });
}

const doc = async (id) => (await api(`/documents/${id}`)).body;

/** Every document, following the list's cursor pages. */
async function allDocuments() {
  const out = [];
  let cursor = null;
  do {
    const page = (await api(`/documents?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`))
      .body;
    out.push(...page.documents);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

async function waitFor(id, statuses, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await doc(id);
      if (statuses.includes(last.status)) return last;
    } catch {
      /* API briefly unavailable during restarts */
    }
    await sleep(250);
  }
  throw new Error(`document ${id} did not reach ${statuses} (last: ${last?.status})`);
}

const scenarios = {
  /** Upload the revised invoice: exactly the two changed values need re-review. */
  async reextract() {
    const id = 'doc-invoice-001';
    let d = await waitFor(id, ['extracted']);
    if (d.currentVersionNo !== 1) {
      console.log('   (invoice already has a newer version; skipping)');
      return;
    }
    for (const v of d.version.values.filter((v) => v.reviewState === 'pending')) {
      const r = await api(`/values/${v.id}/review`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'approve' }),
      });
      assert(r.status === 201, `approve ${v.fieldKey} → ${r.status}`);
    }
    const up = await uploadVersion(id, 'invoice-001.v2');
    assert(up.status === 202, `upload v2 → ${up.status}`);
    d = await waitFor(id, ['extracted', 'failed']);
    assert(d.status === 'extracted', `v2 extraction ${d.status}: ${d.version?.run?.errorMessage}`);
    const pending = d.version.values.filter((v) => v.reviewState === 'pending').map((v) => v.fieldKey);
    console.log(
      `   pending after v2: ${pending.join(', ')} | carried over: ${d.version.progress.carriedOver}`,
    );
    assert(
      JSON.stringify(pending) === JSON.stringify(['due_date', 'total_amount']),
      'exactly due_date + total_amount pending',
    );
    assert(d.version.progress.carriedOver === 3, '3 values carried over');
  },

  /** Upload returns before extraction starts. */
  async 'instant-upload'() {
    const t0 = performance.now();
    const r = await uploadNew('lease', 'lease-excerpt-001', 'Instant upload check');
    const ms = Math.round(performance.now() - t0);
    console.log(`   POST /documents → ${r.status} in ${ms} ms (status: ${r.body.status})`);
    assert(r.status === 202 && r.body.status === 'queued', 'accepted as queued');
    assert(ms < 1000, 'responded in under a second');
    await waitFor(r.body.id, ['extracted']);
  },

  /** A new version while the previous one is still extracting supersedes it. */
  async supersede() {
    const r = await uploadNew('invoice', 'invoice-001', 'Supersede check');
    const v2 = await uploadVersion(r.body.id, 'invoice-001.v2');
    console.log(`   v2 accepted → ${v2.status}, superseded runs: ${v2.body.supersededRuns}`);
    const d = await waitFor(r.body.id, ['extracted']);
    const statuses = d.versions.map((v) => `v${v.versionNo}:${v.status}`).join(' ');
    console.log(`   versions: ${statuses}`);
    assert(d.currentVersionNo === 2, 'v2 is current');
    // v1 is superseded if it was still queued/extracting, or succeeded if it was very fast.
    assert(['superseded', 'succeeded'].includes(d.versions[0].status), 'v1 superseded or completed');
  },

  /** Kill every worker mid-extraction; the run completes after restart with no duplicates. */
  async 'kill-worker'() {
    const r = await uploadNew('market_report', 'market-report-excerpt-001', 'Kill worker check');
    await waitFor(r.body.id, ['extracting', 'extracted'], 30_000);
    sh('docker compose kill worker');
    console.log('   killed all workers (SIGKILL) while extracting');
    await sleep(1000);
    sh('docker compose up -d worker');
    const d = await waitFor(r.body.id, ['extracted', 'failed'], 180_000);
    console.log(
      `   after restart: ${d.status}, attempt ${d.version.run.attempt}, values: ${d.version.values.length}`,
    );
    assert(d.status === 'extracted', 'completed after restart');
    assert(d.version.values.length === 6, 'no duplicated values');
  },

  /** Redis down: uploads still accepted; extraction resumes when Redis returns. */
  async 'redis-down'() {
    sh('docker compose stop redis');
    try {
      const ready = await api('/readyz');
      console.log(`   readyz with Redis down: ${ready.status} ${JSON.stringify(ready.body.checks)}`);
      const t0 = performance.now();
      const r = await uploadNew('lease', 'lease-excerpt-001', 'Redis down check');
      console.log(`   upload with Redis down → ${r.status} in ${Math.round(performance.now() - t0)} ms`);
      assert(r.status === 202, 'upload accepted without Redis');
      sh('docker compose start redis');
      const d = await waitFor(r.body.id, ['extracted', 'failed'], 120_000);
      assert(d.status === 'extracted', 'extracted after Redis came back');
      console.log('   extracted after Redis came back');
    } finally {
      sh('docker compose start redis');
    }
  },

  /** Postgres down: writes fail cleanly (nothing half-written), readiness says down, all recovers. */
  async 'pg-down'() {
    const before = (await allDocuments()).length;
    sh('docker compose stop postgres');
    try {
      const ready = await api('/readyz');
      console.log(`   readyz with Postgres down: ${ready.status} ${JSON.stringify(ready.body.checks)}`);
      assert(ready.status === 503 && ready.body.status === 'down', 'readiness reports down');
      const live = await api('/healthz');
      assert(live.status === 200, 'liveness stays up (no restart storm)');
      const up = await uploadNew('lease', 'lease-excerpt-001', 'Postgres down check');
      console.log(`   upload with Postgres down → ${up.status} ${up.body?.error?.code ?? ''}`);
      assert(
        up.status === 503 && up.body?.error?.code === 'DATABASE_UNAVAILABLE',
        'upload refused with a retryable 503 while the system of record is down',
      );
    } finally {
      sh('docker compose start postgres');
    }
    // Prisma reconnects on its own; wait for readiness rather than restarting anything.
    for (let i = 0; i < 60 && (await api('/readyz')).status !== 200; i++) await sleep(500);
    const after = (await allDocuments()).length;
    assert(after === before, `nothing was half-written (${before} → ${after} documents)`);
    const r = await uploadNew('lease', 'lease-excerpt-001', 'Postgres recovered check');
    assert(r.status === 202, 'uploads accepted again');
    const d = await waitFor(r.body.id, ['extracted', 'failed'], 120_000);
    console.log(`   after Postgres returned: documents ${before} → ${after}, new upload ${d.status}`);
    assert(d.status === 'extracted', 'extraction works again without restarting api or workers');
  },

  /** FLUSHALL + full restart loses nothing. */
  async flushall() {
    const before = await allDocuments();
    const count = async () => {
      let n = 0;
      for (const d of await allDocuments()) n += (await doc(d.id)).version?.values.length ?? 0;
      return n;
    };
    const valuesBefore = await count();
    sh('docker compose exec -T redis redis-cli FLUSHALL');
    sh('docker compose restart');
    sh('docker compose up -d --wait');
    const after = await allDocuments();
    for (const d of after) await waitFor(d.id, ['extracted', 'failed']);
    const valuesAfter = await count();
    console.log(`   documents ${before.length} → ${after.length}, values ${valuesBefore} → ${valuesAfter}`);
    assert(after.length === before.length && valuesAfter === valuesBefore, 'nothing lost or duplicated');
  },
};

const selected = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(scenarios);
let failed = 0;
for (const name of selected) {
  const fn = scenarios[name];
  if (!fn) throw new Error(`unknown scenario ${name}; choose from ${Object.keys(scenarios).join(', ')}`);
  console.log(`▶ ${name}`);
  try {
    await fn();
    console.log(`✔ ${name}\n`);
  } catch (err) {
    failed++;
    console.log(`✘ ${name}: ${err.message}\n`);
  }
}
process.exit(failed ? 1 : 0);
