import { describe, expect, it } from 'vitest';
import { computeProgress, documentStatusFromRun, effectiveValue } from '../src/review.js';

describe('computeProgress', () => {
  it('puts every value in exactly one bucket and counts gaps separately', () => {
    const p = computeProgress([
      { reviewState: 'pending', reviewCarried: false, isGap: false },
      { reviewState: 'pending', reviewCarried: false, isGap: true },
      { reviewState: 'approved', reviewCarried: false, isGap: false },
      { reviewState: 'corrected', reviewCarried: false, isGap: true },
      { reviewState: 'approved', reviewCarried: true, isGap: false },
      { reviewState: 'corrected', reviewCarried: true, isGap: false },
    ]);
    expect(p).toEqual({ total: 6, pending: 2, approved: 1, corrected: 1, carriedOver: 2, gaps: 2 });
    expect(p.pending + p.approved + p.corrected + p.carriedOver).toBe(p.total);
  });

  it('handles an empty document', () => {
    expect(computeProgress([])).toEqual({
      total: 0,
      pending: 0,
      approved: 0,
      corrected: 0,
      carriedOver: 0,
      gaps: 0,
    });
  });
});

describe('effectiveValue', () => {
  it('prefers a correction, otherwise the extracted value', () => {
    expect(effectiveValue('5230.29', null)).toBe('5230.29');
    expect(effectiveValue('5230.29', { action: 'approve', correctedValue: null })).toBe('5230.29');
    expect(effectiveValue('5230.29', { action: 'correct', correctedValue: '5320.29' })).toBe('5320.29');
    expect(effectiveValue(null, { action: 'correct', correctedValue: '90000.00' })).toBe('90000.00');
  });
});

describe('documentStatusFromRun', () => {
  it('maps run states to the four statuses in the brief', () => {
    expect(documentStatusFromRun('queued')).toBe('queued');
    expect(documentStatusFromRun('extracting')).toBe('extracting');
    expect(documentStatusFromRun('succeeded')).toBe('extracted');
    expect(documentStatusFromRun('failed')).toBe('failed');
    expect(documentStatusFromRun('superseded')).toBe('failed');
  });
});
