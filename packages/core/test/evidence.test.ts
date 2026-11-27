import { describe, expect, it } from 'vitest';
import { validateExtraction, validateField, type LlmCandidate } from '../src/evidence.js';
import { FIELD_CATALOGUE, type FieldSpec } from '../src/fields.js';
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
const spec = (field: string, type: FieldSpec['type']): FieldSpec => ({ field, type });

const invoiceRaw = fixtureText('invoice-001');
const invoice = normalizeWithMap(invoiceRaw);
const invoiceV2 = normalizeWithMap(fixtureText('invoice-001.v2'));

describe('validateField — values', () => {
  it('keeps a value whose evidence is verbatim, with highlight offsets into the raw text', () => {
    const r = validateField(spec('total_amount', 'money'), c('5230.29', 'Total Due: $5,230.29'), invoice);
    expect(r).toMatchObject({ kind: 'value', normalizedValue: '5230.29', consistency: 'ok' });
    if (r.kind !== 'value') throw new Error('unreachable');
    expect(invoiceRaw.slice(r.evidenceStart, r.evidenceEnd)).toBe('Total Due: $5,230.29');
  });

  it('accepts quotes that differ only in whitespace and quote glyphs', () => {
    const lease = normalizeWithMap(fixtureText('lease-excerpt-001'));
    const r = validateField(
      spec('tenant_name', 'string'),
      c('Dana Okafor', 'Harborview Residential LP (“Landlord”) and   Dana Okafor (“Tenant”).'),
      lease,
    );
    expect(r.kind).toBe('value');
  });

  it('flags (but keeps) a value that does not appear in its own quote', () => {
    const r = validateField(spec('total_amount', 'money'), c('5320.29', 'Total Due: $5,230.29'), invoice);
    expect(r).toMatchObject({ kind: 'value', consistency: 'value_not_in_evidence' });
  });
});

describe('validateField — gaps (hallucination defence)', () => {
  it('turns a paraphrased quote into a gap, never a value', () => {
    const r = validateField(
      spec('total_amount', 'money'),
      c('5230.29', 'The total due is $5,230.29'),
      invoice,
    );
    expect(r).toMatchObject({ kind: 'gap', reason: 'evidence_not_in_document' });
    expect(r).not.toHaveProperty('normalizedValue');
  });

  it('validates against THIS version: a v1 quote is a gap when extracting v2', () => {
    const r = validateField(spec('due_date', 'date'), c('2025-10-14', 'Due Date: 2025-10-14'), invoiceV2);
    expect(r).toMatchObject({ kind: 'gap', reason: 'evidence_not_in_document' });
  });

  it('records the model’s reason when it reports a field absent', () => {
    const report = normalizeWithMap(fixtureText('market-report-excerpt-001'));
    const r = validateField(
      spec('median_household_income', 'money'),
      c(null, null, 'Median household income is not mentioned in the report.'),
      report,
    );
    expect(r).toEqual({
      kind: 'gap',
      fieldKey: 'median_household_income',
      fieldType: 'money',
      reason: 'not_found',
      detail: 'Median household income is not mentioned in the report.',
    });
  });

  it.each([
    ['omitted field', undefined, 'not_returned'],
    ['value without evidence', c('5230.29', null), 'missing_evidence'],
    ['blank evidence', c('5230.29', '   '), 'missing_evidence'],
    ['tiny evidence that would match anywhere', c('4', '4'), 'evidence_too_short'],
    ['unparseable value', c('five thousand', 'Total Due: $5,230.29'), 'invalid_value_format'],
    ['empty value string', c('  ', 'Total Due: $5,230.29'), 'not_found'],
  ] as const)('%s → %s', (_label, candidate, reason) => {
    const r = validateField(spec('total_amount', 'money'), candidate, invoice);
    expect(r).toMatchObject({ kind: 'gap', reason });
  });
});

describe('validateExtraction', () => {
  it('returns exactly one result per catalogue field, ignoring extra fields from the model', () => {
    const candidates = new Map<string, LlmCandidate>([
      ['invoice_number', c('INV-2025-0847', 'Invoice Number: INV-2025-0847')],
      ['made_up_field', c('x', 'Invoice Number: INV-2025-0847')],
    ]);
    const out = validateExtraction(FIELD_CATALOGUE.invoice, candidates, invoice);
    expect(out.map((f) => f.fieldKey)).toEqual(FIELD_CATALOGUE.invoice.map((f) => f.field));
    expect(out.filter((f) => f.kind === 'value')).toHaveLength(1);
    expect(
      out.filter((f) => f.kind === 'gap').every((f) => f.kind === 'gap' && f.reason === 'not_returned'),
    ).toBe(true);
  });

  it('accepts a correct extraction of every fixture document', () => {
    const cases = [
      {
        text: invoice,
        specs: FIELD_CATALOGUE.invoice,
        fields: {
          invoice_number: c('INV-2025-0847', 'Invoice Number: INV-2025-0847'),
          issue_date: c('2025-09-14', 'Issue Date: 2025-09-14'),
          due_date: c('2025-10-14', 'Due Date: 2025-10-14'),
          vendor_name: c('MERIDIAN OFFICE SUPPLIES LLC', 'MERIDIAN OFFICE SUPPLIES LLC'),
          total_amount: c('5230.29', 'Total Due: $5,230.29'),
        },
      },
      {
        text: normalizeWithMap(fixtureText('lease-excerpt-001')),
        specs: FIELD_CATALOGUE.lease,
        fields: {
          tenant_name: c('Dana Okafor', 'Harborview Residential LP ("Landlord") and Dana Okafor ("Tenant").'),
          monthly_rent: c('2350.00', 'Tenant shall pay Landlord monthly rent of $2,350.00'),
          security_deposit: c('3525.00', 'the sum of $3,525.00 as a security deposit'),
          lease_start: c('2025-03-01', 'commencing on March 1, 2025'),
          term_months: c('24', 'The initial term of this Lease shall be twenty-four (24) months'),
        },
      },
      {
        text: normalizeWithMap(fixtureText('market-report-excerpt-001')),
        specs: FIELD_CATALOGUE.market_report,
        fields: {
          report_quarter: c('Q3 2025', 'Reporting Period: Q3 2025'),
          market_area: c('Eastport-Harborview Submarket', 'Market Area: Eastport-Harborview Submarket'),
          vacancy_rate: c('4.2', 'The overall vacancy rate declined to 4.2%'),
          average_rent_1br: c('1985', 'Average asking rent for a one-bedroom unit reached $1,985 per month'),
          year_over_year_rent_growth: c('3.8', 'a year-over-year increase of 3.8%'),
          median_household_income: c(null, null, 'Not stated in the document.'),
        },
      },
    ];
    for (const { text, specs, fields } of cases) {
      const out = validateExtraction(specs, new Map(Object.entries(fields)), text);
      for (const f of out) {
        if (f.fieldKey === 'median_household_income')
          expect(f).toMatchObject({ kind: 'gap', reason: 'not_found' });
        else expect(f, f.fieldKey).toMatchObject({ kind: 'value', consistency: 'ok' });
      }
    }
  });
});
