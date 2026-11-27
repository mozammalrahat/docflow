import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { HealthResponse } from '@app/contracts';
import { ping, type Db } from '@app/db';
import { installErrorHandler } from './errors.js';
import { documentRoutes } from './routes/documents.js';
import { valueRoutes } from './routes/values.js';
import { MAX_UPLOAD_BYTES } from './upload.js';

export interface AppDeps {
  db: Db;
  /**
   * Fire-and-forget: ensure a queue job exists for a run that is ALREADY committed as `queued`.
   * Must never block or throw into the request — if Redis is down the reconciler dispatches later.
   */
  dispatch: (runId: string) => void;
  /** Redis reachability, for readiness reporting only (the API keeps accepting uploads without it). */
  redisUp: () => Promise<boolean>;
}

export interface AppOptions {
  logger?: FastifyServerOptions['logger'];
}

/** Builds the HTTP app without listening, so tests can drive it with `app.inject()`. */
export function buildApp(deps: AppDeps, opts: AppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: opts.logger ?? true,
    bodyLimit: 1024 * 1024,
    requestTimeout: 30_000,
  });
  installErrorHandler(app);
  void app.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES }, throwFileSizeLimit: true });

  /** Liveness: the process is up. Never depends on downstreams (a DB blip must not restart the API). */
  app.get('/healthz', async (): Promise<HealthResponse> => ({ status: 'ok', checks: { process: 'up' } }));

  /**
   * Readiness: Postgres is required (system of record). Redis is reported but optional —
   * uploads and reviews keep working without it and the worker's reconciler catches up.
   */
  app.get('/readyz', async (_req, reply) => {
    const [pg, redis] = await Promise.all([ping(deps.db), deps.redisUp().catch(() => false)]);
    const res: HealthResponse = {
      status: !pg ? 'down' : redis ? 'ok' : 'degraded',
      checks: { postgres: pg ? 'up' : 'down', redis: redis ? 'up' : 'down' },
    };
    return reply.status(pg ? 200 : 503).send(res);
  });

  void app.register(async (scope) => {
    documentRoutes(scope, deps);
    valueRoutes(scope, deps);
  });

  return app;
}
