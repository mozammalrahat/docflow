import type { DocType, ExtractedValue, VersionStatus } from '@app/contracts';

export const DOC_TYPE_LABEL: Record<DocType, string> = {
  invoice: 'Invoice',
  lease: 'Lease',
  market_report: 'Market report',
};

export const fieldLabel = (key: string) =>
  key
    .split('_')
    .map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(' ')
    .replace(/\b1br\b/i, '1BR');

export const GAP_REASON_LABEL: Record<string, string> = {
  not_found: 'The model reports this field is not in the document',
  not_returned: 'The model did not return this field',
  missing_evidence: 'The model gave a value but no supporting quote',
  evidence_too_short: 'The supporting quote was too short to verify',
  evidence_not_in_document: 'The quote does not appear verbatim in the document',
  invalid_value_format: 'The value could not be read as the expected type',
};

export const gapLabel = (reason: string | null) =>
  reason ? (GAP_REASON_LABEL[reason] ?? reason.replace(/_/g, ' ')) : 'No value';

/** Formats canonical values for display; the canonical string stays visible in a tooltip. */
export function displayValue(type: ExtractedValue['fieldType'], value: string | null): string {
  if (value === null) return '—';
  switch (type) {
    case 'money': {
      const n = Number(value);
      return Number.isFinite(n)
        ? n.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 })
        : value;
    }
    case 'percent':
      return `${value}%`;
    case 'date': {
      const d = new Date(`${value}T00:00:00Z`);
      return Number.isNaN(d.getTime())
        ? value
        : d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
    }
    default:
      return value;
  }
}

export const CORRECTION_HINT: Record<ExtractedValue['fieldType'], string> = {
  string: 'Text as it should read',
  date: 'e.g. 2025-03-01 or March 1, 2025',
  money: 'e.g. 1234.56',
  number: 'e.g. 12',
  percent: 'e.g. 4.5 (without %)',
};

export const VERSION_STATUS_LABEL: Record<VersionStatus, string> = {
  queued: 'Queued',
  extracting: 'Extracting',
  succeeded: 'Extracted',
  failed: 'Failed',
  superseded: 'Superseded',
};

export function relativeTime(iso: string, now = Date.now()): string {
  const s = Math.round((now - new Date(iso).getTime()) / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(iso).toLocaleDateString();
}
