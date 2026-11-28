import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATABASE_URL } from './helpers.js';

/** Apply migrations into this suite's own schema (db_it), never the stack's default schema. */
export default function setup(): void {
  execSync('pnpm exec prisma migrate deploy', {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DATABASE_URL },
    stdio: 'ignore',
  });
}
