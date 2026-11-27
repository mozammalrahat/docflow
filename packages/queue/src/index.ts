import { Queue, type ConnectionOptions, type JobsOptions } from 'bullmq';
import type { Redis, RedisOptions } from 'ioredis';
import { z } from 'zod';

/**
 * Redis carries only a wake-up call. Everything a job needs is read from Postgres by run id,
 * so a lost or duplicated job is recoverable / harmless (see docs/PLAN.md §2.1).
 */
export const EXTRACTION_QUEUE = 'extraction';

export const ExtractionJob = z.object({ runId: z.string().uuid() }).strict();
export type ExtractionJob = z.infer<typeof ExtractionJob>;

export function parseExtractionJob(data: unknown): ExtractionJob {
  return ExtractionJob.parse(data);
}

export type ExtractionQueue = Queue<ExtractionJob, void, 'extract'>;

/** Parse REDIS_URL into ioredis options. `maxRetriesPerRequest: null` is required by BullMQ workers. */
export function redisConnection(url: string, overrides: Partial<RedisOptions> = {}): RedisOptions {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.pathname.length > 1 ? { db: Number(u.pathname.slice(1)) } : {}),
    maxRetriesPerRequest: null,
    ...overrides,
  };
}

export function createExtractionQueue(connection: ConnectionOptions): ExtractionQueue {
  return new Queue<ExtractionJob, void, 'extract'>(EXTRACTION_QUEUE, { connection });
}

export const JOB_OPTIONS: JobsOptions = {
  // Transport-level retries with backoff. The authoritative attempt budget lives in Postgres
  // (it survives FLUSHALL); this just re-delivers the wake-up after a transient failure.
  attempts: 5,
  backoff: { type: 'exponential', delay: 5_000 },
  removeOnComplete: { age: 3_600, count: 1_000 },
  removeOnFail: { age: 86_400 },
};

export type DispatchOutcome = 'added' | 'already-pending';

/**
 * Idempotently ensure there is a pending job for `runId`. The job id IS the run id, so BullMQ
 * dedupes concurrent adds; a finished leftover job with the same id is removed and re-added.
 */
export async function dispatchRun(queue: ExtractionQueue, runId: string): Promise<DispatchOutcome> {
  const existing = await queue.getJob(runId);
  if (existing) {
    const state = await existing.getState();
    if (state === 'waiting' || state === 'active' || state === 'delayed' || state === 'prioritized') {
      return 'already-pending';
    }
    await existing.remove().catch(() => undefined); // may be locked/removed concurrently — add() below dedupes
  }
  await queue.add('extract', { runId }, { ...JOB_OPTIONS, jobId: runId });
  return 'added';
}

/** True when the queue's Redis connection answers PING. */
export async function pingQueue(queue: ExtractionQueue): Promise<boolean> {
  try {
    const client = (await queue.client) as unknown as Redis;
    return (await client.ping()) === 'PONG';
  } catch {
    return false;
  }
}
