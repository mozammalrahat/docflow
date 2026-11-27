import type { ValidatedField } from './evidence.js';
import type { FieldType } from './fields.js';
import { normalizeText, type NormalizedText } from './text.js';
import { sameValue } from './values.js';

/** The latest review on a baseline value (human, or itself carried from further back). */
export interface BaselineReview {
  id: string;
  action: 'approve' | 'correct';
  correctedValue: string | null;
  note: string | null;
}

/** A value from the most recent earlier version that finished extracting. */
export interface BaselineValue {
  id: string;
  fieldKey: string;
  fieldType: FieldType;
  isGap: boolean;
  normalizedValue: string | null;
  evidence: string | null;
  review: BaselineReview | null;
}

export type ChangeKind =
  | 'initial' //   first extracted version of the document: nothing to compare to
  | 'unchanged' // same value backed by evidence that still exists in the new text
  | 'changed' //   value or evidence differs: needs re-review
  | 'added'; //    field had no counterpart in the baseline (e.g. catalogue grew)

export interface CarriedReview {
  fromReviewId: string;
  action: 'approve' | 'correct';
  correctedValue: string | null;
  note: string | null;
}

export interface PlannedValue {
  field: ValidatedField;
  changeKind: ChangeKind;
  previousValueId: string | null;
  /** Non-null ⇒ write a carry-over review so this value starts as approved/corrected. */
  carry: CarriedReview | null;
}

/**
 * Decides, per field, whether a reviewer's earlier judgement still holds for the new version.
 *
 * "Unchanged" is defined on CONTENT, never on position, because revisions shift text around
 * (the revised invoice adds a header and a paragraph). A value is unchanged when:
 *   - both versions are gaps (still absent), or
 *   - both are values, the extracted values are the same, AND the evidence still stands:
 *     the same quote, or the OLD quote still appears verbatim in the new text.
 *
 * The second evidence clause matters: on the revised invoice the model may quote the new
 * "supersedes the version issued on 2025-09-14" sentence for issue_date. The approved passage
 * ("Issue Date: 2025-09-14") is still there unchanged, so the approval still holds.
 *
 * We compare EXTRACTED values (not corrected ones): if the reviewer corrected X→Y and the model
 * reads X from the same unchanged passage again, the correction carries over.
 */
export function planCarryOver(
  fields: readonly ValidatedField[],
  baseline: readonly BaselineValue[] | null,
  newText: NormalizedText,
): PlannedValue[] {
  if (baseline === null) {
    return fields.map((field) => ({ field, changeKind: 'initial', previousValueId: null, carry: null }));
  }
  const byKey = new Map(baseline.map((b) => [b.fieldKey, b]));

  return fields.map((field) => {
    const prev = byKey.get(field.fieldKey);
    if (!prev) return { field, changeKind: 'added', previousValueId: null, carry: null };

    const unchanged = isUnchanged(prev, field, newText);
    return {
      field,
      changeKind: unchanged ? 'unchanged' : 'changed',
      previousValueId: prev.id,
      // Unchanged but never reviewed ⇒ stays pending (labelled "unchanged since vN").
      carry: unchanged && prev.review ? toCarried(prev.review) : null,
    };
  });
}

export function isUnchanged(prev: BaselineValue, cur: ValidatedField, newText: NormalizedText): boolean {
  if (prev.isGap || cur.kind === 'gap') return prev.isGap && cur.kind === 'gap';
  if (prev.normalizedValue === null || prev.evidence === null) return false;
  if (!sameValue(cur.fieldType, prev.normalizedValue, cur.normalizedValue)) return false;

  const prevQuote = normalizeText(prev.evidence);
  return normalizeText(cur.evidence) === prevQuote || newText.text.includes(prevQuote);
}

function toCarried(r: BaselineReview): CarriedReview {
  return { fromReviewId: r.id, action: r.action, correctedValue: r.correctedValue, note: r.note };
}
