import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDocType } from '@app/core';
import { createDb, type Db } from './client.js';
import { createDocument } from './documents.js';

interface ManifestEntry {
  id: string;
  type: string;
  title: string;
  versions: { version: number; file: string }[];
}

export interface SeedResult {
  created: string[];
  skipped: string[];
}

/**
 * Seeds VERSION 1 of each fixture document (v2 of the invoice is left for re-extraction demos).
 * Idempotent: a document that already exists is left alone, so `docker compose up` can run it on
 * every start. Seeded runs are `queued`; the worker's reconciler dispatches them.
 */
export async function seedFixtures(db: Db, fixturesDir: string): Promise<SeedResult> {
  const manifest = JSON.parse(
    await readFile(resolve(fixturesDir, 'documents.json'), 'utf8'),
  ) as ManifestEntry[];
  const result: SeedResult = { created: [], skipped: [] };

  for (const entry of manifest) {
    if (!isDocType(entry.type)) throw new Error(`Unknown document type in manifest: ${entry.type}`);
    if (await db.document.findUnique({ where: { id: entry.id }, select: { id: true } })) {
      result.skipped.push(entry.id);
      continue;
    }
    const v1 = entry.versions.find((v) => v.version === 1);
    if (!v1) throw new Error(`Manifest entry ${entry.id} has no version 1`);
    const bytes = await readFile(resolve(fixturesDir, v1.file));
    await createDocument(db, {
      id: entry.id,
      type: entry.type,
      title: entry.title,
      file: { bytes, fileName: v1.file.split('/').pop() ?? null },
    });
    result.created.push(entry.id);
  }
  return result;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dir = process.env.FIXTURES_DIR ?? fileURLToPath(new URL('../../../fixtures', import.meta.url));
  const db = createDb();
  seedFixtures(db, dir)
    .then((r) => {
      process.stdout.write(
        `seed: created [${r.created.join(', ')}], already present [${r.skipped.join(', ')}]\n`,
      );
    })
    .catch((err: unknown) => {
      process.stderr.write(`seed failed: ${String(err)}\n`);
      process.exitCode = 1;
    })
    .finally(() => void db.$disconnect());
}
