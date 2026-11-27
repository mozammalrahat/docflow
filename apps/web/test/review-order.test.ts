import { describe, expect, it } from 'vitest';
import type { ExtractedValue } from '@app/contracts';
import { evidenceSegments, groupValues } from '../src/lib/review-order';
import { displayValue, fieldLabel } from '../src/lib/format';

const value = (o: Partial<ExtractedValue> & { id: string }): ExtractedValue => ({
  fieldKey: o.id,
  fieldType: 'string',
  isGap: false,
  value: 'x',
  rawValue: 'x',
  effectiveValue: 'x',
  evidence: 'xxxxx',
  evidenceStart: null,
  evidenceEnd: null,
  gapReason: null,
  gapDetail: null,
  consistency: 'ok',
  changeKind: 'initial',
  reviewState: 'pending',
  reviewCarried: false,
  latestReview: null,
  reviewHistory: [],
  previous: null,
  ...o,
});

describe('groupValues', () => {
  it('puts changed values first, then other pending, then gaps, then reviewed', () => {
    const g = groupValues([
      value({ id: 'a', changeKind: 'unchanged', reviewState: 'approved', reviewCarried: true }),
      value({ id: 'b' }),
      value({ id: 'c', changeKind: 'changed' }),
      value({ id: 'd', isGap: true }),
      value({ id: 'e', changeKind: 'added' }),
      value({ id: 'f', isGap: true, reviewState: 'approved' }),
    ]);
    expect(g.needsReview.map((v) => v.id)).toEqual(['c', 'e', 'b']);
    expect(g.gaps.map((v) => v.id)).toEqual(['d']);
    expect(g.done.map((v) => v.id)).toEqual(['a', 'f']);
  });
});

describe('evidenceSegments', () => {
  it('covers the whole text and marks overlapping quotes with both ids', () => {
    const text = 'Issue Date: 2025-09-14 Due: 2025-10-14';
    const segs = evidenceSegments(text.length, [
      value({ id: 'issue', evidenceStart: 0, evidenceEnd: 22 }),
      value({ id: 'both', evidenceStart: 12, evidenceEnd: 38 }),
      value({ id: 'gap', isGap: true }),
    ]);
    expect(segs.map((s) => text.slice(s.start, s.end)).join('')).toBe(text);
    expect(segs.find((s) => s.start === 12)?.valueIds).toEqual(['issue', 'both']);
    expect(segs.find((s) => s.start === 0)?.valueIds).toEqual(['issue']);
    expect(segs.at(-1)?.valueIds).toEqual(['both']);
  });

  it('returns a single plain segment when there is no evidence', () => {
    expect(evidenceSegments(5, [])).toEqual([{ start: 0, end: 5, valueIds: [] }]);
  });
});

describe('format', () => {
  it('formats canonical values for display', () => {
    expect(displayValue('money', '6126.45')).toBe('$6,126.45');
    expect(displayValue('date', '2025-11-13')).toBe('Nov 13, 2025');
    expect(displayValue('percent', '4.5')).toBe('4.5%');
    expect(displayValue('string', null)).toBe('—');
    expect(fieldLabel('average_rent_1br')).toBe('Average rent 1BR');
  });
});
