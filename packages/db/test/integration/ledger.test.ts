import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ConflictError,
  LostLeaseError,
  ValidationError,
  addVersion,
  claimRun,
  commitRun,
  createDocument,
  failAttempt,
  failRun,
  getDocument,
  getProgress,
  heartbeat,
  listDocuments,
  markDispatched,
  reconcile,
  releaseRun,
  retryCurrentVersion,
  saveParsedText,
  submitReview,
  type Claim,
} from '../../src/index.js';
import { seedFixtures } from '../../src/seed.js';
import {
  FIXTURES_DIR,
  INVOICE_V1,
  INVOICE_V2,
  expireLease,
  fixtureText,
  pdf,
  resetDb,
  testDb,
  validated,
} from './helpers.js';

const db = testDb();
const LEASE = 60_000;

beforeEach(() => resetDb(db));
afterAll(() => db.$disconnect());

async function newInvoice() {
  return createDocument(db, { type: 'invoice', title: 'Invoice', file: { bytes: pdf('invoice-001') } });
}

async function extract(claim: Claim, textName: string, llm = INVOICE_V1) {
  const text = fixtureText(textName);
  await saveParsedText(db, claim.versionId, { text, parserVersion: 'test', pageCount: 1 });
  const v = validated('invoice', text, llm);
  return commitRun(db, { claim, fields: v.fields, text: v.text, model: 'fake' });
}

async function runStatus(runId: string) {
  return (await db.extractionRun.findUniqueOrThrow({ where: { id: runId } })).status;
}

describe('uploads', () => {
  it('creates document, version 1 and a queued run atomically', async () => {
    const created = await newInvoice();
    const doc = await getDocument(db, created.documentId);
    expect(doc).toMatchObject({ status: 'queued', currentVersionNo: 1 });
    expect(await runStatus(created.runId)).toBe('queued');
  });

  it('re-uploading identical bytes returns the existing version instead of minting a new one', async () => {
    const created = await newInvoice();
    const again = await addVersion(db, created.documentId, { bytes: pdf('invoice-001') });
    expect(again).toMatchObject({ deduplicated: true, versionNo: 1, runId: created.runId });
    expect(await db.documentVersion.count()).toBe(1);
  });

  it('concurrent uploads of the same new version produce exactly one version 2', async () => {
    const created = await newInvoice();
    const results = await Promise.all(
      Array.from({ length: 4 }, () => addVersion(db, created.documentId, { bytes: pdf('invoice-001.v2') })),
    );
    expect(results.filter((r) => !r.deduplicated)).toHaveLength(1);
    expect(await db.documentVersion.count()).toBe(2);
  });
});

