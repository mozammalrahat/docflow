import { describe, expect, it } from 'vitest';
import { findNormalized, normalizeText, normalizeWithMap } from '../src/text.js';
import { fixtureText } from './helpers.js';

describe('normalizeText', () => {
  it('collapses whitespace runs and trims', () => {
    expect(normalizeText('  Total Due:      $5,230.29\n\n ')).toBe('Total Due: $5,230.29');
    expect(normalizeText('twenty-four (24)\nmonths')).toBe('twenty-four (24) months');
  });

  it('unifies quote, dash and NBSP glyphs', () => {
    expect(normalizeText('“Tenant” — Dana’s unit')).toBe('"Tenant" - Dana\'s unit');
  });

  it('applies NFKC (ligatures, full-width digits)', () => {
    expect(normalizeText('ﬁle ２４')).toBe('file 24');
  });

  it('is case-sensitive: verbatim means verbatim', () => {
    expect(normalizeText('Total Due')).not.toBe(normalizeText('total due'));
  });
});

describe('normalizeWithMap', () => {
  it('maps every normalised character back to its original index', () => {
    const raw = 'A  b\n“c”';
    const n = normalizeWithMap(raw);
    expect(n.text).toBe('A b "c"');
    expect(n.toRaw).toEqual([0, 1, 3, 4, 5, 6, 7]);
  });

  it('maps expansions (ligatures) to the same original index', () => {
    const n = normalizeWithMap('xﬁy');
    expect(n.text).toBe('xfiy');
    expect(n.toRaw).toEqual([0, 1, 1, 2]);
  });
});

describe('findNormalized', () => {
  const invoice = fixtureText('invoice-001');
  const doc = normalizeWithMap(invoice);

  it('finds an exact quote and returns original offsets', () => {
    const m = findNormalized(doc, 'Total Due: $5,230.29');
    expect(m).not.toBeNull();
    expect(invoice.slice(m!.start, m!.end)).toBe('Total Due: $5,230.29');
    expect(m!.occurrences).toBe(1);
  });

  it('tolerates whitespace differences across line breaks', () => {
    const m = findNormalized(doc, 'A late fee of 1.5% per month applies to balances');
    expect(m).not.toBeNull();
    expect(invoice.slice(m!.start, m!.end)).toBe('A late fee of 1.5% per month\napplies to balances');
  });

  it('rejects paraphrases and altered numbers', () => {
    expect(findNormalized(doc, 'Total due: $5,230.29')).toBeNull();
    expect(findNormalized(doc, 'Total Due: $5230.29')).toBeNull();
    expect(findNormalized(doc, 'Amount Due: $5,230.29')).toBeNull();
  });

  it('counts ambiguous occurrences', () => {
    const v2 = normalizeWithMap(fixtureText('invoice-001.v2'));
    expect(findNormalized(v2, '2025-09-14')!.occurrences).toBe(2);
  });

  it('returns null for empty needles', () => {
    expect(findNormalized(doc, '   ')).toBeNull();
  });
});
