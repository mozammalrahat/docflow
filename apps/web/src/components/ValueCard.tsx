import { useState, type FormEvent } from 'react';
import type { ExtractedValue, Review } from '@app/contracts';
import { ApiRequestError } from '../lib/api';
import { CORRECTION_HINT, displayValue, fieldLabel, gapLabel } from '../lib/format';
import { useReview } from '../lib/queries';
import { useNotice } from './ui';

interface Props {
  value: ExtractedValue;
  documentId: string;
  readOnly: boolean;
  selected: boolean;
  onSelect: () => void;
}

const newKey = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

export function ValueCard({ value: v, documentId, readOnly, selected, onSelect }: Props) {
  const review = useReview();
  const notice = useNotice();
  const [mode, setMode] = useState<'idle' | 'correct'>('idle');
  const [reopened, setReopened] = useState(false);
  const [draft, setDraft] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  const pending = v.reviewState === 'pending';
  const showActions = !readOnly && (pending || reopened);

  const submit = (
    body: { action: 'approve'; note?: string } | { action: 'correct'; value: string; note?: string },
  ) => {
    setError(null);
    review.mutate(
      // One key per user action; automatic retries of this mutation reuse it.
      { documentId, valueId: v.id, body, idempotencyKey: newKey() },
      {
        onSuccess: () => {
          setMode('idle');
          setReopened(false);
          setDraft('');
          setNote('');
        },
        onError: (err) => {
          if (err instanceof ApiRequestError && err.code === 'VERSION_NOT_CURRENT') {
            notice('error', 'A newer version of this document arrived. Showing the latest version.');
          } else if (err instanceof ApiRequestError && err.status === 422) {
            setError(err.message);
          } else {
            setError(`Could not save: ${err.message}`);
          }
        },
      },
    );
  };

  const onCorrect = (e: FormEvent) => {
    e.preventDefault();
    if (!draft.trim()) return setError('Enter the corrected value');
    submit({ action: 'correct', value: draft.trim(), ...(note.trim() ? { note: note.trim() } : {}) });
  };

  return (
    <article
      className={`value-card state-${v.reviewState} ${v.isGap ? 'is-gap' : ''} ${selected ? 'selected' : ''}`}
      onClick={onSelect}
      aria-current={selected}
    >
      <header className="value-head">
        <h3>{fieldLabel(v.fieldKey)}</h3>
        <div className="chips">
          <ChangeChip v={v} />
          <ReviewChip v={v} />
        </div>
      </header>

      {v.isGap ? (
        <div className="gap">
          <div className="gap-title">No verified value</div>
          <div className="small">{gapLabel(v.gapReason)}</div>
          {/* The specifics: the model's own explanation, or the quote that failed verification. */}
          {v.gapDetail && <div className="small muted gap-detail">{v.gapDetail}</div>}
          {v.reviewState === 'corrected' && (
            <div className="value-main">
              <span title={v.effectiveValue ?? ''}>{displayValue(v.fieldType, v.effectiveValue)}</span>
            </div>
          )}
        </div>
      ) : (
        <>
          <div className="value-main">
            {v.reviewState === 'corrected' ? (
              <>
                <span title={`canonical: ${v.effectiveValue}`}>
                  {displayValue(v.fieldType, v.effectiveValue)}
                </span>
                <span className="struck" title="Extracted value">
                  {displayValue(v.fieldType, v.value)}
                </span>
              </>
            ) : (
              <span title={`canonical: ${v.value}`}>{displayValue(v.fieldType, v.value)}</span>
            )}
          </div>
          <blockquote className="evidence">“{v.evidence}”</blockquote>
          {v.consistency === 'value_not_in_evidence' && (
            <div className="chip chip-warn" title="The value is not literally present in its own quote">
              Check: value not visible in the quote
            </div>
          )}
        </>
      )}

      {v.previous && v.changeKind === 'changed' && <PreviousLine v={v} />}

      {v.latestReview && !pending && <ReviewLine review={v.latestReview} carried={v.reviewCarried} />}

      {showActions && (
        <div className="value-actions" onClick={(e) => e.stopPropagation()}>
          {mode === 'idle' ? (
            <>
              <button
                type="button"
                className="primary"
                disabled={review.isPending}
                onClick={() => submit({ action: 'approve' })}
              >
                {review.isPending ? 'Saving…' : v.isGap ? 'Confirm missing' : 'Approve'}
              </button>
              <button
                type="button"
                disabled={review.isPending}
                onClick={() => {
                  setDraft(v.effectiveValue ?? v.value ?? '');
                  setMode('correct');
                }}
              >
                {v.isGap ? 'Fill in value' : 'Correct'}
              </button>
              {reopened && (
                <button type="button" className="link" onClick={() => setReopened(false)}>
                  Cancel
                </button>
              )}
            </>
          ) : (
            <form className="correct-form" onSubmit={onCorrect}>
              <label>
                Correct value <span className="muted">({CORRECTION_HINT[v.fieldType]})</span>
                <input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} />
              </label>
              <label>
                Note <span className="muted">(optional)</span>
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Why it was changed"
                />
              </label>
              <div className="row">
                <button type="submit" className="primary" disabled={review.isPending}>
                  {review.isPending ? 'Saving…' : 'Save correction'}
                </button>
                <button type="button" className="link" onClick={() => setMode('idle')}>
                  Cancel
                </button>
              </div>
            </form>
          )}
          {error && <div className="error-text small">{error}</div>}
        </div>
      )}

      {!readOnly && !pending && !reopened && (
        <button
          type="button"
          className="link small"
          onClick={(e) => {
            e.stopPropagation();
            setReopened(true);
          }}
        >
          Change review
        </button>
      )}

      {v.reviewHistory.length > 1 && (
        <details className="history" onClick={(e) => e.stopPropagation()}>
          <summary className="small muted">History ({v.reviewHistory.length})</summary>
          <ul>
            {v.reviewHistory.map((r) => (
              <li key={r.id} className="small">
                <ReviewLine review={r} carried={r.source === 'carry_over'} />
              </li>
            ))}
          </ul>
        </details>
      )}
    </article>
  );
}

