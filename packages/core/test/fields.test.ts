import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DOC_TYPES, FIELD_CATALOGUE, isDocType } from '../src/fields.js';

const fixture = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../fixtures/expected-fields.json', import.meta.url)), 'utf8'),
) as Record<string, unknown>;

describe('field catalogue', () => {
  it('matches fixtures/expected-fields.json exactly', () => {
    expect(FIELD_CATALOGUE).toEqual(fixture);
  });

  it('covers every document type in the fixture', () => {
    expect([...DOC_TYPES].sort()).toEqual(Object.keys(fixture).sort());
  });

  it('guards document types', () => {
    expect(isDocType('invoice')).toBe(true);
    expect(isDocType('receipt')).toBe(false);
    expect(isDocType(undefined)).toBe(false);
  });
});
