import { Prisma, PrismaClient } from '../generated/client/index.js';

export { Prisma, PrismaClient };
export type Db = PrismaClient;
export type Tx = Prisma.TransactionClient;

export interface CreateDbOptions {
  url?: string;
  log?: boolean;
}

export function createDb(opts: CreateDbOptions = {}): Db {
  return new PrismaClient({
    ...(opts.url ? { datasourceUrl: opts.url } : {}),
    log: opts.log ? ['warn', 'error'] : ['error'],
  });
}

/** Interactive transaction with explicit bounds, so a stuck transaction can't hold row locks forever. */
export function tx<T>(db: Db, fn: (tx: Tx) => Promise<T>, timeoutMs = 15_000): Promise<T> {
  return db.$transaction(fn, { maxWait: 5_000, timeout: timeoutMs });
}

export function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/**
 * Prisma codes meaning "the database could not be reached or is overloaded", as opposed to a
 * problem with the request: can't reach server (P1001), timed out reaching it (P1002), operation
 * timed out (P1008), server closed the connection (P1017), connection pool timeout (P2024),
 * transaction could not start in time (P2028).
 */
const UNAVAILABLE_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028']);

/** True when an error means Postgres is unavailable right now (worth retrying), not a bad request. */
export function isDatabaseUnavailable(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientInitializationError) return true;
  if (err instanceof Prisma.PrismaClientKnownRequestError) return UNAVAILABLE_CODES.has(err.code);
  if (
    err instanceof Prisma.PrismaClientUnknownRequestError ||
    err instanceof Prisma.PrismaClientRustPanicError
  )
    return /can't reach database|connection (refused|closed|reset)|server has closed/i.test(err.message);
  return false;
}
