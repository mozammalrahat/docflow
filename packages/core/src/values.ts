import type { FieldType } from './fields.js';
import { normalizeText } from './text.js';

/**
 * Canonical value forms. The same functions validate LLM output AND reviewer corrections, so a
 * correction can never be stored in a shape the system can't compare later.
 *
 *   string  → trimmed, whitespace-collapsed, as written
 *   date    → YYYY-MM-DD (real calendar date)
 *   money   → plain decimal, ≥ 2 fraction digits ("5230.29", "1985.00")
 *   number  → plain decimal, no trailing zeros ("24", "2.5")
 *   percent → plain decimal without the sign ("4.2")
 */
export type NormalizeResult = { ok: true; value: string } | { ok: false; reason: string };

const MONTHS: Readonly<Record<string, number>> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11,
  november: 11, dec: 12, december: 12,
}; // prettier-ignore

const MONTH_NAMES = Object.keys(MONTHS).join('|');
const ISO_DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
const MDY_DATE = new RegExp(`\\b(${MONTH_NAMES})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'gi');
const DMY_DATE = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_NAMES})\\.?,?\\s+(\\d{4})\\b`, 'gi');
const NUMBER_TOKEN = /-?\d[\d,]*(?:\.\d+)?|-?\.\d+/g;

export function normalizeValue(type: FieldType, input: string): NormalizeResult {
  const s = normalizeText(input);
  if (s.length === 0) return { ok: false, reason: 'empty value' };
  switch (type) {
    case 'string':
      return { ok: true, value: s };
    case 'date':
      return normalizeDate(s);
    case 'money':
      return normalizeDecimal(s.replace(/^(?:US\$|USD|\$)\s*|\s*(?:USD)$/i, ''), 2);
    case 'percent':
      return normalizeDecimal(s.replace(/\s*(?:%|percent)$/i, ''), 0);
    case 'number':
      return normalizeDecimal(s, 0);
  }
}

/**
 * Key used to decide whether two values are "the same" across extractions. Strings compare
 * case-insensitively so "MERIDIAN OFFICE SUPPLIES LLC" vs "Meridian Office Supplies LLC" from two
 * LLM runs is not reported as a change. Typed values are already canonical.
 */
export function comparisonKey(type: FieldType, canonical: string): string {
  return type === 'string' ? canonical.toLocaleLowerCase('en-US') : canonical;
}

export function sameValue(type: FieldType, a: string, b: string): boolean {
  return comparisonKey(type, a) === comparisonKey(type, b);
}

/**
 * Soft consistency check: does the canonical value actually appear in its evidence quote?
 * Catches "right sentence, wrong number". Not a gap (legitimate rewrites like
 * "twenty-four (24)" → 24 make a hard rule brittle) — surfaced to the reviewer as a warning.
 */
export function valueAppearsIn(type: FieldType, canonical: string, evidence: string): boolean {
  const ev = normalizeText(evidence);
  switch (type) {
    case 'string':
      return comparisonKey('string', ev).includes(comparisonKey('string', canonical));
    case 'date':
      return datesIn(ev).includes(canonical);
    case 'money':
    case 'number':
    case 'percent': {
      const target = Number(canonical);
      return (ev.match(NUMBER_TOKEN) ?? []).some((tok) => Number(tok.replace(/,/g, '')) === target);
    }
  }
}

function normalizeDecimal(s: string, minFraction: number): NormalizeResult {
  const cleaned = s.replace(/\s+/g, '');
  const m = /^(-)?(\d{1,3}(?:,\d{3})+|\d+)?(?:\.(\d+))?$/.exec(cleaned);
  if (!m || (m[2] === undefined && m[3] === undefined)) return { ok: false, reason: `not a number: "${s}"` };
  const sign = m[1] ?? '';
  const int = (m[2] ?? '0').replace(/,/g, '').replace(/^0+(?=\d)/, '');
  let frac = (m[3] ?? '').replace(/0+$/, '');
  if (frac.length < minFraction) frac = frac.padEnd(minFraction, '0');
  const value = frac ? `${int}.${frac}` : int;
  return { ok: true, value: value === '0' || /^0\.0+$/.test(value) ? value : sign + value };
}

function normalizeDate(s: string): NormalizeResult {
  const found = datesIn(s);
  // The whole input must be one date — "2025-03-01 or 2025-04-01" is not a value.
  if (found.length !== 1) return { ok: false, reason: `not a single date: "${s}"` };
  const stripped = s
    .replace(ISO_DATE, '')
    .replace(MDY_DATE, '')
    .replace(DMY_DATE, '')
    .replace(/[\s,.]/g, '');
  if (stripped.length > 0) return { ok: false, reason: `not a single date: "${s}"` };
  return { ok: true, value: found[0]! };
}

/** All valid calendar dates mentioned in a string, as ISO strings, in order of appearance. */
export function datesIn(s: string): string[] {
  const hits: { at: number; iso: string }[] = [];
  const push = (at: number, y: number, mo: number, d: number) => {
    const iso = toIso(y, mo, d);
    if (iso) hits.push({ at, iso });
  };
  for (const m of s.matchAll(ISO_DATE)) push(m.index, +m[1]!, +m[2]!, +m[3]!);
  for (const m of s.matchAll(MDY_DATE)) push(m.index, +m[3]!, MONTHS[m[1]!.toLowerCase()]!, +m[2]!);
  for (const m of s.matchAll(DMY_DATE)) push(m.index, +m[3]!, MONTHS[m[2]!.toLowerCase()]!, +m[1]!);
  return hits.sort((a, b) => a.at - b.at).map((h) => h.iso);
}

function toIso(y: number, mo: number, d: number): string | null {
  if (mo < 1 || mo > 12 || d < 1) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
