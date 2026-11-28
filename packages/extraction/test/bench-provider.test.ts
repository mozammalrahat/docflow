import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  FIELD_CATALOGUE,
  normalizeWithMap,
  planCarryOver,
  validateExtraction,
  type DocType,
} from '@app/core';
import { BenchProvider } from '../src/index.js';

const text = (name: string) =>
  readFileSync(new URL(`../../core/test/fixtures/${name}.txt`, import.meta.url), 'utf8');

const provider = (o: Partial<ConstructorParameters<typeof BenchProvider>[0]> = {}) =>
  new BenchProvider({ medianMs: 1, p99Ms: 1, errorRate: 0, ...o });

async function extract(type: DocType, name: string) {
  const fields = FIELD_CATALOGUE[type];
  const raw = text(name);
  const out = await provider().extract({ text: raw, fields }, async () => {});
  return validateExtraction(fields, out, normalizeWithMap(raw));
}

describe('BenchProvider', () => {
  it.each([
    ['invoice', 'invoice-001', 0],
    ['invoice', 'invoice-001.v2', 0],
    ['lease', 'lease-excerpt-001', 0],
    ['market_report', 'market-report-excerpt-001', 1],
  ] as const)('answers %s %s with verified evidence (%i gaps)', async (type, name, gaps) => {
    const out = await extract(type, name);
    expect(out.filter((f) => f.kind === 'gap')).toHaveLength(gaps);
  });

  it('keeps the brief’s carry-over result: exactly two invoice fields change in v2', async () => {
    const v1 = await extract('invoice', 'invoice-001');
    const v2 = await extract('invoice', 'invoice-001.v2');
    const baseline = v1.map((f, i) => ({
      id: `v${i}`,
      fieldKey: f.fieldKey,
      isGap: f.kind === 'gap',
      normalizedValue: f.kind === 'value' ? f.normalizedValue : null,
      evidence: f.kind === 'value' ? f.evidence : null,
      fieldType: f.fieldType,
      review: { id: `r${i}`, action: 'approve' as const, correctedValue: null, note: null },
    }));
    const plan = planCarryOver(v2, baseline, normalizeWithMap(text('invoice-001.v2')));
    expect(plan.filter((p) => p.changeKind === 'changed').map((p) => p.field.fieldKey)).toEqual([
      'due_date',
      'total_amount',
    ]);
  });

  it('samples latency around the configured median and p99', () => {
    const p = provider({ medianMs: 2300, p99Ms: 6000 });
    const xs = Array.from({ length: 20_000 }, () => p.sampleLatencyMs()).sort((a, b) => a - b);
    const q = (f: number) => xs[Math.floor(f * xs.length)]!;
    expect(q(0.5)).toBeGreaterThan(2100);
    expect(q(0.5)).toBeLessThan(2500);
    expect(q(0.99)).toBeGreaterThan(5000);
    expect(q(0.99)).toBeLessThan(7200);
  });

  it('fails with a retryable rate limit at the configured rate', async () => {
    const p = provider({ errorRate: 1 });
    await expect(
      p.extract({ text: 'x', fields: FIELD_CATALOGUE.invoice }, async () => {}),
    ).rejects.toMatchObject({ code: 'LLM_RATE_LIMITED', retryable: true });
  });
});