function ChangeChip({ v }: { v: ExtractedValue }) {
  if (v.changeKind === 'changed') return <span className="chip chip-changed">Changed</span>;
  if (v.changeKind === 'added') return <span className="chip chip-changed">New field</span>;
  return null;
}

function ReviewChip({ v }: { v: ExtractedValue }) {
  if (v.reviewState === 'pending') return <span className="chip chip-pending">Needs review</span>;
  if (v.reviewCarried) return <span className="chip chip-carried">Carried over</span>;
  if (v.reviewState === 'corrected') return <span className="chip chip-corrected">Corrected</span>;
  return <span className="chip chip-approved">Approved</span>;
}

function PreviousLine({ v }: { v: ExtractedValue }) {
  const p = v.previous!;
  const prevShown =
    p.isGap && p.effectiveValue === null ? 'no value' : displayValue(v.fieldType, p.effectiveValue);
  const r = p.review;
  const extracted = p.isGap ? 'no value' : displayValue(v.fieldType, p.value);
  const how = !r
    ? 'not reviewed'
    : r.action === 'correct'
      ? `corrected from ${extracted}`
      : p.isGap
        ? 'confirmed missing'
        : 'approved';
  const by = r && (r.source === 'carry_over' ? 'carried over from an earlier version' : `by ${r.reviewer}`);
  return (
    <div className="previous small">
      <div>
        In v{p.versionNo}: <strong>{prevShown}</strong> <span>({how})</span>
      </div>
      {r && (
        <div className="previous-review" title={new Date(r.createdAt).toLocaleString()}>
          Reviewed {by}
          {r.note && (
            <>
              {' '}
              — note: <em>{r.note}</em>
            </>
          )}
        </div>
      )}
      {p.evidence && p.evidence !== v.evidence && (
        <div className="previous-quote">
          was quoted as <q>{p.evidence}</q>
        </div>
      )}
      {p.isGap && p.gapReason && <div className="previous-quote">was a gap: {gapLabel(p.gapReason)}</div>}
    </div>
  );
}

function ReviewLine({ review: r, carried }: { review: Review; carried: boolean }) {
  const when = new Date(r.createdAt).toLocaleString();
  const what =
    r.action === 'correct' ? (
      <>
        corrected to <code>{r.correctedValue}</code>
      </>
    ) : (
      'approved'
    );
  return (
    <div className="review-line small muted" title={when}>
      {carried ? 'Carried over from the previous version: ' : ''}
      {what}
      {r.source === 'human' && ` by ${r.reviewer}`}
      {r.note && (
        <>
          {' '}
          — <em>{r.note}</em>
        </>
      )}
    </div>
  );
}
