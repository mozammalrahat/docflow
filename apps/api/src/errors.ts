import type { FastifyError, FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import type { ApiError } from '@app/contracts';
import { isDatabaseUnavailable } from '@app/db';

/** An error with an HTTP status and a stable machine-readable code. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const body = (code: string, message: string): ApiError => ({ error: { code, message } });

/** Domain errors from @app/db carry `status` + `code`; everything unknown is a logged 500. */
export function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError | Error, req, reply) => {
    if (err instanceof ZodError) {
      const first = err.issues[0];
      const where = first?.path.length ? `${first.path.join('.')}: ` : '';
      return reply
        .status(400)
        .send(body('INVALID_REQUEST', `${where}${first?.message ?? 'Invalid request'}`));
    }
    const e = err as Partial<{ status: number; statusCode: number; code: string }> & Error;
    const status = e.status ?? e.statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.status(status).send(body(e.code ?? 'BAD_REQUEST', err.message));
    }
    // The system of record is unreachable: nothing was written (every write is one transaction), so
    // tell the client it can safely retry, rather than reporting a server bug.
    if (isDatabaseUnavailable(err)) {
      req.log.warn({ err: err.message }, 'database unavailable');
      return reply
        .status(503)
        .header('retry-after', '5')
        .send(
          body(
            'DATABASE_UNAVAILABLE',
            'The database is unavailable right now; nothing was saved. Try again shortly.',
          ),
        );
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send(body('INTERNAL_ERROR', 'Something went wrong'));
  });

  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send(body('ROUTE_NOT_FOUND', `${req.method} ${req.url} does not exist`)),
  );
}
