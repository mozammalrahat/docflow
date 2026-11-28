import Fastify from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { Prisma } from '@app/db';
import { installErrorHandler } from '../src/errors.js';

const app = Fastify();
installErrorHandler(app);
let toThrow: unknown;
app.get('/boom', () => {
  throw toThrow;
});
afterAll(() => app.close());

const known = (code: string) =>
  new Prisma.PrismaClientKnownRequestError(`prisma ${code}`, { code, clientVersion: 'test' });

describe('error handler', () => {
  it.each([
    ['server unreachable', new Prisma.PrismaClientInitializationError("Can't reach database server", 'test')],
    ['pool timeout', known('P2024')],
    ['connection closed', known('P1017')],
  ])('maps a database outage (%s) to a retryable 503', async (_name, err) => {
    toThrow = err;
    const res = await app.inject({ url: '/boom' });
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.json()).toMatchObject({ error: { code: 'DATABASE_UNAVAILABLE' } });
  });

  it('keeps other database errors as 500 without leaking details', async () => {
    toThrow = known('P2003');
    const res = await app.inject({ url: '/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } });
  });
});
