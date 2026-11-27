import { describe, expect, it } from 'vitest';
import {
  planCarryOver,
  type BaselineReview,
  type BaselineValue,
  type PlannedValue,
} from '../src/carryover.js';
import { validateExtraction, type LlmCandidate, type ValidatedField } from '../src/evidence.js';
import { FIELD_CATALOGUE } from '../src/fields.js';
import { normalizeWithMap } from '../src/text.js';
import { fixtureText } from './helpers.js';

const c = (
  value: string | null,
  evidence: string | null,
  gap_reason: string | null = null,
): LlmCandidate => ({
  value,
  evidence,
  gap_reason,
});

const v1Text = normalizeWithMap(fixtureText('invoice-001'));
const v2Text = normalizeWithMap(fixtureText('invoice-001.v2'));

const V1_LLM = {
  invoice_number: c('INV-2025-0847', 'Invoice Number: INV-2025-0847'),
  issue_date: c('2025-09-14', 'Issue Date: 2025-09-14'),
  due_date: c('2025-10-14', 'Due Date: 2025-10-14'),
  vendor_name: c('MERIDIAN OFFICE SUPPLIES LLC', 'MERIDIAN OFFICE SUPPLIES LLC'),
  total_amount: c('5230.29', 'Total Due: $5,230.29'),
};

const V2_LLM = {
  invoice_number: c('INV-2025-0847', 'Invoice Number: INV-2025-0847'),
  issue_date: c('2025-09-14', 'Issue Date: 2025-09-14'),
  due_date: c('2025-11-13', 'Due Date: 2025-11-13'),
  vendor_name: c('MERIDIAN OFFICE SUPPLIES LLC', 'MERIDIAN OFFICE SUPPLIES LLC'),
  total_amount: c('6126.45', 'Total Due: $6,126.45'),
};

const validate = (llm: Record<string, LlmCandidate>, text = v2Text) =>
  validateExtraction(FIELD_CATALOGUE.invoice, new Map(Object.entries(llm)), text);

const approve = (id: string): BaselineReview => ({ id, action: 'approve', correctedValue: null, note: null });

/** Turn validated v1 fields into stored baseline values, all reviewed with `review(fieldKey)`. */
function baselineFrom(
  fields: ValidatedField[],
  review: (fieldKey: string) => BaselineReview | null = (k) => approve(`r-${k}`),
): BaselineValue[] {
  return fields.map((f) => ({
    id: `v1-${f.fieldKey}`,
    fieldKey: f.fieldKey,
    fieldType: f.fieldType,
    isGap: f.kind === 'gap',
    normalizedValue: f.kind === 'value' ? f.normalizedValue : null,
    evidence: f.kind === 'value' ? f.evidence : null,
    review: review(f.fieldKey),
  }));
}

const byKey = (plan: PlannedValue[]) => Object.fromEntries(plan.map((p) => [p.field.fieldKey, p]));
const v1Baseline = () => baselineFrom(validate(V1_LLM, v1Text));

