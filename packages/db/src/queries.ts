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

export async function listDocuments(db: Db): Promise<DocumentSummary[]> {
  const docs = await db.document.findMany({
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      type: true,
      title: true,
      createdAt: true,
      updatedAt: true,
      currentVersion: {
        select: {
          versionNo: true,
          runs: { orderBy: { createdAt: 'desc' }, take: 1, select: runSelect },
          values: { select: { reviewState: true, reviewCarried: true, isGap: true } },
        },
      },
    },
  });
  return docs.map((d) => {
    const run = d.currentVersion?.runs[0] ?? null;
    return {
      id: d.id,
      type: d.type,
      title: d.title,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      currentVersionNo: d.currentVersion?.versionNo ?? null,
      status: run ? documentStatusFromRun(run.status) : 'queued',
      run,
      progress: computeProgress(d.currentVersion?.values ?? []),
    };
  });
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
