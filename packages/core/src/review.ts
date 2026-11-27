/** Review state of a value, denormalised from its latest review. */
export type ReviewState = 'pending' | 'approved' | 'corrected';

export interface ReviewableValue {
  reviewState: ReviewState;
  /** True when the current review was carried from the previous version (no human action since). */
  reviewCarried: boolean;
  isGap: boolean;
}

/**
 * Progress buckets are mutually exclusive and sum to `total`:
 *   carriedOver — review inherited from the previous version, untouched since
 *   approved / corrected — reviewed by a human on this version
 *   pending — needs attention (includes unreviewed gaps)
 * `gaps` is an overlapping, informational count.
 */
export interface Progress {
  total: number;
  pending: number;
  approved: number;
  corrected: number;
  carriedOver: number;
  gaps: number;
}

export function computeProgress(values: readonly ReviewableValue[]): Progress {
  const p: Progress = { total: 0, pending: 0, approved: 0, corrected: 0, carriedOver: 0, gaps: 0 };
  for (const v of values) {
    p.total++;
    if (v.isGap) p.gaps++;
    if (v.reviewState === 'pending') p.pending++;
    else if (v.reviewCarried) p.carriedOver++;
    else if (v.reviewState === 'approved') p.approved++;
    else p.corrected++;
  }
  return p;
}

/** The value a downstream consumer should trust: the reviewer's correction if any, else the extraction. */
export function effectiveValue(
  extracted: string | null,
  latestReview: { action: 'approve' | 'correct'; correctedValue: string | null } | null,
): string | null {
  return latestReview?.action === 'correct' ? latestReview.correctedValue : extracted;
}

export type RunStatus = 'queued' | 'extracting' | 'succeeded' | 'failed' | 'superseded';
export type DocumentStatus = 'queued' | 'extracting' | 'extracted' | 'failed';

/** Document status is derived from the current version's latest run — never stored, so it can't drift. */
export function documentStatusFromRun(run: RunStatus): DocumentStatus {
  switch (run) {
    case 'queued':
      return 'queued';
    case 'extracting':
      return 'extracting';
    case 'succeeded':
      return 'extracted';
    case 'failed':
      return 'failed';
    case 'superseded':
      // The current version's run is never superseded (only older versions' runs are).
      // If it ever happens, surface it as retryable rather than pretending it's in progress.
      return 'failed';
  }
}
