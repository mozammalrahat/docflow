import { z } from 'zod';
import { createDb } from '@app/db';
import { createExtractionQueue, pingQueue, redisConnection } from '@app/queue';
import { buildApp } from './app.js';
import { createDispatcher } from './dispatcher.js';

const env = z
  .object({
    PORT: z.coerce.number().int().positive().default(3000),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
    LOG_LEVEL: z.string().default('info'),
  })
  .parse(process.env);

const db = createDb({ url: env.DATABASE_URL });
// Producer connection: fail fast instead of buffering commands while Redis is unreachable.
const queue = createExtractionQueue(
  redisConnection(env.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false }),
);

const app = buildApp(
  {
    db,
    dispatch: (runId) => dispatcher(runId),
    redisUp: () => pingQueue(queue),
  },
  { logger: { level: env.LOG_LEVEL } },
);
const dispatcher = createDispatcher(db, queue, app.log);
queue.on('error', (err) => app.log.warn({ err: err.message }, 'redis connection error'));

let closing = false;
const shutdown = async (signal: string) => {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  await app.close(); // stop accepting, finish in-flight requests
  await Promise.allSettled([queue.close(), db.$disconnect()]);
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

app.listen({ port: env.PORT, host: '0.0.0.0' }).catch((err: unknown) => {
  app.log.error(err, 'failed to start');
  process.exit(1);
});
