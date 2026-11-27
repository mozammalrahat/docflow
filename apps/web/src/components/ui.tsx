import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import type { DocumentStatus, Progress, VersionStatus } from '@app/contracts';
import { VERSION_STATUS_LABEL } from '../lib/format';

const DOC_STATUS_LABEL: Record<DocumentStatus, string> = {
  queued: 'Queued',
  extracting: 'Extracting',
  extracted: 'Extracted',
  failed: 'Failed',
};

export function StatusBadge({ status }: { status: DocumentStatus | VersionStatus }) {
  const label =
    status in DOC_STATUS_LABEL
      ? DOC_STATUS_LABEL[status as DocumentStatus]
      : VERSION_STATUS_LABEL[status as VersionStatus];
  const busy = status === 'queued' || status === 'extracting';
  return (
    <span className={`badge badge-${status}`}>
      {busy && <span className="spinner" aria-hidden />}
      {label}
    </span>
  );
}

/** Segmented bar: done (approved + corrected), carried over, still pending. */
export function ProgressBar({ progress, compact }: { progress: Progress; compact?: boolean }) {
  const { total, approved, corrected, carriedOver, pending } = progress;
  if (total === 0) return <span className="muted">—</span>;
  const pct = (n: number) => `${(n / total) * 100}%`;
  const reviewed = approved + corrected + carriedOver;
  const title = `${approved} approved, ${corrected} corrected, ${carriedOver} carried over, ${pending} pending`;
  return (
    <div className={`progress ${compact ? 'progress-compact' : ''}`} title={title}>
      <div className="progress-track" role="img" aria-label={title}>
        <span className="seg seg-approved" style={{ width: pct(approved) }} />
        <span className="seg seg-corrected" style={{ width: pct(corrected) }} />
        <span className="seg seg-carried" style={{ width: pct(carriedOver) }} />
      </div>
      <span className="progress-label">
        {reviewed}/{total} reviewed
      </span>
    </div>
  );
}

export function ProgressLegend({ progress }: { progress: Progress }) {
  return (
    <ul className="legend">
      <li>
        <span className="dot seg-approved" /> {progress.approved} approved
      </li>
      <li>
        <span className="dot seg-corrected" /> {progress.corrected} corrected
      </li>
      <li>
        <span className="dot seg-carried" /> {progress.carriedOver} carried over
      </li>
      <li>
        <span className="dot seg-pending" /> {progress.pending} pending
      </li>
      {progress.gaps > 0 && <li className="muted">{progress.gaps} without a value</li>}
    </ul>
  );
}

// ---- notices (lightweight toasts) ----

type Notice = { id: number; tone: 'info' | 'error' | 'success'; text: string };
const NoticeCtx = createContext<(tone: Notice['tone'], text: string) => void>(() => {});

export function NoticeProvider({ children }: { children: ReactNode }) {
  const [notices, setNotices] = useState<Notice[]>([]);
  const push = useCallback((tone: Notice['tone'], text: string) => {
    const id = Date.now() + Math.random();
    setNotices((n) => [...n.slice(-3), { id, tone, text }]);
    setTimeout(() => setNotices((n) => n.filter((x) => x.id !== id)), tone === 'error' ? 8000 : 4000);
  }, []);
  return (
    <NoticeCtx.Provider value={push}>
      {children}
      <div className="notices" role="status" aria-live="polite">
        {notices.map((n) => (
          <div key={n.id} className={`notice notice-${n.tone}`}>
            {n.text}
          </div>
        ))}
      </div>
    </NoticeCtx.Provider>
  );
}

export const useNotice = () => useContext(NoticeCtx);
