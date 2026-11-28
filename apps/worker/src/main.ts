import { writeFile } from 'node:fs/promises';
import { Worker } from 'bullmq';
import { pino } from 'pino';
import { createDb } from '@app/db';
import { BenchProvider, GeminiProvider, type LlmProvider } from '@app/extraction';
import { EXTRACTION_QUEUE, createExtractionQueue, parseExtractionJob, redisConnection } from '@app/queue';
import { loadConfig } from './config.js';
import { Lifecycle } from './lifecycle.js';
import { processRun } from './process-run.js';
import { startReconciler } from './reconciler.js';

const config = loadConfig();
const log = pino({ name: 'worker', level: config.LOG_LEVEL });
const lifecycle = new Lifecycle(log, config.SHUTDOWN_GRACE_MS + 5_000);
lifecycle.installSignalHandlers();
process.on('unhandledRejection', (err) => log.error({ err }, 'unhandled rejection'));

const db = createDb({ url: config.DATABASE_URL });
const connection = redisConnection(config.REDIS_URL);
const queue = createExtractionQueue(connection);
queue.on('error', (err) => log.warn({ err: err.message }, 'queue connection error'));

const llm: LlmProvider & { model?: string } =
  config.LLM_PROVIDER === 'fake'
    ? new BenchProvider({
        medianMs: config.FAKE_LLM_MEDIAN_MS,
        p99Ms: config.FAKE_LLM_P99_MS,
        errorRate: config.FAKE_LLM_ERROR_RATE,
      })
    : new GeminiProvider({
        apiKey: config.GEMINI_API_KEY,
        model: config.GEMINI_MODEL,
        timeoutMs: config.LLM_TIMEOUT_MS,
      });
if (config.LLM_PROVIDER === 'fake') log.warn('LLM_PROVIDER=fake: using the bench provider, not Gemini');
else if (!config.GEMINI_API_KEY)
  log.warn('GEMINI_API_KEY is not set: extractions will fail with LLM_NOT_CONFIGURED');

const shutdown = new AbortController();

const worker = new Worker(
  EXTRACTION_QUEUE,
  async (job) => {
    const { runId } = parseExtractionJob(job.data);
    const outcome = await processRun(runId, {
      db,
      llm,
      log,
      workerId: config.workerId,
      leaseMs: config.LEASE_MS,
      heartbeatMs: config.HEARTBEAT_MS,
      shutdown: shutdown.signal,
    });
    // Let BullMQ re-deliver with backoff; the Postgres row already says `queued` + last error.
    if (outcome === 'requeued') throw new Error(`run ${runId} attempt failed; retrying`);
  },
  {
    connection,
    concurrency: config.WORKER_CONCURRENCY,
    lockDuration: config.LEASE_MS,
    stalledInterval: 30_000,
    maxStalledCount: 2,
  },
);
// Redis errors (outage, FLUSHALL mid-job) must never crash the process: Postgres is the truth
// and the reconciler repairs the queue once Redis is reachable again.
worker.on('error', (err) => log.warn({ err: err.message }, 'worker connection error'));
worker.on('failed', (job, err) => log.debug({ jobId: job?.id, err: err.message }, 'job attempt failed'));

// Liveness file for the container health check (docker-compose.yml): touched after every
// reconcile round. Stale for longer than the check allows means the worker is hung.
const touchHealthFile = () =>
  void writeFile(config.HEALTH_FILE, String(Date.now())).catch((err: unknown) =>
    log.warn({ err }, 'could not write health file'),
  );

const reconciler = startReconciler(
  { db, queue, log, dispatchAfterMs: config.DISPATCH_AFTER_MS, batchSize: 200 },
  config.RECONCILE_INTERVAL_MS,
  touchHealthFile,
);

// Closers run in reverse order: stop discovering work, drain/hand back jobs, then disconnect.
lifecycle.onShutdown(() => db.$disconnect());
lifecycle.onShutdown(() => queue.close());
lifecycle.onShutdown(async () => {
  const graceful = worker.close();
  const timer = setTimeout(() => shutdown.abort(), config.SHUTDOWN_GRACE_MS);
  try {
    await graceful;
  } finally {
    clearTimeout(timer);
  }
});
lifecycle.onShutdown(() => reconciler.stop());

log.info(
  { workerId: config.workerId, concurrency: config.WORKER_CONCURRENCY, model: llm.model },
  'worker started',
);
