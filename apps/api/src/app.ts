import Fastify, { type FastifyInstance } from 'fastify';
import type { HealthResponse } from '@app/contracts';

export interface AppOptions {
  logger?: boolean;
}

/** Builds the HTTP app without listening, so tests can drive it with `app.inject()`. */
export function buildApp(opts: AppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? true });

  app.get('/healthz', async (): Promise<HealthResponse> => ({ status: 'ok', checks: { process: 'up' } }));

  return app;
}
