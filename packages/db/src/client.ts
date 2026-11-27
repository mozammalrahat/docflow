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
