import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type * as C from '@app/contracts';
import { FIELD_CATALOGUE, normalizeWithMap, validateExtraction, type LlmCandidate } from '@app/core';
import { claimRun, commitRun, createDb, failRun, saveParsedText, type Db } from '@app/db';
import { buildApp } from '../../src/app.js';
import { TEST_DATABASE_URL } from './env.js';

const repo = (p: string) => fileURLToPath(new URL(`../../../../${p}`, import.meta.url));
const pdf = (name: string) => readFileSync(repo(`fixtures/documents/${name}.pdf`));
const text = (name: string) => readFileSync(repo(`packages/core/test/fixtures/${name}.txt`), 'utf8');

const db: Db = createDb({ url: TEST_DATABASE_URL });
const dispatched: string[] = [];
let redisUp = true;
const app = buildApp(
  { db, dispatch: (runId) => void dispatched.push(runId), redisUp: async () => redisUp },
  { logger: false },
);

/** Minimal multipart encoder (keeps the test independent of inject's FormData support). */
function multipart(fields: Record<string, string>, file?: { name: string; bytes: Buffer; type?: string }) {
  const boundary = '----test' + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  if (file) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\n` +
          `Content-Type: ${file.type ?? 'application/pdf'}\r\n\r\n`,
      ),
      file.bytes,
      Buffer.from('\r\n'),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

async function upload(type = 'invoice', name = 'invoice-001') {
  return app.inject({
    method: 'POST',
    url: '/documents',
    ...multipart({ type }, { name: `${name}.pdf`, bytes: pdf(name) }),
  });
}

const c = (value: string | null, evidence: string | null): LlmCandidate => ({
  value,
  evidence,
  gap_reason: null,
});
const V1 = {
  invoice_number: c('INV-2025-0847', 'Invoice Number: INV-2025-0847'),
  issue_date: c('2025-09-14', 'Issue Date: 2025-09-14'),
  due_date: c('2025-10-14', 'Due Date: 2025-10-14'),
  vendor_name: c('MERIDIAN OFFICE SUPPLIES LLC', 'MERIDIAN OFFICE SUPPLIES LLC'),
  total_amount: c('5230.29', 'Total Due: $5,230.29'),
};
const V2 = {
  ...V1,
  due_date: c('2025-11-13', 'Due Date: 2025-11-13'),
  total_amount: c('6126.45', 'Total Due: $6,126.45'),
};

/** Stand-in for the worker: claim the latest dispatched run and commit an extraction. */
async function extractLatest(fixture: string, llm: Record<string, LlmCandidate>) {
  const claim = (await claimRun(db, dispatched.at(-1)!, 'test', 60_000))!;
  const t = text(fixture);
  await saveParsedText(db, claim.versionId, { text: t, parserVersion: 'test', pageCount: 1 });
  const norm = normalizeWithMap(t);
  const fields = validateExtraction(FIELD_CATALOGUE.invoice, new Map(Object.entries(llm)), norm);
  await commitRun(db, { claim, fields, text: norm, model: 'fake' });
}

const getDoc = async (id: string) => (await app.inject({ url: `/documents/${id}` })).json<C.DocumentDetail>();

beforeEach(async () => {
  dispatched.length = 0;
  redisUp = true;
  await db.$executeRawUnsafe(
    'TRUNCATE value_reviews, extracted_values, llm_calls, extraction_runs, document_files, document_versions, documents CASCADE',
  );
});

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

describe('POST /documents', () => {
  it('accepts a PDF immediately (202) with a queued status and dispatches its run', async () => {
    const res = await upload();
    expect(res.statusCode).toBe(202);
    const body = res.json<C.UploadAccepted>();
    expect(body).toMatchObject({ versionNo: 1, status: 'queued', deduplicated: false });
    expect(res.headers.location).toBe(`/documents/${body.id}`);
    expect(dispatched).toHaveLength(1);
    expect((await getDoc(body.id)).title).toBe('invoice-001');
  });

  it.each([
    ['unknown type', () => upload('receipt'), 400, 'INVALID_TYPE'],
    [
      'a non-PDF file',
      () =>
        app.inject({
          method: 'POST',
          url: '/documents',
          ...multipart(
            { type: 'invoice' },
            { name: 'x.pdf', bytes: Buffer.from('hello'), type: 'application/pdf' },
          ),
        }),
      415,
      'NOT_A_PDF',
    ],
    [
      'no file',
      () => app.inject({ method: 'POST', url: '/documents', ...multipart({ type: 'invoice' }) }),
      400,
      'FILE_REQUIRED',
    ],
    [
      'a JSON body',
      () => app.inject({ method: 'POST', url: '/documents', payload: { type: 'invoice' } }),
      415,
      'UNSUPPORTED_MEDIA_TYPE',
    ],
  ])('rejects %s', async (_label, send, status, code) => {
    const res = await send();
    expect(res.statusCode).toBe(status);
    expect(res.json<C.ApiError>().error.code).toBe(code);
    expect(dispatched).toHaveLength(0);
  });
});

describe('GET /documents and /documents/:id', () => {
  it('lists documents with status, version and progress', async () => {
    const { id } = (await upload()).json<C.UploadAccepted>();
    const list = (await app.inject({ url: '/documents' })).json<C.DocumentList>();
    expect(list.documents).toEqual([
      expect.objectContaining({
        id,
        status: 'queued',
        currentVersionNo: 1,
        progress: expect.objectContaining({ total: 0 }),
      }),
    ]);
    expect(list).toMatchObject({ total: 1, nextCursor: null });
  });

  it('pages the list with an opaque cursor and validates paging input', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await upload()).json<C.UploadAccepted>().id);

    const seen: string[] = [];
    let url = '/documents?limit=2';
    for (;;) {
      const page = (await app.inject({ url })).json<C.DocumentList>();
      expect(page.total).toBe(5);
      seen.push(...page.documents.map((d) => d.id));
      if (!page.nextCursor) break;
      url = `/documents?limit=2&cursor=${encodeURIComponent(page.nextCursor)}`;
    }
    expect(seen).toEqual([...ids].reverse()); // newest first, each exactly once

    for (const bad of ['/documents?cursor=not-a-cursor', '/documents?limit=0', '/documents?limit=500']) {
      const res = await app.inject({ url: bad });
      expect(res.statusCode, bad).toBe(400);
    }
    expect((await app.inject({ url: '/documents?cursor=bm9wZQ' })).json()).toMatchObject({
      error: { code: 'INVALID_CURSOR' },
    });
  });

  it('returns values beside their evidence with offsets into that version’s text', async () => {
    const { id } = (await upload()).json<C.UploadAccepted>();
    await extractLatest('invoice-001', V1);
    const doc = await getDoc(id);
    expect(doc.status).toBe('extracted');
    const total = doc.version!.values.find((v) => v.fieldKey === 'total_amount')!;
    expect(total).toMatchObject({
      value: '5230.29',
      effectiveValue: '5230.29',
      reviewState: 'pending',
      changeKind: 'initial',
    });
    expect(doc.version!.text!.slice(total.evidenceStart!, total.evidenceEnd!)).toBe('Total Due: $5,230.29');
  });

  it('404s unknown documents and versions', async () => {
    expect((await app.inject({ url: '/documents/nope' })).statusCode).toBe(404);
    const { id } = (await upload()).json<C.UploadAccepted>();
    expect((await app.inject({ url: `/documents/${id}/versions/9` })).statusCode).toBe(404);
  });

  it('serves the original PDF of a version', async () => {
    const { id } = (await upload()).json<C.UploadAccepted>();
    const res = await app.inject({ url: `/documents/${id}/versions/1/file` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.rawPayload.equals(pdf('invoice-001'))).toBe(true);
  });

  it('never serves an upload as anything but a PDF, whatever type the client declared', async () => {
    // Passes the %PDF- sniff, but is really HTML declared as text/html: a stored-XSS attempt.
    const hostile = Buffer.from(
      '%PDF-1.4\n<html><body><script>alert(document.cookie)</script></body></html>',
    );
    const up = await app.inject({
      method: 'POST',
      url: '/documents',
      ...multipart({ type: 'invoice' }, { name: 'x.pdf', bytes: hostile, type: 'text/html' }),
    });
    expect(up.statusCode).toBe(202);
    const { id } = up.json<C.UploadAccepted>();
    const stored = await db.documentFile.findFirstOrThrow({ where: { version: { documentId: id } } });
    expect(stored.mimeType).toBe('application/pdf');

    // Rows written before the fix may still hold a declared type: the response must not echo it.
    await db.documentFile.update({ where: { versionId: stored.versionId }, data: { mimeType: 'text/html' } });
    const res = await app.inject({ url: `/documents/${id}/versions/1/file` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('POST /values/:id/review', () => {
  async function extractedValue(field: string) {
    const { id } = (await upload()).json<C.UploadAccepted>();
    await extractLatest('invoice-001', V1);
    return { docId: id, value: (await getDoc(id)).version!.values.find((v) => v.fieldKey === field)! };
  }
  const review = (valueId: string, payload: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: `/values/${valueId}/review`, payload: payload as object, headers });

  it('approves, and replays an identical request with the same Idempotency-Key', async () => {
    const { docId, value } = await extractedValue('invoice_number');
    const first = await review(value.id, { action: 'approve' }, { 'idempotency-key': 'click-123456' });
    expect(first.statusCode).toBe(201);
    const again = await review(value.id, { action: 'approve' }, { 'idempotency-key': 'click-123456' });
    expect(again.statusCode).toBe(200);
    expect(again.json<C.ReviewAccepted>()).toMatchObject({
      reviewId: first.json<C.ReviewAccepted>().reviewId,
      replayed: true,
    });
    const progress = (await app.inject({ url: `/documents/${docId}/progress` })).json<C.DocumentProgress>();
    expect(progress).toMatchObject({ versionNo: 1, total: 5, approved: 1, pending: 4 });
  });

  it('stores a correction beside the extracted value', async () => {
    const { docId, value } = await extractedValue('total_amount');
    const res = await review(value.id, { action: 'correct', value: '$5,320.29', note: 'typo in total' });
    expect(res.statusCode).toBe(201);
    const after = (await getDoc(docId)).version!.values.find((v) => v.id === value.id)!;
    expect(after).toMatchObject({
      value: '5230.29',
      effectiveValue: '5320.29',
      reviewState: 'corrected',
      latestReview: { note: 'typo in total', source: 'human' },
    });
  });

  it.each([
    ['missing corrected value', { action: 'correct' }, 400],
    ['unknown action', { action: 'reject' }, 400],
    ['invalid money', { action: 'correct', value: 'five' }, 422],
  ])('rejects %s', async (_label, body, status) => {
    const { value } = await extractedValue('total_amount');
    expect((await review(value.id, body)).statusCode).toBe(status);
  });

  it('404s unknown values', async () => {
    expect((await review('00000000-0000-4000-8000-000000000000', { action: 'approve' })).statusCode).toBe(
      404,
    );
  });
});

describe('re-extraction: POST /documents/:id/versions', () => {
  it('carries over unchanged reviews and leaves exactly the changed values pending', async () => {
    const { id } = (await upload()).json<C.UploadAccepted>();
    await extractLatest('invoice-001', V1);
    for (const v of (await getDoc(id)).version!.values) {
      await app.inject({ method: 'POST', url: `/values/${v.id}/review`, payload: { action: 'approve' } });
    }

    const res = await app.inject({
      method: 'POST',
      url: `/documents/${id}/versions`,
      ...multipart({}, { name: 'invoice-001.v2.pdf', bytes: pdf('invoice-001.v2') }),
    });
    expect(res.statusCode).toBe(202);
    expect(res.json<C.UploadAccepted>()).toMatchObject({ versionNo: 2, status: 'queued' });
    expect((await getDoc(id)).status).toBe('queued');

    await extractLatest('invoice-001.v2', V2);
    const doc = await getDoc(id);
    const pending = doc.version!.values.filter((v) => v.reviewState === 'pending');
    expect(pending.map((v) => v.fieldKey)).toEqual(['due_date', 'total_amount']);
    expect(pending[1]!.previous).toMatchObject({
      versionNo: 1,
      value: '5230.29',
      review: { action: 'approve' },
    });
    expect(doc.version!.progress).toMatchObject({ pending: 2, carriedOver: 3 });

    // Old version stays readable; reviewing it is refused.
    const v1 = (await app.inject({ url: `/documents/${id}/versions/1` })).json<C.DocumentDetail>();
    expect(v1.version).toMatchObject({ versionNo: 1, isCurrent: false });
    const stale = await app.inject({
      method: 'POST',
      url: `/values/${v1.version!.values[0]!.id}/review`,
      payload: { action: 'approve' },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json<C.ApiError>().error.code).toBe('VERSION_NOT_CURRENT');
  });

  it('supersedes an in-flight extraction and deduplicates identical re-uploads', async () => {
    const { id } = (await upload()).json<C.UploadAccepted>();
    await claimRun(db, dispatched[0]!, 'busy-worker', 60_000);

    const send = () =>
      app.inject({
        method: 'POST',
        url: `/documents/${id}/versions`,
        ...multipart({}, { name: 'v2.pdf', bytes: pdf('invoice-001.v2') }),
      });
    const first = await send();
    expect(first.json<C.UploadAccepted>()).toMatchObject({ versionNo: 2, supersededRuns: 1 });
    const again = await send();
    expect(again.statusCode).toBe(200);
    expect(again.json<C.UploadAccepted>()).toMatchObject({ versionNo: 2, deduplicated: true });
    expect(dispatched).toHaveLength(2);

    const doc = await getDoc(id);
    expect(doc.versions.map((v) => v.status)).toEqual(['superseded', 'queued']);
  });
});

describe('POST /documents/:id/retry', () => {
  it('is refused while queued and accepted after a failure', async () => {
    const { id } = (await upload()).json<C.UploadAccepted>();
    expect((await app.inject({ method: 'POST', url: `/documents/${id}/retry` })).statusCode).toBe(409);

    const claim = (await claimRun(db, dispatched[0]!, 'w', 60_000))!;
    await failRun(db, claim, { code: 'LLM_AUTH', message: 'bad key' });
    const failed = await getDoc(id);
    expect(failed).toMatchObject({ status: 'failed', version: { run: { errorCode: 'LLM_AUTH' } } });

    const res = await app.inject({ method: 'POST', url: `/documents/${id}/retry` });
    expect(res.statusCode).toBe(202);
    expect(dispatched).toHaveLength(2);
    expect((await getDoc(id)).status).toBe('queued');
  });
});

describe('health', () => {
  it('stays ready (degraded) without Redis, because Postgres is the system of record', async () => {
    expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
    redisUp = false;
    const res = await app.inject({ url: '/readyz' });
    expect(res.statusCode).toBe(200);
    expect(res.json<C.HealthResponse>()).toEqual({
      status: 'degraded',
      checks: { postgres: 'up', redis: 'down' },
    });
  });
});