describe('revised invoice (fixtures v1 → v2)', () => {
  it('leaves exactly the two changed fields for re-review', () => {
    const plan = byKey(planCarryOver(validate(V2_LLM), v1Baseline(), v2Text));

    expect(Object.values(plan).map((p) => [p.field.fieldKey, p.changeKind, p.carry !== null])).toEqual([
      ['invoice_number', 'unchanged', true],
      ['issue_date', 'unchanged', true],
      ['due_date', 'changed', false],
      ['vendor_name', 'unchanged', true],
      ['total_amount', 'changed', false],
    ]);
  });

  it('links changed values to their previous version so the reviewer sees what changed', () => {
    const plan = byKey(planCarryOver(validate(V2_LLM), v1Baseline(), v2Text));
    expect(plan.due_date!.previousValueId).toBe('v1-due_date');
    expect(plan.total_amount!.previousValueId).toBe('v1-total_amount');
  });

  it('carries over when the model quotes a DIFFERENT passage for an unchanged value', () => {
    // v2 also says "supersedes the version issued on 2025-09-14". The approved passage still exists.
    const llm = {
      ...V2_LLM,
      issue_date: c('2025-09-14', 'This revised invoice supersedes the version issued on 2025-09-14'),
    };
    const plan = byKey(planCarryOver(validate(llm), v1Baseline(), v2Text));
    expect(plan.issue_date!.changeKind).toBe('unchanged');
    expect(plan.issue_date!.carry).not.toBeNull();
  });

  it('does not report a change when the model varies string casing between runs', () => {
    const llm = { ...V2_LLM, vendor_name: c('Meridian Office Supplies LLC', 'MERIDIAN OFFICE SUPPLIES LLC') };
    expect(byKey(planCarryOver(validate(llm), v1Baseline(), v2Text)).vendor_name!.changeKind).toBe(
      'unchanged',
    );
  });

  it('never carries when the value differs, even if the old passage still exists', () => {
    // Defensive: a revision may add a superseding line instead of editing the old one.
    const llm = { ...V2_LLM, invoice_number: c('INV-2025-0848', 'Invoice Number: INV-2025-0847') };
    const plan = byKey(planCarryOver(validate(llm), v1Baseline(), v2Text));
    expect(plan.invoice_number!.changeKind).toBe('changed');
    expect(plan.invoice_number!.carry).toBeNull();
  });

  it('carries a correction (not just approvals) for an unchanged passage', () => {
    const corrected: BaselineReview = {
      id: 'r-x',
      action: 'correct',
      correctedValue: 'Meridian Office Supplies, LLC',
      note: 'legal name',
    };
    const baseline = baselineFrom(validate(V1_LLM, v1Text), (k) =>
      k === 'vendor_name' ? corrected : approve(`r-${k}`),
    );
    const plan = byKey(planCarryOver(validate(V2_LLM), baseline, v2Text));
    expect(plan.vendor_name!.carry).toEqual({
      fromReviewId: 'r-x',
      action: 'correct',
      correctedValue: 'Meridian Office Supplies, LLC',
      note: 'legal name',
    });
  });

  it('keeps unchanged-but-never-reviewed values pending', () => {
    const baseline = baselineFrom(validate(V1_LLM, v1Text), () => null);
    const plan = byKey(planCarryOver(validate(V2_LLM), baseline, v2Text));
    expect(plan.invoice_number!.changeKind).toBe('unchanged');
    expect(plan.invoice_number!.carry).toBeNull();
  });

  it('treats a v2 hallucination (gap) of a previously approved value as changed', () => {
    const llm = { ...V2_LLM, invoice_number: c('INV-2025-0847', 'Invoice No. INV-2025-0847') };
    const plan = byKey(planCarryOver(validate(llm), v1Baseline(), v2Text));
    expect(plan.invoice_number!.field.kind).toBe('gap');
    expect(plan.invoice_number!.changeKind).toBe('changed');
    expect(plan.invoice_number!.carry).toBeNull();
  });
});

describe('planCarryOver — general rules', () => {
  it('marks everything initial when there is no baseline', () => {
    const plan = planCarryOver(validate(V1_LLM, v1Text), null, v1Text);
    expect(
      plan.every((p) => p.changeKind === 'initial' && p.carry === null && p.previousValueId === null),
    ).toBe(true);
  });

  it('gap → gap is unchanged and carries the review (the absence was confirmed)', () => {
    const llm = { ...V2_LLM, due_date: c(null, null, 'not stated') };
    const v1 = validate({ ...V1_LLM, due_date: c(null, null, 'not stated') }, v1Text);
    const plan = byKey(planCarryOver(validate(llm), baselineFrom(v1), v2Text));
    expect(plan.due_date!.changeKind).toBe('unchanged');
    expect(plan.due_date!.carry).not.toBeNull();
  });

  it('gap → value and value → gap are changes', () => {
    const v1WithGap = validate({ ...V1_LLM, issue_date: c(null, null, 'missing') }, v1Text);
    expect(
      byKey(planCarryOver(validate(V2_LLM), baselineFrom(v1WithGap), v2Text)).issue_date!.changeKind,
    ).toBe('changed');
    const v2WithGap = validate({ ...V2_LLM, issue_date: c(null, null, 'missing') });
    expect(byKey(planCarryOver(v2WithGap, v1Baseline(), v2Text)).issue_date!.changeKind).toBe('changed');
  });

  it('marks fields absent from the baseline as added', () => {
    const baseline = v1Baseline().filter((b) => b.fieldKey !== 'vendor_name');
    const plan = byKey(planCarryOver(validate(V2_LLM), baseline, v2Text));
    expect(plan.vendor_name).toMatchObject({ changeKind: 'added', previousValueId: null, carry: null });
  });
});
