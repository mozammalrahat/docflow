import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  FIELD_CATALOGUE,
  normalizeWithMap,
  validateExtraction,
  type DocType,
  type LlmCandidate,
  type ValidatedField,
} from '@app/core';
import { createDb, type Db } from '../../src/index.js';

// Always a dedicated schema: these tests TRUNCATE everything, so they must never run against the
// schema the local stack uses (the plain DATABASE_URL from the README).
const base = process.env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app';
export const DATABASE_URL = `${base}${base.includes('?') ? '&' : '?'}schema=db_it`;

export function testDb(): Db {
  return createDb({ url: DATABASE_URL });
}

export async function resetDb(db: Db): Promise<void> {
  await db.$executeRawUnsafe(
    `TRUNCATE value_reviews, extracted_values, llm_calls, extraction_runs, document_files,
              document_versions, documents RESTART IDENTITY CASCADE`,
  );
}

const repo = (p: string) => fileURLToPath(new URL(`../../../../${p}`, import.meta.url));

export const pdf = (name: string) => readFileSync(repo(`fixtures/documents/${name}.pdf`));
export const fixtureText = (name: string) =>
  readFileSync(repo(`packages/core/test/fixtures/${name}.txt`), 'utf8');
export const FIXTURES_DIR = repo('fixtures');

export const c = (
  value: string | null,
  evidence: string | null,
  gap_reason: string | null = null,
): LlmCandidate => ({
  value,
  evidence,
  gap_reason,
});

export function validated(type: DocType, text: string, llm: Record<string, LlmCandidate>) {
  const normalized = normalizeWithMap(text);
  const fields: ValidatedField[] = validateExtraction(
    FIELD_CATALOGUE[type],
    new Map(Object.entries(llm)),
    normalized,
  );
  return { fields, text: normalized };
}

export const INVOICE_V1 = {
  invoice_number: c('INV-2025-0847', 'Invoice Number: INV-2025-0847'),
  issue_date: c('2025-09-14', 'Issue Date: 2025-09-14'),
  due_date: c('2025-10-14', 'Due Date: 2025-10-14'),
  vendor_name: c('MERIDIAN OFFICE SUPPLIES LLC', 'MERIDIAN OFFICE SUPPLIES LLC'),
  total_amount: c('5230.29', 'Total Due: $5,230.29'),
};

export const INVOICE_V2 = {
  invoice_number: c('INV-2025-0847', 'Invoice Number: INV-2025-0847'),
  issue_date: c('2025-09-14', 'This revised invoice supersedes the version issued on 2025-09-14'),
  due_date: c('2025-11-13', 'Due Date: 2025-11-13'),
  vendor_name: c('Meridian Office Supplies LLC', 'MERIDIAN OFFICE SUPPLIES LLC'),
  total_amount: c('6126.45', 'Total Due: $6,126.45'),
};

export async function expireLease(db: Db, runId: string): Promise<void> {
  await db.$executeRaw`UPDATE extraction_runs SET lease_expires_at = now() - interval '1 second' WHERE id = ${runId}::uuid`;
}
