const base = process.env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app';
const sep = base.includes('?') ? '&' : '?';

/** Separate schema + Redis DB index so this suite never collides with other packages' suites. */
export const TEST_DATABASE_URL = `${base}${sep}schema=worker_it`;
export const TEST_REDIS_URL = `${(process.env.REDIS_URL ?? 'redis://localhost:6379').replace(/\/\d+$/, '')}/1`;
