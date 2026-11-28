import { hostname } from 'node:os';
import { z } from 'zod';

const Env = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().optional(),
  /** `fake` swaps Gemini for the bench provider (load and fault testing only; see docs/EVALUATION-PLAN.md). */
  LLM_PROVIDER: z.enum(['gemini', 'fake']).default('gemini'),
  FAKE_LLM_MEDIAN_MS: z.coerce.number().int().nonnegative().default(2300),
  FAKE_LLM_P99_MS: z.coerce.number().int().nonnegative().default(6000),
  FAKE_LLM_ERROR_RATE: z.coerce.number().min(0).max(1).default(0),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(90_000),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
  LEASE_MS: z.coerce.number().int().positive().default(60_000),
  HEARTBEAT_MS: z.coerce.number().int().positive().default(15_000),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
  DISPATCH_AFTER_MS: z.coerce.number().int().positive().default(30_000),
  SHUTDOWN_GRACE_MS: z.coerce.number().int().positive().default(20_000),
  LOG_LEVEL: z.string().default('info'),
  /** Touched after every reconcile round; the container health check reads its age. */
  HEALTH_FILE: z.string().default('/tmp/worker-alive'),
});

export type WorkerConfig = z.infer<typeof Env> & { workerId: string };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const parsed = Env.parse(env);
  if (parsed.HEARTBEAT_MS * 2 > parsed.LEASE_MS) {
    throw new Error('HEARTBEAT_MS must be at most half of LEASE_MS so a lease survives one missed beat');
  }
  return { ...parsed, workerId: `${hostname()}:${process.pid}` };
}
