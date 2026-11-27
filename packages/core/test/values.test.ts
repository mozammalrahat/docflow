import { describe, expect, it } from 'vitest';
import type { FieldType } from '../src/fields.js';
import { datesIn, normalizeValue, sameValue, valueAppearsIn } from '../src/values.js';

const ok = (type: FieldType, input: string) => {
  const r = normalizeValue(type, input);
  if (!r.ok) throw new Error(`expected ok for ${type} "${input}": ${r.reason}`);
  return r.value;
};
const bad = (type: FieldType, input: string) => expect(normalizeValue(type, input).ok).toBe(false);

describe('normalizeValue', () => {
  it.each([
    ['$5,230.29', '5230.29'],
    ['5230.29', '5230.29'],
    ['$1,985', '1985.00'],
    ['USD 2,350.00', '2350.00'],
    ['3525', '3525.00'],
    ['  $ 75.00 ', '75.00'],
    ['0.5', '0.50'],
    ['1234.5670', '1234.567'],
  ])('money %s → %s', (input, expected) => expect(ok('money', input)).toBe(expected));

  it.each(['five dollars', '5,23,0.29', '$', '5230.29.1', '1,2'])('money rejects %s', (input) =>
    bad('money', input),
  );

  it.each([
    ['4.2%', '4.2'],
    ['4.2', '4.2'],
    ['3.8 %', '3.8'],
    ['3.80', '3.8'],
    ['5 percent', '5'],
  ])('percent %s → %s', (input, expected) => expect(ok('percent', input)).toBe(expected));

  it.each([
    ['24', '24'],
    ['24.0', '24'],
    ['1,200', '1200'],
    ['007', '7'],
  ])('number %s → %s', (input, expected) => expect(ok('number', input)).toBe(expected));

  it.each(['twenty-four', '24 months', ''])('number rejects %s', (input) => bad('number', input));

  it.each([
    ['2025-10-14', '2025-10-14'],
    ['March 1, 2025', '2025-03-01'],
    ['Mar. 1 2025', '2025-03-01'],
    ['1 March 2025', '2025-03-01'],
    ['February 28, 2027', '2027-02-28'],
    ['September 3rd, 2025', '2025-09-03'],
  ])('date %s → %s', (input, expected) => expect(ok('date', input)).toBe(expected));

  it.each([
    '2025-02-30',
    '2025-13-01',
    '03/01/2025',
    'next Tuesday',
    '2025-03-01 or 2025-04-01',
    'Due 2025-03-01',
  ])('date rejects %s', (input) => bad('date', input));

  it('string collapses whitespace but keeps case', () => {
    expect(ok('string', '  MERIDIAN  OFFICE\nSUPPLIES LLC ')).toBe('MERIDIAN OFFICE SUPPLIES LLC');
    bad('string', '   ');
  });
});

describe('sameValue', () => {
  it('compares strings case-insensitively', () => {
    expect(sameValue('string', 'MERIDIAN OFFICE SUPPLIES LLC', 'Meridian Office Supplies LLC')).toBe(true);
    expect(sameValue('string', 'INV-2025-0847', 'INV-2025-0848')).toBe(false);
  });
  it('compares typed values canonically', () => {
    expect(sameValue('money', ok('money', '$5,230.29'), ok('money', '5230.29'))).toBe(true);
    expect(sameValue('money', ok('money', '$5,230.29'), ok('money', '$6,126.45'))).toBe(false);
  });
});

describe('valueAppearsIn', () => {
  it.each<[FieldType, string, string, boolean]>([
    ['money', '5230.29', 'Total Due: $5,230.29', true],
    ['money', '5320.29', 'Total Due: $5,230.29', false],
    ['number', '24', 'The initial term of this Lease shall be twenty-four (24) months', true],
    ['date', '2025-03-01', 'commencing on March 1, 2025 and ending on February 28, 2027', true],
    ['date', '2027-03-01', 'commencing on March 1, 2025 and ending on February 28, 2027', false],
    ['percent', '4.2', 'The overall vacancy rate declined to 4.2%, down from 4.9%', true],
    ['string', 'Dana Okafor', 'Harborview Residential LP ("Landlord") and Dana Okafor ("Tenant").', true],
    ['string', 'Dana Okafor', 'Harborview Residential LP ("Landlord")', false],
  ])('%s %s in "%s" → %s', (type, value, evidence, expected) => {
    expect(valueAppearsIn(type, value, evidence)).toBe(expected);
  });
});

describe('datesIn', () => {
  it('finds dates in order of appearance and skips impossible ones', () => {
    expect(datesIn('from March 1, 2025 to 2027-02-28, not 2025-02-30')).toEqual(['2025-03-01', '2027-02-28']);
  });
});
