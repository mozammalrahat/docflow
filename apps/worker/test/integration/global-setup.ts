import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TEST_DATABASE_URL } from './env.js';

/** Apply migrations into this suite's own Postgres schema, isolated from other packages' suites. */
export default function setup(): void {
  execSync('pnpm exec prisma migrate deploy', {
    cwd: fileURLToPath(new URL('../../../../packages/db', import.meta.url)),
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
    stdio: 'ignore',
  });
}
