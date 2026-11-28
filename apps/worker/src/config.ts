import { hostname } from 'node:os';
import { z } from 'zod';

const Env = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().optional(),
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
