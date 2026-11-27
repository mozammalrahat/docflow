import type { FieldSpec, FieldType } from './fields.js';
import { findNormalized, normalizeText, type NormalizedText } from './text.js';
import { normalizeValue, valueAppearsIn } from './values.js';

/** What an LLM returned for one field, before we trust any of it. */
export interface LlmCandidate {
  value: string | null;
  evidence: string | null;
  gap_reason: string | null;
}

export const GAP_REASONS = [
  'not_found', //                 the model reported the field absent
  'not_returned', //              the model omitted the field entirely
  'missing_evidence', //          a value with no quote
  'evidence_too_short', //        a quote too short to anchor anything (e.g. "4")
  'evidence_not_in_document', //  the quote is not verbatim in THIS version's text — hallucination defence
  'invalid_value_format', //      value doesn't parse as the field's type
] as const;
export type GapReason = (typeof GAP_REASONS)[number];

/** Normalised characters a quote must have to anchor a value. "Q3 2025" (7) passes; "$75" doesn't. */
export const MIN_EVIDENCE_LENGTH = 5;

export interface ValidatedValue {
  kind: 'value';
  fieldKey: string;
  fieldType: FieldType;
  rawValue: string;
  normalizedValue: string;
  evidence: string;
  /** [start, end) in the version's parsed text, for highlighting. */
  evidenceStart: number;
  evidenceEnd: number;
  /** Soft warning: the canonical value doesn't visibly appear inside its own quote. */
  consistency: 'ok' | 'value_not_in_evidence';
}

export interface ValidatedGap {
  kind: 'gap';
  fieldKey: string;
  fieldType: FieldType;
  reason: GapReason;
  /** Human-readable explanation shown to the reviewer. The rejected value itself is never kept. */
  detail: string;
}

export type ValidatedField = ValidatedValue | ValidatedGap;

/**
 * Turn one LLM candidate into a trusted value or a gap. A value survives only if its quote is
 * verbatim (modulo whitespace/glyph normalisation) in the text of the version being extracted.
 */
export function validateField(
  spec: FieldSpec,
  candidate: LlmCandidate | undefined,
  doc: NormalizedText,
): ValidatedField {
  const gap = (reason: GapReason, detail: string): ValidatedGap => ({
    kind: 'gap',
    fieldKey: spec.field,
    fieldType: spec.type,
    reason,
    detail,
  });

  if (!candidate) return gap('not_returned', 'The model did not return this field.');
  if (candidate.value === null || normalizeText(candidate.value) === '') {
    const why = candidate.gap_reason?.trim();
    return gap('not_found', why ? why : 'The model could not find this field in the document.');
  }
  if (!candidate.evidence || normalizeText(candidate.evidence) === '') {
    return gap('missing_evidence', 'The model returned a value without quoting where it came from.');
  }

  const quote = normalizeText(candidate.evidence);
  if (quote.length < MIN_EVIDENCE_LENGTH) {
    return gap('evidence_too_short', `The quoted evidence "${quote}" is too short to locate reliably.`);
  }

  const match = findNormalized(doc, quote);
  if (!match) {
    return gap(
      'evidence_not_in_document',
      `The quoted evidence does not appear in this version of the document: "${truncate(quote, 160)}"`,
    );
  }

  const normalized = normalizeValue(spec.type, candidate.value);
  if (!normalized.ok) {
    return gap('invalid_value_format', `The value is not a valid ${spec.type}: ${normalized.reason}.`);
  }

  return {
    kind: 'value',
    fieldKey: spec.field,
    fieldType: spec.type,
    rawValue: candidate.value,
    normalizedValue: normalized.value,
    evidence: candidate.evidence,
    evidenceStart: match.start,
    evidenceEnd: match.end,
    consistency: valueAppearsIn(spec.type, normalized.value, quote) ? 'ok' : 'value_not_in_evidence',
  };
}

/** Validate a full extraction: exactly one result per catalogue field, in catalogue order. */
export function validateExtraction(
  specs: readonly FieldSpec[],
  candidates: ReadonlyMap<string, LlmCandidate>,
  doc: NormalizedText,
): ValidatedField[] {
  return specs.map((spec) => validateField(spec, candidates.get(spec.field), doc));
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
