import { createHash, randomUUID } from 'node:crypto';
import type { DocType } from '@app/core';
import { Prisma, tx, type Db, type Tx } from './client.js';
import { ConflictError, NotFoundError } from './errors.js';

export interface UploadedFile {
  bytes: Uint8Array;
  fileName?: string | null;
  mimeType?: string;
}

export interface CreatedVersion {
  documentId: string;
  versionId: string;
  versionNo: number;
  /** The run to dispatch. */
  runId: string;
  /** True when the same bytes were re-uploaded and the existing version was returned instead. */
  deduplicated: boolean;
  /** Runs of older versions cancelled by this upload (new version supersedes in-flight work). */
  supersededRunIds: string[];
}

export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/**
 * New document + version 1 + queued run in ONE transaction. Nothing here touches Redis or the
 * LLM: the caller dispatches `runId` after commit, and the reconciler covers a failed dispatch.
 */
export async function createDocument(
  db: Db,
  input: { id?: string; type: DocType; title: string; file: UploadedFile },
): Promise<CreatedVersion> {
  return tx(db, async (t) => {
    const document = await t.document.create({
      data: { id: input.id ?? randomUUID(), type: input.type, title: input.title },
    });
    const created = await insertVersion(t, document.id, 1, input.file);
    await t.document.update({ where: { id: document.id }, data: { currentVersionId: created.versionId } });
    return { documentId: document.id, ...created, deduplicated: false, supersededRunIds: [] };
  });
}

/**
 * Upload a new version. Policy when an older version is still queued/extracting: SUPERSEDE.
 * The new version becomes current immediately; older in-flight runs are marked `superseded`,
 * and a worker still holding one will fail its fenced commit and write nothing.
 * Re-uploading the current version's exact bytes is a no-op that returns that version.
 */
export async function addVersion(db: Db, documentId: string, file: UploadedFile): Promise<CreatedVersion> {
  return tx(db, async (t) => {
    await lockDocument(t, documentId);
    const hash = sha256(file.bytes);

    const current = await t.document.findUniqueOrThrow({
      where: { id: documentId },
      select: {
        currentVersion: {
          select: {
            id: true,
            versionNo: true,
            fileSha256: true,
            runs: { orderBy: { createdAt: 'desc' }, take: 1, select: { id: true } },
          },
        },
      },
    });
    const cv = current.currentVersion;
    if (cv && cv.fileSha256 === hash && cv.runs[0]) {
      return {
        documentId,
        versionId: cv.id,
        versionNo: cv.versionNo,
        runId: cv.runs[0].id,
        deduplicated: true,
        supersededRunIds: [],
      };
    }

    const agg = await t.documentVersion.aggregate({ where: { documentId }, _max: { versionNo: true } });
    const versionNo = (agg._max.versionNo ?? 0) + 1;

    const superseded = await t.$queryRaw<{ id: string }[]>`
      UPDATE extraction_runs r
         SET status = 'superseded', lease_owner = NULL, lease_expires_at = NULL, finished_at = now(),
             error_code = 'SUPERSEDED', error_message = ${`Superseded by version ${versionNo}`}
        FROM document_versions v
       WHERE r.version_id = v.id AND v.document_id = ${documentId}
         AND r.status IN ('queued', 'extracting')
      RETURNING r.id`;

    const created = await insertVersion(t, documentId, versionNo, file, hash);
    await t.document.update({ where: { id: documentId }, data: { currentVersionId: created.versionId } });
    return { documentId, ...created, deduplicated: false, supersededRunIds: superseded.map((r) => r.id) };
  });
}

/** Queue a fresh run for the current version — only allowed when its latest run failed. */
export async function retryCurrentVersion(
  db: Db,
  documentId: string,
): Promise<{ runId: string; versionId: string }> {
  return tx(db, async (t) => {
    await lockDocument(t, documentId);
    const doc = await t.document.findUniqueOrThrow({
      where: { id: documentId },
      select: {
        currentVersion: {
          select: { id: true, runs: { orderBy: { createdAt: 'desc' }, take: 1, select: { status: true } } },
        },
      },
    });
    const version = doc.currentVersion;
    if (!version) throw new NotFoundError('VERSION_NOT_FOUND', 'Document has no version');
    const last = version.runs[0];
    if (last && last.status !== 'failed' && last.status !== 'superseded') {
      throw new ConflictError(
        'NOT_RETRYABLE',
        `Extraction is ${last.status}; only failed extractions can be retried`,
      );
    }
    const run = await t.extractionRun.create({ data: { versionId: version.id } });
    return { runId: run.id, versionId: version.id };
  });
}

/** Row lock on the document: serialises version uploads, run commits and reviews for one document. */
export async function lockDocument(
  t: Tx,
  documentId: string,
  mode: 'update' | 'share' = 'update',
): Promise<void> {
  const rows = await t.$queryRaw<{ id: string }[]>`
    SELECT id FROM documents WHERE id = ${documentId}
    ${mode === 'update' ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`}`;
  if (rows.length === 0) throw new NotFoundError('DOCUMENT_NOT_FOUND', `Document ${documentId} not found`);
}

async function insertVersion(
  t: Tx,
  documentId: string,
  versionNo: number,
  file: UploadedFile,
  hash?: string,
) {
  const version = await t.documentVersion.create({
    data: { documentId, versionNo, fileSha256: hash ?? sha256(file.bytes), fileName: file.fileName ?? null },
  });
  await t.documentFile.create({
    data: {
      versionId: version.id,
      bytes: Buffer.from(file.bytes),
      mimeType: file.mimeType ?? 'application/pdf',
      sizeBytes: file.bytes.byteLength,
    },
  });
  const run = await t.extractionRun.create({ data: { versionId: version.id } });
  return { versionId: version.id, versionNo, runId: run.id };
}