describe('claiming and fencing', () => {
  it('lets exactly one of many concurrent claimers win', async () => {
    const { runId } = await newInvoice();
    const claims = await Promise.all(
      Array.from({ length: 8 }, (_, i) => claimRun(db, runId, `w${i}`, LEASE)),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it('never re-runs a succeeded extraction (retry / redelivery is a no-op)', async () => {
    const { runId } = await newInvoice();
    const claim = (await claimRun(db, runId, 'w1', LEASE))!;
    await extract(claim, 'invoice-001');
    expect(await claimRun(db, runId, 'w2', LEASE)).toBeNull();
    await expect(extract(claim, 'invoice-001')).rejects.toBeInstanceOf(LostLeaseError);
    expect(await db.extractedValue.count()).toBe(5);
  });

  it('rejects a commit from a worker whose lease expired and was re-claimed (fencing token)', async () => {
    const { runId } = await newInvoice();
    const stale = (await claimRun(db, runId, 'slow-worker', LEASE))!;
    expect(await claimRun(db, runId, 'other', LEASE)).toBeNull(); // live lease is respected
    await expireLease(db, runId);
    const fresh = (await claimRun(db, runId, 'other', LEASE))!;
    expect(fresh.attempt).toBe(stale.attempt + 1);

    expect(await heartbeat(db, stale, LEASE)).toBe(false);
    await expect(extract(stale, 'invoice-001')).rejects.toBeInstanceOf(LostLeaseError);
    expect(await db.extractedValue.count()).toBe(0); // rolled back entirely

    await extract(fresh, 'invoice-001');
    expect(await db.extractedValue.count()).toBe(5);
  });

  it('the database refuses a second active run for the same version, whatever the code path', async () => {
    const { versionId } = await newInvoice();
    await expect(db.extractionRun.create({ data: { versionId } })).rejects.toThrow();
  });

  it('keeps parsed text write-once', async () => {
    const { versionId } = await newInvoice();
    await saveParsedText(db, versionId, { text: 'first', parserVersion: 'a', pageCount: 1 });
    const stored = await saveParsedText(db, versionId, { text: 'second', parserVersion: 'b', pageCount: 1 });
    expect(stored).toBe('first');
  });
});

describe('failures are states', () => {
  it('requeues transient failures until the attempt budget is spent, then fails visibly', async () => {
    const { runId, documentId } = await newInvoice();
    for (let i = 1; i <= 3; i++) {
      const claim = (await claimRun(db, runId, 'w', LEASE))!;
      const outcome = await failAttempt(db, claim, { code: 'LLM_TIMEOUT', message: 'timed out' });
      expect(outcome).toBe(i < 3 ? 'requeued' : 'failed');
    }
    expect(await claimRun(db, runId, 'w', LEASE)).toBeNull();
    const doc = await getDocument(db, documentId);
    expect(doc.status).toBe('failed');
    expect(doc.version!.run).toMatchObject({ errorCode: 'LLM_TIMEOUT', attempt: 3 });
  });

  it('retry is allowed only from failed, and creates a fresh run', async () => {
    const { runId, documentId } = await newInvoice();
    await expect(retryCurrentVersion(db, documentId)).rejects.toBeInstanceOf(ConflictError);
    const claim = (await claimRun(db, runId, 'w', LEASE))!;
    await failRun(db, claim, { code: 'PDF_NO_TEXT', message: 'no text' });
    const retry = await retryCurrentVersion(db, documentId);
    expect(retry.runId).not.toBe(runId);
    expect((await getDocument(db, documentId)).status).toBe('queued');
    await expect(retryCurrentVersion(db, documentId)).rejects.toBeInstanceOf(ConflictError);
  });

  it('a graceful release does not consume the attempt budget', async () => {
    const { runId } = await newInvoice();
    for (let i = 0; i < 5; i++) {
      const claim = (await claimRun(db, runId, 'w', LEASE))!;
      expect(await releaseRun(db, claim)).toBe(true);
    }
    expect(await claimRun(db, runId, 'w', LEASE)).not.toBeNull();
  });
});

describe('reconciler (Redis lost, worker killed)', () => {
  it('requeues expired leases and fails runs that keep killing workers', async () => {
    const a = await newInvoice();
    const b = await createDocument(db, {
      type: 'lease',
      title: 'Lease',
      file: { bytes: pdf('lease-excerpt-001') },
    });

    await claimRun(db, a.runId, 'dead', LEASE);
    await expireLease(db, a.runId);
    await db.extractionRun.update({ where: { id: b.runId }, data: { maxAttempts: 1 } });
    await claimRun(db, b.runId, 'dead', LEASE);
    await expireLease(db, b.runId);

    const r = await reconcile(db, { dispatchAfterMs: 30_000, limit: 100 });
    expect(r.leader).toBe(true);
    expect(r.requeued).toEqual([a.runId]);
    expect(r.failed).toEqual([b.runId]);
    expect(r.toDispatch).toEqual([a.runId]);
    expect((await db.extractionRun.findUniqueOrThrow({ where: { id: b.runId } })).errorCode).toBe(
      'WORKER_LOST',
    );
  });

  it('re-dispatches queued runs that were never (or long ago) dispatched — the FLUSHALL path', async () => {
    const a = await newInvoice();
    expect((await reconcile(db, { dispatchAfterMs: 30_000, limit: 100 })).toDispatch).toEqual([a.runId]);
    await markDispatched(db, [a.runId]);
    expect((await reconcile(db, { dispatchAfterMs: 30_000, limit: 100 })).toDispatch).toEqual([]);
    await db.$executeRaw`UPDATE extraction_runs SET last_dispatched_at = now() - interval '1 minute'`;
    expect((await reconcile(db, { dispatchAfterMs: 30_000, limit: 100 })).toDispatch).toEqual([a.runId]);
  });

  it('elects a single leader per round', async () => {
    await newInvoice();
    const rounds = await Promise.all(
      Array.from({ length: 4 }, () => reconcile(db, { dispatchAfterMs: 30_000, limit: 100 })),
    );
    expect(rounds.filter((r) => r.leader).length).toBeGreaterThanOrEqual(1);
    // Rounds that overlapped in time can't both lead; non-leaders do nothing.
    for (const r of rounds.filter((x) => !x.leader)) expect(r.toDispatch).toEqual([]);
  });
});

describe('new version while the previous is extracting (supersede)', () => {
  it('cancels the in-flight run; the old worker writes nothing; the new version extracts', async () => {
    const v1 = await newInvoice();
    const v1Claim = (await claimRun(db, v1.runId, 'w1', LEASE))!;

    const v2 = await addVersion(db, v1.documentId, { bytes: pdf('invoice-001.v2') });
    expect(v2.supersededRunIds).toEqual([v1.runId]);
    expect(await heartbeat(db, v1Claim, LEASE)).toBe(false);
    await expect(extract(v1Claim, 'invoice-001')).rejects.toBeInstanceOf(LostLeaseError);

    const v2Claim = (await claimRun(db, v2.runId, 'w2', LEASE))!;
    await extract(v2Claim, 'invoice-001.v2', INVOICE_V2);

    const doc = await getDocument(db, v1.documentId);
    expect(doc.status).toBe('extracted');
    expect(doc.versions.map((v) => [v.versionNo, v.status])).toEqual([
      [1, 'superseded'],
      [2, 'succeeded'],
    ]);
    // No baseline (v1 never finished) → everything is new for review.
    expect(doc.version!.values.every((v) => v.changeKind === 'initial' && v.reviewState === 'pending')).toBe(
      true,
    );
  });
});

describe('review and carry-over end to end (revised invoice)', () => {
  async function reviewedV1() {
    const v1 = await newInvoice();
    await extract((await claimRun(db, v1.runId, 'w', LEASE))!, 'invoice-001');
    const doc = await getDocument(db, v1.documentId);
    for (const value of doc.version!.values) {
      if (value.fieldKey === 'vendor_name') {
        await submitReview(db, {
          valueId: value.id,
          action: 'correct',
          value: 'Meridian Office Supplies, LLC',
          note: 'legal name',
        });
      } else {
        await submitReview(db, { valueId: value.id, action: 'approve' });
      }
    }
    return v1;
  }

  it('leaves exactly the two changed values for re-review, with their previous value and review', async () => {
    const v1 = await reviewedV1();
    const v2 = await addVersion(db, v1.documentId, { bytes: pdf('invoice-001.v2') });
    await extract((await claimRun(db, v2.runId, 'w', LEASE))!, 'invoice-001.v2', INVOICE_V2);

    const doc = await getDocument(db, v1.documentId);
    const byKey = Object.fromEntries(doc.version!.values.map((v) => [v.fieldKey, v]));
    expect(doc.version!.values.filter((v) => v.reviewState === 'pending').map((v) => v.fieldKey)).toEqual([
      'due_date',
      'total_amount',
    ]);
    expect(byKey.total_amount!.previous).toMatchObject({
      versionNo: 1,
      normalizedValue: '5230.29',
      review: { action: 'approve' },
    });
    expect(byKey.vendor_name).toMatchObject({
      reviewState: 'corrected',
      reviewCarried: true,
      effectiveValue: 'Meridian Office Supplies, LLC',
      latestReview: { source: 'carry_over', note: 'legal name' },
    });

    expect(await getProgress(db, v1.documentId)).toEqual({
      versionNo: 2,
      total: 5,
      pending: 2,
      approved: 0,
      corrected: 0,
      carriedOver: 3,
      gaps: 0,
    });

    // History is intact: v1 and its human reviews remain queryable, read-only.
    const history = await getDocument(db, v1.documentId, 1);
    expect(history.version!.isCurrent).toBe(false);
    expect(history.version!.values.every((v) => v.reviewState !== 'pending' && !v.reviewCarried)).toBe(true);
    await expect(
      submitReview(db, { valueId: history.version!.values[0]!.id, action: 'approve' }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('stores a double-submitted review once (idempotency key)', async () => {
    const v1 = await newInvoice();
    await extract((await claimRun(db, v1.runId, 'w', LEASE))!, 'invoice-001');
    const value = (await getDocument(db, v1.documentId)).version!.values[0]!;
    const results = await Promise.all(
      Array.from({ length: 3 }, () =>
        submitReview(db, { valueId: value.id, action: 'approve', clientRequestId: 'k1' }),
      ),
    );
    expect(new Set(results.map((r) => r.reviewId)).size).toBe(1);
    expect(await db.valueReview.count()).toBe(1);
  });

  it('rejects corrections that are not valid for the field type', async () => {
    const v1 = await newInvoice();
    await extract((await claimRun(db, v1.runId, 'w', LEASE))!, 'invoice-001');
    const total = (await getDocument(db, v1.documentId)).version!.values.find(
      (v) => v.fieldKey === 'total_amount',
    )!;
    await expect(
      submitReview(db, { valueId: total.id, action: 'correct', value: '5,230.2.9' }),
    ).rejects.toBeInstanceOf(ValidationError);
    const ok = await submitReview(db, { valueId: total.id, action: 'correct', value: '$5,320.29' });
    expect(ok.reviewState).toBe('corrected');
    const after = (await getDocument(db, v1.documentId)).version!.values.find(
      (v) => v.fieldKey === 'total_amount',
    )!;
    expect(after).toMatchObject({ normalizedValue: '5230.29', effectiveValue: '5320.29' }); // annotation, not overwrite
  });
});

describe('seed', () => {
  it('seeds version 1 of each fixture and is idempotent', async () => {
    expect((await seedFixtures(db, FIXTURES_DIR)).created).toEqual([
      'doc-invoice-001',
      'doc-lease-001',
      'doc-report-001',
    ]);
    expect((await seedFixtures(db, FIXTURES_DIR)).skipped).toHaveLength(3);
    const page = await listDocuments(db);
    expect(page.total).toBe(3);
    expect(page.documents).toHaveLength(3);
    expect(page.nextCursor).toBeNull();
    expect(page.documents.every((d) => d.currentVersionNo === 1 && d.status === 'queued')).toBe(true);
  });
});

describe('review list (keyset pagination, progress in SQL)', () => {
  it('pages newest-first through every document exactly once, including same-timestamp ties', async () => {
    const created: string[] = [];
    for (let i = 0; i < 7; i++) created.push((await newInvoice()).documentId);
    // Force ties: several documents share one created_at, so the id tie-breaker must order them.
    await db.document.updateMany({
      where: { id: { in: created.slice(2, 6) } },
      data: { createdAt: new Date('2026-01-01T00:00:00.000Z') },
    });

    const seen: string[] = [];
    let cursor = null;
    let pages = 0;
    do {
      const page = await listDocuments(db, { limit: 3, cursor });
      expect(page.total).toBe(7);
      expect(page.documents.length).toBeLessThanOrEqual(3);
      seen.push(...page.documents.map((d) => d.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor);

    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(7);
    expect([...seen].sort()).toEqual([...created].sort());
    // Same order as one big page.
    expect((await listDocuments(db, { limit: 50 })).documents.map((d) => d.id)).toEqual(seen);
  });

  it('computes status, run and progress exactly like the document view', async () => {
    // v1 reviewed (one correction), v2 extracted → 2 pending + 3 carried over.
    const v1 = await newInvoice();
    await extract((await claimRun(db, v1.runId, 'w', LEASE))!, 'invoice-001');
    for (const value of (await getDocument(db, v1.documentId)).version!.values) {
      await submitReview(
        db,
        value.fieldKey === 'vendor_name'
          ? { valueId: value.id, action: 'correct', value: 'Meridian LLC' }
          : { valueId: value.id, action: 'approve' },
      );
    }
    const v2 = await addVersion(db, v1.documentId, { bytes: pdf('invoice-001.v2') });
    await extract((await claimRun(db, v2.runId, 'w', LEASE))!, 'invoice-001.v2', INVOICE_V2);
    const due = (await getDocument(db, v1.documentId)).version!.values.find(
      (v) => v.fieldKey === 'due_date',
    )!;
    await submitReview(db, { valueId: due.id, action: 'correct', value: '2025-11-20' });
    // A second document still queued, with no values.
    const queued = await newInvoice();

    const { documents } = await listDocuments(db);
    const reviewed = documents.find((d) => d.id === v1.documentId)!;
    const { versionNo: _v, ...expected } = await getProgress(db, v1.documentId);
    expect(reviewed).toMatchObject({
      currentVersionNo: 2,
      status: 'extracted',
      run: { status: 'succeeded' },
    });
    expect(reviewed.progress).toEqual(expected);
    expect(reviewed.progress).toEqual({
      total: 5,
      pending: 1,
      approved: 0,
      corrected: 1,
      carriedOver: 3,
      gaps: 0,
    });
    expect(documents.find((d) => d.id === queued.documentId)).toMatchObject({
      status: 'queued',
      run: { status: 'queued', attempt: 0 },
      progress: { total: 0, pending: 0 },
    });
  });
});
