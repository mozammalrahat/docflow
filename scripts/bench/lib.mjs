/**
 * Shared helpers for the benchmark slice (docs/EVALUATION-PLAN.md §5).
 * Everything runs against a SEPARATE compose project (docflow-bench) on WEB_PORT 8090, so the
 * normal stack and its data are never touched.
 */
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
export const PROJECT = process.env.BENCH_PROJECT ?? 'docflow-bench';
export const WEB_PORT = process.env.BENCH_WEB_PORT ?? '8090';
export const API = `http://localhost:${WEB_PORT}/api`;
const FILES = '-f docker-compose.yml -f docker-compose.bench.yml';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => performance.now();

/** Run `docker compose …` for the bench project. */
export function compose(args, env = {}) {
  return execSync(`docker compose ${FILES} ${args}`, {
    cwd: ROOT,
    stdio: 'pipe',
    env: { ...process.env, COMPOSE_PROJECT_NAME: PROJECT, WEB_PORT, ...env },
    maxBuffer: 64 * 1024 * 1024,
  })
    .toString()
    .trim();
}

/** SQL via psql inside the bench Postgres; returns rows as arrays of strings. */
export function sql(query) {
  const out = execSync(
    `docker compose ${FILES} exec -T postgres psql -U app -d app -tA -F "\t" -v ON_ERROR_STOP=1`,
    {
      cwd: ROOT,
      input: query,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, COMPOSE_PROJECT_NAME: PROJECT, WEB_PORT },
      maxBuffer: 64 * 1024 * 1024,
    },
  ).toString();
  return out
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => l.split('\t'));
}
export const scalar = (query) => sql(query)[0]?.[0];

export function checkInvariants() {
  const rows = sql(readFileSync(join(ROOT, 'scripts/bench/invariants.sql'), 'utf8'));
  return rows.map(([violation, subject, detail]) => ({ violation, subject, detail }));
}

/** Remove all application data in the bench project (never the normal stack). */
export function resetData() {
  if (PROJECT === 'lomi-extraction') throw new Error('refusing to reset the normal stack');
  sql(`TRUNCATE value_reviews, extracted_values, llm_calls, extraction_runs, document_files,
         document_versions, documents CASCADE;`);
  compose('exec -T redis redis-cli FLUSHALL');
}

export const pdf = (name) => readFileSync(join(ROOT, 'fixtures/documents', `${name}.pdf`));
const FIXTURES = [
  ['invoice', 'invoice-001'],
  ['lease', 'lease-excerpt-001'],
  ['market_report', 'market-report-excerpt-001'],
];

export async function upload(i) {
  const [type, file] = FIXTURES[i % FIXTURES.length];
  const form = new FormData();
  form.append('type', type);
  form.append('title', `bench ${i}`);
  form.append('file', new Blob([pdf(file)], { type: 'application/pdf' }), `${file}.pdf`);
  const res = await fetch(`${API}/documents`, { method: 'POST', body: form });
  if (res.status !== 202) throw new Error(`upload ${i} → ${res.status} ${await res.text()}`);
  return (await res.json()).id;
}

/** Upload n documents with bounded client concurrency. */
export async function uploadMany(n, concurrency = 16) {
  let next = 0;
  const ids = [];
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < n) ids.push(await upload(next++));
    }),
  );
  return ids;
}

export async function waitReady(timeoutMs = 180_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(`${API}/readyz`);
      if (r.status === 200 && (await r.json()).status === 'ok') return;
    } catch {
      /* starting */
    }
    await sleep(500);
  }
  throw new Error('bench stack not ready');
}

/** Run counts by status. */
export function runCounts() {
  const c = { queued: 0, extracting: 0, succeeded: 0, failed: 0, superseded: 0 };
  for (const [s, n] of sql('SELECT status, count(*) FROM extraction_runs GROUP BY status')) c[s] = Number(n);
  return c;
}

export function quantiles(xs, qs = [0.5, 0.9, 0.95, 0.99, 0.999]) {
  const s = [...xs].sort((a, b) => a - b);
  const out = {};
  for (const q of qs)
    out[`p${String(q * 100).replace('.', '_')}`] = s.length
      ? s[Math.min(s.length - 1, Math.floor(q * s.length))]
      : NaN;
  out.max = s.at(-1);
  out.mean = s.reduce((a, b) => a + b, 0) / (s.length || 1);
  out.n = s.length;
  return out;
}

/**
 * Open-model load: requests START at a constant rate regardless of how slow responses are, and
 * latency is measured from the SCHEDULED start, so a slow server can't hide its queueing delay
 * (no coordinated omission).
 */
export async function openLoad({ url, rate, durationS, timeoutMs = 30_000 }) {
  const lat = [];
  let errors = 0;
  let bytes = 0;
  const total = Math.round(rate * durationS);
  const t0 = now();
  const inflight = [];
  for (let i = 0; i < total; i++) {
    const scheduled = t0 + (i * 1000) / rate;
    const wait = scheduled - now();
    if (wait > 0) await sleep(wait);
    inflight.push(
      fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
        .then(async (r) => {
          const body = await r.arrayBuffer();
          bytes += body.byteLength;
          if (r.status !== 200) errors++;
          lat.push(now() - scheduled);
        })
        .catch(() => {
          errors++;
          lat.push(now() - scheduled);
        }),
    );
  }
  await Promise.all(inflight);
  return {
    rate,
    durationS,
    requests: total,
    errors,
    meanBytes: Math.round(bytes / Math.max(1, total - errors)),
    latencyMs: quantiles(lat),
  };
}

export function saveResult(name, data) {
  const dir = join(ROOT, 'docs/bench/results');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(data, null, 2));
}

export function hostInfo() {
  const info = execSync(
    'docker info --format "{{.NCPU}} {{.MemTotal}} {{.ServerVersion}} {{.OperatingSystem}}"',
  )
    .toString()
    .trim()
    .split(' ');
  return {
    dockerCpus: Number(info[0]),
    dockerMemGiB: +(Number(info[1]) / 2 ** 30).toFixed(1),
    dockerVersion: info[2],
    os: info.slice(3).join(' '),
  };
}
