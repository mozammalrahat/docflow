import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import * as C from '@app/contracts';
import {
  addVersion,
  createDocument,
  getDocument,
  getProgress,
  getVersionFile,
  listDocuments,
  retryCurrentVersion,
} from '@app/db';
import type { AppDeps } from '../app.js';
import { HttpError } from '../errors.js';
import { toDetail, toListItem } from '../serialize.js';
import { PDF_MIME, readPdfUpload } from '../upload.js';

const IdParams = z.object({ id: z.string().min(1).max(200) });
const VersionParams = IdParams.extend({ versionNo: z.coerce.number().int().positive() });

export function documentRoutes(app: FastifyInstance, deps: AppDeps): void {
  const { db, dispatch } = deps;

  /**
   * Upload a new document. Responds as soon as the document, version 1 and a queued run are
   * committed to Postgres — it never waits for parsing, the LLM, or even Redis.
   */
  app.post('/documents', async (req, reply) => {
    const { fields, file } = await readPdfUpload(req);
    const type = C.DocType.safeParse(fields.type);
    if (!type.success) {
      throw new HttpError(400, 'INVALID_TYPE', `"type" must be one of: ${C.DocType.options.join(', ')}`);
    }
    const title = (fields.title?.trim() || file.fileName.replace(/\.pdf$/i, '') || 'Untitled').slice(0, 300);

    const created = await createDocument(db, { type: type.data, title, file });
    dispatch(created.runId);
    const res: C.UploadAccepted = {
      id: created.documentId,
      versionNo: created.versionNo,
      status: 'queued',
      deduplicated: false,
      supersededRuns: 0,
    };
    return reply.status(202).header('location', `/documents/${created.documentId}`).send(res);
  });

  /**
   * Upload a new version. It supersedes any in-flight extraction of older versions; re-sending the
   * current version's exact bytes is a no-op (200) rather than a new version.
   */
  app.post('/documents/:id/versions', async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    const { file } = await readPdfUpload(req);
    const created = await addVersion(db, id, file);
    if (!created.deduplicated) dispatch(created.runId);
    const detail = created.deduplicated ? await getDocument(db, id) : null;
    const res: C.UploadAccepted = {
      id,
      versionNo: created.versionNo,
      status: detail?.status ?? 'queued',
      deduplicated: created.deduplicated,
      supersededRuns: created.supersededRunIds.length,
    };
    return reply.status(created.deduplicated ? 200 : 202).send(res);
  });

  app.get('/documents', async (): Promise<C.DocumentList> => ({
    documents: (await listDocuments(db)).map(toListItem),
  }));

  app.get('/documents/:id', async (req): Promise<C.DocumentDetail> => {
    const { id } = IdParams.parse(req.params);
    return toDetail(await getDocument(db, id));
  });

  /** Any version, including superseded history. Read-only. */
  app.get('/documents/:id/versions/:versionNo', async (req): Promise<C.DocumentDetail> => {
    const { id, versionNo } = VersionParams.parse(req.params);
    return toDetail(await getDocument(db, id, versionNo));
  });

  app.get('/documents/:id/versions/:versionNo/file', async (req, reply) => {
    const { id, versionNo } = VersionParams.parse(req.params);
    const f = await getVersionFile(db, id, versionNo);
    const name = (f.fileName ?? `${id}-v${versionNo}.pdf`).replace(/[^\w.-]/g, '_');
    // Uploads are accepted on their bytes, so they are always served as PDF — never with a
    // client-declared type (rows stored before this fix may hold one). The file shares the app's
    // origin, so the browser must not sniff it into anything else. (No CSP sandbox: Chrome then
    // refuses to show the PDF inline, and a nosniff PDF can't run script in our origin anyway.)
    return reply
      .header('content-type', PDF_MIME)
      .header('x-content-type-options', 'nosniff')
      .header('content-disposition', `inline; filename="${name}"`)
      .send(Buffer.from(f.bytes));
  });

  app.get('/documents/:id/progress', async (req): Promise<C.DocumentProgress> => {
    const { id } = IdParams.parse(req.params);
    return getProgress(db, id);
  });

  /** Retry a failed extraction of the current version (409 unless the latest run failed). */
  app.post('/documents/:id/retry', async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    const { runId } = await retryCurrentVersion(db, id);
    dispatch(runId);
    const res: C.RetryAccepted = { id, status: 'queued' };
    return reply.status(202).send(res);
  });
}
