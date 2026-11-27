import type * as C from '@app/contracts';
import type {
  DocumentDetail,
  DocumentSummary,
  ReviewView,
  RunSummary,
  ValueView,
  VersionView,
} from '@app/db';

/** db read models → HTTP DTOs (dates to ISO strings, internal names to contract names). */

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export const toRun = (r: RunSummary | null): C.RunInfo | null =>
  r && {
    status: r.status,
    attempt: r.attempt,
    maxAttempts: r.maxAttempts,
    errorCode: r.errorCode,
    errorMessage: r.errorMessage,
    model: r.model,
    startedAt: iso(r.startedAt),
    finishedAt: iso(r.finishedAt),
  };

export const toListItem = (d: DocumentSummary): C.DocumentListItem => ({
  id: d.id,
  type: d.type as C.DocType,
  title: d.title,
  createdAt: d.createdAt.toISOString(),
  updatedAt: d.updatedAt.toISOString(),
  currentVersionNo: d.currentVersionNo,
  status: d.status,
  run: toRun(d.run),
  progress: d.progress,
});

const toReview = (r: ReviewView | null): C.Review | null =>
  r && { ...r, createdAt: r.createdAt.toISOString() };

const toValue = (v: ValueView): C.ExtractedValue => ({
  id: v.id,
  fieldKey: v.fieldKey,
  fieldType: v.fieldType as C.ExtractedValue['fieldType'],
  isGap: v.isGap,
  value: v.normalizedValue,
  rawValue: v.rawValue,
  effectiveValue: v.effectiveValue,
  evidence: v.evidence,
  evidenceStart: v.evidenceStart,
  evidenceEnd: v.evidenceEnd,
  gapReason: v.gapReason,
  gapDetail: v.gapDetail,
  consistency: v.consistency as C.ExtractedValue['consistency'],
  changeKind: v.changeKind as C.ChangeKind,
  reviewState: v.reviewState,
  reviewCarried: v.reviewCarried,
  latestReview: toReview(v.latestReview),
  reviewHistory: v.reviewHistory.map((r) => toReview(r)!),
  previous: v.previous && {
    id: v.previous.id,
    versionNo: v.previous.versionNo,
    isGap: v.previous.isGap,
    value: v.previous.normalizedValue,
    effectiveValue: v.previous.effectiveValue,
    evidence: v.previous.evidence,
    gapReason: v.previous.gapReason,
    review: toReview(v.previous.review),
  },
});

const toVersion = (v: VersionView): C.VersionDetail => ({
  versionNo: v.versionNo,
  isCurrent: v.isCurrent,
  fileName: v.fileName,
  createdAt: v.createdAt.toISOString(),
  status: v.status,
  run: toRun(v.run),
  text: v.parsedText,
  values: v.values.map(toValue),
  progress: v.progress,
});

export const toDetail = (d: DocumentDetail): C.DocumentDetail => ({
  id: d.id,
  type: d.type as C.DocType,
  title: d.title,
  status: d.status,
  currentVersionNo: d.currentVersionNo,
  versions: d.versions.map((v) => ({ ...v, createdAt: v.createdAt.toISOString() })),
  version: d.version && toVersion(d.version),
});
