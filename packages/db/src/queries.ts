import {
  computeProgress,
  documentStatusFromRun,
  effectiveValue,
  type DocumentStatus,
  type Progress,
  type RunStatus,
} from '@app/core';
import { Prisma, type Db, type Tx } from './client.js';
import { NotFoundError } from './errors.js';

/** Status of one version: its latest run's status (`superseded` is visible on history). */
export type VersionStatus = RunStatus;

export interface RunSummary {
  status: RunStatus;
  attempt: number;
  maxAttempts: number;
  errorCode: string | null;
  errorMessage: string | null;
  model: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export interface DocumentSummary {
  id: string;
  type: string;
  title: string;
  createdAt: Date;
  updatedAt: Date;
  currentVersionNo: number | null;
  status: DocumentStatus;
  run: RunSummary | null;
  progress: Progress;
}

const runSelect = {
  status: true,
  attempt: true,
  maxAttempts: true,
  errorCode: true,
  errorMessage: true,
  model: true,
  startedAt: true,
  finishedAt: true,
} as const;

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

/** Position after the last row of a page: newest first, ties broken by id. */
export interface ListCursor {
  createdAt: Date;
  id: string;
}

export interface DocumentPage {
  documents: DocumentSummary[];
  /** Pass back to get the next (older) page; null on the last page. */
  nextCursor: ListCursor | null;
  /** All documents, for "showing x–y of N". */
  total: number;
}

interface ListRow {
  id: string;
  type: string;
  title: string;
  created_at: Date;
  updated_at: Date;
  version_no: number | null;
  run_status: RunStatus | null;
  attempt: number | null;
  max_attempts: number | null;
  error_code: string | null;
  error_message: string | null;
  model: string | null;
  started_at: Date | null;
  finished_at: Date | null;
  total: number;
  pending: number;
  approved: number;
  corrected: number;
  carried_over: number;
  gaps: number;
}

/**
 * One page of the review list, newest first, in ONE statement whose cost depends on the page size,
 * never on how many documents exist:
 *  - keyset pagination on (created_at, id), served by `documents_created_at_id_idx`, so deep pages
 *    cost the same as the first (no OFFSET scan);
 *  - the latest run and the progress counts are computed per row in SQL (LATERAL subqueries over
 *    indexed lookups), so no values are shipped to the API and no relation-loading query ever
 *    binds one parameter per document (the old list hit Postgres's 32,767-parameter limit).
 * Progress buckets match `computeProgress` in @app/core exactly (see the db integration test).
 */
export async function listDocuments(
  db: Db,
  opts: { limit?: number; cursor?: ListCursor | null } = {},
): Promise<DocumentPage> {
  const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? DEFAULT_PAGE_SIZE)), MAX_PAGE_SIZE);
  const after = opts.cursor
    ? Prisma.sql`WHERE (d.created_at, d.id) < (${opts.cursor.createdAt}::timestamptz, ${opts.cursor.id})`
    : Prisma.empty;

  const [rows, [count]] = await Promise.all([
    db.$queryRaw<ListRow[]>`
      SELECT d.id, d.type::text AS type, d.title, d.created_at, d.updated_at, v.version_no,
             r.status::text AS run_status, r.attempt, r.max_attempts, r.error_code, r.error_message,
             r.model, r.started_at, r.finished_at,
             coalesce(p.total, 0)::int        AS total,
             coalesce(p.pending, 0)::int      AS pending,
             coalesce(p.approved, 0)::int     AS approved,
             coalesce(p.corrected, 0)::int    AS corrected,
             coalesce(p.carried_over, 0)::int AS carried_over,
             coalesce(p.gaps, 0)::int         AS gaps
        FROM documents d
        LEFT JOIN document_versions v ON v.id = d.current_version_id
        LEFT JOIN LATERAL (
              SELECT status, attempt, max_attempts, error_code, error_message, model, started_at, finished_at
                FROM extraction_runs WHERE version_id = v.id
               ORDER BY created_at DESC LIMIT 1) r ON true
        LEFT JOIN LATERAL (
              SELECT count(*) AS total,
                     count(*) FILTER (WHERE review_state = 'pending')                         AS pending,
                     count(*) FILTER (WHERE review_state <> 'pending' AND review_carried)     AS carried_over,
                     count(*) FILTER (WHERE review_state = 'approved' AND NOT review_carried)  AS approved,
                     count(*) FILTER (WHERE review_state = 'corrected' AND NOT review_carried) AS corrected,
                     count(*) FILTER (WHERE is_gap)                                           AS gaps
                FROM extracted_values WHERE version_id = v.id) p ON true
        ${after}
       ORDER BY d.created_at DESC, d.id DESC
       LIMIT ${limit + 1}`,
    db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM documents`,
  ]);

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    documents: page.map((r) => ({
      id: r.id,
      type: r.type,
      title: r.title,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      currentVersionNo: r.version_no,
      status: r.run_status ? documentStatusFromRun(r.run_status) : 'queued',
      run: r.run_status
        ? {
            status: r.run_status,
            attempt: r.attempt!,
            maxAttempts: r.max_attempts!,
            errorCode: r.error_code,
            errorMessage: r.error_message,
            model: r.model,
            startedAt: r.started_at,
            finishedAt: r.finished_at,
          }
        : null,
      progress: {
        total: r.total,
        pending: r.pending,
        approved: r.approved,
        corrected: r.corrected,
        carriedOver: r.carried_over,
        gaps: r.gaps,
      },
    })),
    nextCursor: rows.length > limit && last ? { createdAt: last.created_at, id: last.id } : null,
    total: count?.n ?? 0,
  };
}

export interface ReviewView {
  id: string;
  action: 'approve' | 'correct';
  correctedValue: string | null;
  note: string | null;
  reviewer: string;
  source: 'human' | 'carry_over';
  createdAt: Date;
}

export interface PreviousValueView {
  id: string;
  versionNo: number;
  isGap: boolean;
  normalizedValue: string | null;
  effectiveValue: string | null;
  evidence: string | null;
  gapReason: string | null;
  review: ReviewView | null;
}

export interface ValueView {
  id: string;
  fieldKey: string;
  fieldType: string;
  isGap: boolean;
  rawValue: string | null;
  normalizedValue: string | null;
  effectiveValue: string | null;
  evidence: string | null;
  evidenceStart: number | null;
  evidenceEnd: number | null;
  gapReason: string | null;
  gapDetail: string | null;
  consistency: string | null;
  changeKind: string;
  reviewState: 'pending' | 'approved' | 'corrected';
  reviewCarried: boolean;
  latestReview: ReviewView | null;
  reviewHistory: ReviewView[];
  previous: PreviousValueView | null;
}

export interface VersionView {
  id: string;
  versionNo: number;
  isCurrent: boolean;
  fileName: string | null;
  createdAt: Date;
  status: VersionStatus;
  run: RunSummary | null;
  parsedText: string | null;
  values: ValueView[];
  progress: Progress;
}

export interface DocumentDetail {
  id: string;
  type: string;
  title: string;
  status: DocumentStatus;
  currentVersionNo: number | null;
  versions: { versionNo: number; status: VersionStatus; createdAt: Date; isCurrent: boolean }[];
  /** The version being viewed (current unless a specific one was requested). */
  version: VersionView | null;
}

const reviewSelect = {
  id: true,
  action: true,
  correctedValue: true,
  note: true,
  reviewer: true,
  source: true,
  createdAt: true,
} as const;

/**
 * The document, its version list and one version's full view, read from ONE snapshot
 * (REPEATABLE READ), so a version committed mid-request can't make the response disagree with
 * itself (e.g. `version` describing a version that `versions` doesn't list yet).
 */
export function getDocument(db: Db, documentId: string, versionNo?: number): Promise<DocumentDetail> {
  return db.$transaction((t) => readDocument(t, documentId, versionNo), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    maxWait: 5_000,
    timeout: 15_000,
  });
}

async function readDocument(db: Tx, documentId: string, versionNo?: number): Promise<DocumentDetail> {
  const doc = await db.document.findUnique({
    where: { id: documentId },
    select: {
      id: true,
      type: true,
      title: true,
      currentVersionId: true,
      versions: {
        orderBy: { versionNo: 'asc' },
        select: {
          id: true,
          versionNo: true,
          createdAt: true,
          runs: { orderBy: { createdAt: 'desc' }, take: 1, select: { status: true } },
        },
      },
    },
  });
  if (!doc) throw new NotFoundError('DOCUMENT_NOT_FOUND', `Document ${documentId} not found`);

  const versions = doc.versions.map((v) => ({
    versionNo: v.versionNo,
    status: (v.runs[0]?.status ?? 'queued') as VersionStatus,
    createdAt: v.createdAt,
    isCurrent: v.id === doc.currentVersionId,
  }));
  const current = doc.versions.find((v) => v.id === doc.currentVersionId) ?? null;
  const target =
    versionNo === undefined ? current : (doc.versions.find((v) => v.versionNo === versionNo) ?? null);
  if (versionNo !== undefined && !target) {
    throw new NotFoundError('VERSION_NOT_FOUND', `Version ${versionNo} of ${documentId} not found`);
  }
  const currentRunStatus = current?.runs[0]?.status;

  return {
    id: doc.id,
    type: doc.type,
    title: doc.title,
    status: currentRunStatus ? documentStatusFromRun(currentRunStatus) : 'queued',
    currentVersionNo: current?.versionNo ?? null,
    versions,
    version: target ? await getVersionView(db, target.id, target.id === doc.currentVersionId) : null,
  };
}

async function getVersionView(db: Tx, versionId: string, isCurrent: boolean): Promise<VersionView> {
  const v = await db.documentVersion.findUniqueOrThrow({
    where: { id: versionId },
    select: {
      id: true,
      versionNo: true,
      fileName: true,
      createdAt: true,
      parsedText: true,
      runs: { orderBy: { createdAt: 'desc' }, take: 1, select: runSelect },
      values: {
        orderBy: { position: 'asc' },
        include: {
          latestReview: { select: reviewSelect },
          reviews: { orderBy: { createdAt: 'asc' }, select: reviewSelect },
          previousValue: {
            select: {
              id: true,
              isGap: true,
              normalizedValue: true,
              evidence: true,
              gapReason: true,
              version: { select: { versionNo: true } },
              latestReview: { select: reviewSelect },
            },
          },
        },
      },
    },
  });
  const run = v.runs[0] ?? null;
  return {
    id: v.id,
    versionNo: v.versionNo,
    isCurrent,
    fileName: v.fileName,
    createdAt: v.createdAt,
    status: run?.status ?? 'queued',
    run,
    parsedText: v.parsedText,
    progress: computeProgress(v.values),
    values: v.values.map((x) => ({
      id: x.id,
      fieldKey: x.fieldKey,
      fieldType: x.fieldType,
      isGap: x.isGap,
      rawValue: x.rawValue,
      normalizedValue: x.normalizedValue,
      effectiveValue: effectiveValue(x.normalizedValue, x.latestReview),
      evidence: x.evidence,
      evidenceStart: x.evidenceStart,
      evidenceEnd: x.evidenceEnd,
      gapReason: x.gapReason,
      gapDetail: x.gapDetail,
      consistency: x.consistency,
      changeKind: x.changeKind,
      reviewState: x.reviewState,
      reviewCarried: x.reviewCarried,
      latestReview: x.latestReview,
      reviewHistory: x.reviews,
      previous: x.previousValue
        ? {
            id: x.previousValue.id,
            versionNo: x.previousValue.version.versionNo,
            isGap: x.previousValue.isGap,
            normalizedValue: x.previousValue.normalizedValue,
            effectiveValue: effectiveValue(x.previousValue.normalizedValue, x.previousValue.latestReview),
            evidence: x.previousValue.evidence,
            gapReason: x.previousValue.gapReason,
            review: x.previousValue.latestReview,
          }
        : null,
    })),
  };
}

export async function getProgress(
  db: Db,
  documentId: string,
): Promise<Progress & { versionNo: number | null }> {
  const doc = await db.document.findUnique({
    where: { id: documentId },
    select: {
      currentVersion: {
        select: {
          versionNo: true,
          values: { select: { reviewState: true, reviewCarried: true, isGap: true } },
        },
      },
    },
  });
  if (!doc) throw new NotFoundError('DOCUMENT_NOT_FOUND', `Document ${documentId} not found`);
  return {
    versionNo: doc.currentVersion?.versionNo ?? null,
    ...computeProgress(doc.currentVersion?.values ?? []),
  };
}

export async function getVersionFile(
  db: Db,
  documentId: string,
  versionNo: number,
): Promise<{ bytes: Uint8Array; mimeType: string; fileName: string | null }> {
  const v = await db.documentVersion.findUnique({
    where: { documentId_versionNo: { documentId, versionNo } },
    select: { fileName: true, file: { select: { bytes: true, mimeType: true } } },
  });
  if (!v?.file)
    throw new NotFoundError('VERSION_NOT_FOUND', `Version ${versionNo} of ${documentId} not found`);
  return { bytes: new Uint8Array(v.file.bytes), mimeType: v.file.mimeType, fileName: v.fileName };
}

/** Readiness probe for the API. */
export async function ping(db: Db): Promise<boolean> {
  try {
    await db.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}
