import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export type FixtureName =
  'invoice-001' | 'invoice-001.v2' | 'lease-excerpt-001' | 'market-report-excerpt-001';

/** Parsed text of a fixture PDF, exactly as the production parser produces it (kept in sync by extraction tests). */
export function fixtureText(name: FixtureName): string {
  return readFileSync(fileURLToPath(new URL(`./fixtures/${name}.txt`, import.meta.url)), 'utf8');
}
