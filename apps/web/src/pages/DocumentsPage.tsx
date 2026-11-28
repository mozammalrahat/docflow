import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { DocumentListItem } from '@app/contracts';
import { NewVersionButton, UploadForm } from '../components/UploadForm';
import { ProgressBar, StatusBadge, useNotice } from '../components/ui';
import { LIST_PAGE_SIZE } from '../lib/api';
import { DOC_TYPE_LABEL, relativeTime } from '../lib/format';
import { useDocuments, useRetry } from '../lib/queries';

export function DocumentsPage() {
  // Cursors of the pages above the current one; the first page has no cursor.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors.at(-1);
  const docs = useDocuments(cursor);
  const pageIndex = cursors.length - 1;
  const shown = docs.data?.documents.length ?? 0;
  const from = pageIndex * LIST_PAGE_SIZE + 1;

  return (
    <div className="documents-page">
      <section className="card list-card">
        <div className="card-head">
          <h2>Documents</h2>
          {docs.isFetching && !docs.isPending && <span className="muted small">refreshing…</span>}
          {docs.data && docs.data.total > 0 && (
            <div className="pager">
              <span className="muted small">
                {from}–{from + shown - 1} of {docs.data.total}
              </span>
              <button
                type="button"
                disabled={pageIndex === 0}
                onClick={() => setCursors((c) => c.slice(0, -1))}
              >
                ← Newer
              </button>
              <button
                type="button"
                disabled={!docs.data.nextCursor || docs.isPlaceholderData}
                onClick={() => {
                  const next = docs.data?.nextCursor;
                  if (next) setCursors((c) => [...c, next]);
                }}
              >
                Older →
              </button>
            </div>
          )}
        </div>
        {docs.isPending ? (
          <p className="muted">Loading…</p>
        ) : docs.isError ? (
          <p className="error-text">Could not load documents: {docs.error.message}</p>
        ) : docs.data.documents.length === 0 ? (
          <p className="muted">No documents yet. Upload one to get started.</p>
        ) : (
          <table className="doc-table">
            <thead>
              <tr>
                <th>Document</th>
                <th>Status</th>
                <th>Review</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {docs.data.documents.map((d) => (
                <DocumentRow key={d.id} doc={d} />
              ))}
            </tbody>
          </table>
        )}
      </section>
      <UploadForm />
    </div>
  );
}

function DocumentRow({ doc }: { doc: DocumentListItem }) {
  const retry = useRetry();
  const notice = useNotice();
  const needs = doc.progress.pending;

  return (
    <tr>
      <td>
        <Link to={`/documents/${encodeURIComponent(doc.id)}`} className="doc-title">
          {doc.title}
        </Link>
        <div className="muted small">
          {DOC_TYPE_LABEL[doc.type]} · v{doc.currentVersionNo ?? '—'} · updated {relativeTime(doc.updatedAt)}
        </div>
      </td>
      <td>
        <StatusBadge status={doc.status} />
        {doc.status === 'failed' && doc.run?.errorMessage && (
          <div className="error-text small" title={doc.run.errorMessage}>
            {doc.run.errorCode}
          </div>
        )}
        {doc.status === 'extracting' && doc.run && doc.run.attempt > 1 && (
          <div className="muted small">
            attempt {doc.run.attempt} of {doc.run.maxAttempts}
          </div>
        )}
      </td>
      <td className="review-cell">
        {doc.status === 'extracted' ? (
          <>
            <ProgressBar progress={doc.progress} compact />
            {needs > 0 ? (
              <span className="needs">{needs} need review</span>
            ) : (
              <span className="all-done">All reviewed</span>
            )}
          </>
        ) : (
          <span className="muted">—</span>
        )}
      </td>
      <td className="actions">
        {doc.status === 'failed' && (
          <button
            type="button"
            className="primary"
            disabled={retry.isPending}
            onClick={() =>
              retry.mutate(doc.id, {
                onSuccess: () => notice('success', `Retrying “${doc.title}”.`),
                onError: (e) => notice('error', `Retry failed: ${e.message}`),
              })
            }
          >
            Retry
          </button>
        )}
        <NewVersionButton documentId={doc.id} />
      </td>
    </tr>
  );
}
