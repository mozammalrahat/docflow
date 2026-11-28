import { z } from 'zod';

/**
 * HTTP contract shared by the API (which validates/serialises with it) and the web app (which
 * types its fetches with it). The web app depends on this package only — never on db/queue.
 */

export const DocType = z.enum(['invoice', 'lease', 'market_report']);
export type DocType = z.infer<typeof DocType>;

/** Document status as exposed by the API (derived from the current version's latest extraction run). */
export const DocumentStatus = z.enum(['queued', 'extracting', 'extracted', 'failed']);
export type DocumentStatus = z.infer<typeof DocumentStatus>;

/** Per-version status; `superseded` appears only on history (a newer version replaced in-flight work). */
export const VersionStatus = z.enum(['queued', 'extracting', 'succeeded', 'failed', 'superseded']);
export type VersionStatus = z.infer<typeof VersionStatus>;

export const ReviewState = z.enum(['pending', 'approved', 'corrected']);
export type ReviewState = z.infer<typeof ReviewState>;

export const ChangeKind = z.enum(['initial', 'unchanged', 'changed', 'added']);
export type ChangeKind = z.infer<typeof ChangeKind>;

export const Progress = z.object({
  total: z.number().int(),
  pending: z.number().int(),
  approved: z.number().int(),
  corrected: z.number().int(),
  carriedOver: z.number().int(),
  gaps: z.number().int(),
});
export type Progress = z.infer<typeof Progress>;

export const RunInfo = z.object({
  status: VersionStatus,
  attempt: z.number().int(),
  maxAttempts: z.number().int(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  model: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
});
export type RunInfo = z.infer<typeof RunInfo>;

export const DocumentListItem = z.object({
  id: z.string(),
  type: DocType,
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  currentVersionNo: z.number().int().nullable(),
  status: DocumentStatus,
  run: RunInfo.nullable(),
  progress: Progress,
});
export type DocumentListItem = z.infer<typeof DocumentListItem>;

/**
 * One page of the review list, newest first. Pass `nextCursor` back as `?cursor=` for the next
 * (older) page; it is null on the last page. `total` counts all documents.
 */
export const DocumentList = z.object({
  documents: z.array(DocumentListItem),
  nextCursor: z.string().nullable(),
  total: z.number().int(),
});

export const DocumentListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
});
export type DocumentListQuery = z.infer<typeof DocumentListQuery>;
export type DocumentList = z.infer<typeof DocumentList>;

export const Review = z.object({
  id: z.string(),
  action: z.enum(['approve', 'correct']),
  correctedValue: z.string().nullable(),
  note: z.string().nullable(),
  reviewer: z.string(),
  source: z.enum(['human', 'carry_over']),
  createdAt: z.string(),
});
export type Review = z.infer<typeof Review>;

export const PreviousValue = z.object({
  id: z.string(),
  versionNo: z.number().int(),
  isGap: z.boolean(),
  value: z.string().nullable(),
  effectiveValue: z.string().nullable(),
  evidence: z.string().nullable(),
  gapReason: z.string().nullable(),
  review: Review.nullable(),
});
export type PreviousValue = z.infer<typeof PreviousValue>;

export const ExtractedValue = z.object({
  id: z.string(),
  fieldKey: z.string(),
  fieldType: z.enum(['string', 'date', 'money', 'number', 'percent']),
  isGap: z.boolean(),
  /** Canonical extracted value (never changed by reviews). */
  value: z.string().nullable(),
  /** As the model wrote it, before normalisation. */
  rawValue: z.string().nullable(),
  /** What downstream should trust: the correction if any, else `value`. */
  effectiveValue: z.string().nullable(),
  evidence: z.string().nullable(),
  /** [start, end) offsets into the version's `text`, for highlighting. */
  evidenceStart: z.number().int().nullable(),
  evidenceEnd: z.number().int().nullable(),
  gapReason: z.string().nullable(),
  gapDetail: z.string().nullable(),
  consistency: z.enum(['ok', 'value_not_in_evidence']).nullable(),
  changeKind: ChangeKind,
  reviewState: ReviewState,
  reviewCarried: z.boolean(),
  latestReview: Review.nullable(),
  reviewHistory: z.array(Review),
  previous: PreviousValue.nullable(),
});
export type ExtractedValue = z.infer<typeof ExtractedValue>;

export const VersionDetail = z.object({
  versionNo: z.number().int(),
  isCurrent: z.boolean(),
  fileName: z.string().nullable(),
  createdAt: z.string(),
  status: VersionStatus,
  run: RunInfo.nullable(),
  text: z.string().nullable(),
  values: z.array(ExtractedValue),
  progress: Progress,
});
export type VersionDetail = z.infer<typeof VersionDetail>;

export const DocumentDetail = z.object({
  id: z.string(),
  type: DocType,
  title: z.string(),
  status: DocumentStatus,
  currentVersionNo: z.number().int().nullable(),
  versions: z.array(
    z.object({
      versionNo: z.number().int(),
      status: VersionStatus,
      createdAt: z.string(),
      isCurrent: z.boolean(),
    }),
  ),
  version: VersionDetail.nullable(),
});
export type DocumentDetail = z.infer<typeof DocumentDetail>;

export const DocumentProgress = Progress.extend({ versionNo: z.number().int().nullable() });
export type DocumentProgress = z.infer<typeof DocumentProgress>;

export const UploadAccepted = z.object({
  id: z.string(),
  versionNo: z.number().int(),
  status: DocumentStatus,
  deduplicated: z.boolean(),
  supersededRuns: z.number().int(),
});
export type UploadAccepted = z.infer<typeof UploadAccepted>;

export const RetryAccepted = z.object({ id: z.string(), status: DocumentStatus });
export type RetryAccepted = z.infer<typeof RetryAccepted>;

export const ReviewRequest = z.discriminatedUnion('action', [
  z.object({ action: z.literal('approve'), note: z.string().max(2000).optional() }),
  z.object({
    action: z.literal('correct'),
    value: z.string().trim().min(1, 'A corrected value is required').max(500),
    note: z.string().max(2000).optional(),
  }),
]);
export type ReviewRequest = z.infer<typeof ReviewRequest>;

export const ReviewAccepted = z.object({
  reviewId: z.string(),
  valueId: z.string(),
  reviewState: z.enum(['approved', 'corrected']),
  replayed: z.boolean(),
});
export type ReviewAccepted = z.infer<typeof ReviewAccepted>;

export const ApiError = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
export type ApiError = z.infer<typeof ApiError>;

export const HealthResponse = z.object({
  status: z.enum(['ok', 'degraded', 'down']),
  checks: z.record(z.string(), z.enum(['up', 'down'])),
});
export type HealthResponse = z.infer<typeof HealthResponse>;
