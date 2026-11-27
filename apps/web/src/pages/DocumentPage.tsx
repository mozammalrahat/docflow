import { useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import type { DocumentDetail, ExtractedValue } from '@app/contracts';
import { EvidencePane } from '../components/EvidencePane';
import { NewVersionButton } from '../components/UploadForm';
import { ValueCard } from '../components/ValueCard';
import { ProgressBar, ProgressLegend, StatusBadge, useNotice } from '../components/ui';
import { api } from '../lib/api';
import { DOC_TYPE_LABEL, VERSION_STATUS_LABEL } from '../lib/format';
import { useDocument, useRetry } from '../lib/queries';
import { groupValues } from '../lib/review-order';

export function DocumentPage() {
  const { id = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const requested = params.get('v') ? Number(params.get('v')) : undefined;
  const doc = useDocument(id, requested);

  if (doc.isPending) return <p className="muted">Loading…</p>;
  if (doc.isError)
    return (
      <div className="card">
        <p className="error-text">Could not load this document: {doc.error.message}</p>
        <Link to="/">Back to documents</Link>
      </div>
    );

  const d = doc.data;
  const viewing = d.version;
  const readOnly = !viewing?.isCurrent;
  const setVersion = (n: number) => setParams(n === d.currentVersionNo ? {} : { v: String(n) });

  return (
    <div className="document-page">
      <div className="doc-header">
        <div>
          <Link to="/" className="small">
            ← Documents
          </Link>
          <h1>{d.title}</h1>
          <div className="muted small">
            {DOC_TYPE_LABEL[d.type]} · {d.id}
          </div>
        </div>
        <div className="doc-header-actions">
          <StatusBadge status={d.status} />
          <label className="version-select">
            Version
            <select value={viewing?.versionNo ?? ''} onChange={(e) => setVersion(Number(e.target.value))}>
              {[...d.versions].reverse().map((v) => (
                <option key={v.versionNo} value={v.versionNo}>
                  v{v.versionNo} · {VERSION_STATUS_LABEL[v.status]}
                  {v.isCurrent ? ' (current)' : ''}
                </option>
              ))}
            </select>
          </label>
          {viewing && (
            <a
              className="button"
              href={api.fileUrl(d.id, viewing.versionNo)}
              target="_blank"
              rel="noreferrer"
            >
              Original PDF
            </a>
          )}
          <NewVersionButton documentId={d.id} label="Upload new version" />
        </div>
      </div>

      {readOnly && viewing && (
        <div className="banner">
          You are viewing version {viewing.versionNo} ({VERSION_STATUS_LABEL[viewing.status].toLowerCase()}),
          which is read-only history.{' '}
          <button type="button" className="link" onClick={() => setParams({})}>
            Go to the current version (v{d.currentVersionNo})
          </button>
        </div>
      )}

      {viewing ? <VersionBody doc={d} readOnly={readOnly} onPickVersion={setVersion} /> : <p>No versions.</p>}
    </div>
  );
}

function VersionBody({
  doc,
  readOnly,
  onPickVersion,
}: {
  doc: DocumentDetail;
  readOnly: boolean;
  onPickVersion: (n: number) => void;
}) {
  const v = doc.version!;
  const retry = useRetry();
  const notice = useNotice();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const groups = useMemo(() => groupValues(v.values), [v.values]);

  if (v.status === 'queued' || v.status === 'extracting') {
    const previous = [...doc.versions]
      .reverse()
      .find((x) => x.versionNo < v.versionNo && x.status === 'succeeded');
    return (
      <div className="card center">
        <p>
          <span className="spinner" aria-hidden />{' '}
          {v.status === 'queued' ? 'Waiting for a worker…' : 'Extracting fields from the document…'}
          {v.run && v.run.attempt > 1 && ` (attempt ${v.run.attempt} of ${v.run.maxAttempts})`}
        </p>
        <p className="muted small">
          This page updates by itself. Reviews carried over from earlier versions are applied when it
          finishes.
        </p>
        {previous && (
          <button type="button" className="link" onClick={() => onPickVersion(previous.versionNo)}>
            View v{previous.versionNo} meanwhile
          </button>
        )}
      </div>
    );
  }

  if (v.status === 'failed' || v.status === 'superseded') {
    return (
      <div className="card failed">
        <h2>{v.status === 'failed' ? 'Extraction failed' : 'Extraction stopped'}</h2>
        {v.status === 'superseded' ? (
          <p>
            A newer version was uploaded while this one was being extracted, so this extraction was stopped.
          </p>
        ) : (
          <>
            <p>
              <code>{v.run?.errorCode}</code> {v.run?.errorMessage}
            </p>
            {v.run && (
              <p className="muted small">
                Gave up after attempt {v.run.attempt} of {v.run.maxAttempts}.
              </p>
            )}
            {!readOnly && (
              <button
                type="button"
                className="primary"
                disabled={retry.isPending}
                onClick={() =>
                  retry.mutate(doc.id, { onError: (e) => notice('error', `Retry failed: ${e.message}`) })
                }
              >
                {retry.isPending ? 'Retrying…' : 'Retry extraction'}
              </button>
            )}
          </>
        )}
      </div>
    );
  }

  const card = (val: ExtractedValue) => (
    <ValueCard
      key={val.id}
      value={val}
      documentId={doc.id}
      readOnly={readOnly}
      selected={selectedId === val.id}
      onSelect={() => setSelectedId(val.id)}
    />
  );

  return (
    <>
      <div className="card progress-card">
        <ProgressBar progress={v.progress} />
        <ProgressLegend progress={v.progress} />
      </div>
      <div className="review-layout">
        <section className="values-col">
          <Group
            title="Needs review"
            empty="Nothing left to review."
            items={groups.needsReview}
            render={card}
          />
          {groups.gaps.length > 0 && (
            <Group
              title="Not found"
              hint="No verified value. Confirm it is missing, or fill it in from the document."
              items={groups.gaps}
              render={card}
            />
          )}
          {groups.done.length > 0 && (
            <details className="group done-group" open={groups.needsReview.length + groups.gaps.length === 0}>
              <summary>
                <h2>Reviewed ({groups.done.length})</h2>
              </summary>
              {groups.done.map(card)}
            </details>
          )}
        </section>
        <section className="text-col card">
          <div className="card-head">
            <h2>Document text</h2>
            <span className="muted small">Highlighted passages are the quotes behind each value.</span>
          </div>
          {v.text ? (
            <EvidencePane text={v.text} values={v.values} selectedId={selectedId} onSelect={setSelectedId} />
          ) : (
            <p className="muted">No text available.</p>
          )}
        </section>
      </div>
    </>
  );
}

function Group({
  title,
  hint,
  empty,
  items,
  render,
}: {
  title: string;
  hint?: string;
  empty?: string;
  items: ExtractedValue[];
  render: (v: ExtractedValue) => JSX.Element;
}) {
  return (
    <div className="group">
      <h2>
        {title} {items.length > 0 && <span className="count">{items.length}</span>}
      </h2>
      {hint && <p className="muted small">{hint}</p>}
      {items.length === 0 && empty ? <p className="muted small">{empty}</p> : items.map(render)}
    </div>
  );
}
