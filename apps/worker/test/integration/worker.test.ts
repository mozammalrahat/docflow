import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import { Worker } from 'bullmq';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addVersion, claimRun, createDb, createDocument, getDocument, type Db } from '@app/db';
import { seedFixtures } from '@app/db/seed';
import { FakeProvider, GeminiProvider, retryable, type ExtractInput, type LlmField } from '@app/extraction';
import { EXTRACTION_QUEUE, createExtractionQueue, parseExtractionJob, redisConnection } from '@app/queue';
import { processRun, type ProcessDeps } from '../../src/process-run.js';
import { reconcileOnce } from '../../src/reconciler.js';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './env.js';

const repo = (p: string) => fileURLToPath(new URL(`../../../../${p}`, import.meta.url));
const pdf = (name: string) => readFileSync(repo(`fixtures/documents/${name}.pdf`));

const db: Db = createDb({ url: TEST_DATABASE_URL });
const connection = redisConnection(TEST_REDIS_URL);
const redis = new Redis(TEST_REDIS_URL);
const queue = createExtractionQueue(connection);
const log = pino({ level: 'silent' });

const c = (
  field: string,
  value: string | null,
  evidence: string | null,
  gap: string | null = null,
): LlmField => ({
  field,
  value,
  evidence,
  gap_reason: gap,
});

/** Plays the LLM: answers like a well-behaved model would for each fixture. */
function answer(input: ExtractInput): LlmField[] {
  const first = input.fields[0]!.field;
  if (first === 'invoice_number') {
    const revised = input.text.includes('(REVISED)');
    return [
      c('invoice_number', 'INV-2025-0847', 'Invoice Number: INV-2025-0847'),
      c('issue_date', '2025-09-14', 'Issue Date: 2025-09-14'),
      revised
        ? c('due_date', '2025-11-13', 'Due Date: 2025-11-13')
        : c('due_date', '2025-10-14', 'Due Date: 2025-10-14'),
      c('vendor_name', 'MERIDIAN OFFICE SUPPLIES LLC', 'MERIDIAN OFFICE SUPPLIES LLC'),
      revised
        ? c('total_amount', '6126.45', 'Total Due: $6,126.45')
        : c('total_amount', '5230.29', 'Total Due: $5,230.29'),
    ];
  }
  if (first === 'tenant_name') {
    return [
      c('tenant_name', 'Dana Okafor', 'Harborview Residential LP ("Landlord") and Dana Okafor ("Tenant").'),
      c('monthly_rent', '2350.00', 'Tenant shall pay Landlord monthly rent of $2,350.00'),
      c('security_deposit', '3525.00', 'the sum of $3,525.00 as a security deposit'),
      c('lease_start', '2025-03-01', 'commencing on March 1, 2025'),
      c('term_months', '24', 'twenty-four (24)'),
    ];
  }
  return [
    c('report_quarter', 'Q3 2025', 'Reporting Period: Q3 2025'),
    c('market_area', 'Eastport-Harborview Submarket', 'Market Area: Eastport-Harborview Submarket'),
    c('vacancy_rate', '4.2', 'The overall vacancy rate declined to 4.2%'),
    c('average_rent_1br', '1985', 'Average asking rent for a one-bedroom unit reached $1,985 per month'),
    c('year_over_year_rent_growth', '3.8', 'a year-over-year increase of 3.8%'),
    // A hallucinated quote — must become a gap, never a value.
    c('median_household_income', '78400', 'Median household income stands at $78,400'),
  ];
}

function deps(over: Partial<ProcessDeps> = {}): ProcessDeps {
  return {
    db,
    llm: new FakeProvider(answer),
    log,
    workerId: 'test-worker',
    leaseMs: 60_000,
    heartbeatMs: 15_000,
    ...over,
  };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('condition not met in time');
}

const run = (id: string) => db.extractionRun.findUniqueOrThrow({ where: { id } });
const newInvoice = () =>
  createDocument(db, { type: 'invoice', title: 'Invoice', file: { bytes: pdf('invoice-001') } });

beforeAll(async () => {
  const [row] = await db.$queryRaw<{ search_path: string }[]>`SHOW search_path`;
  // Guard: raw SQL in the ledger must hit this suite's schema, never the dev stack's data.
  expect(row!.search_path).toContain('worker_it');
});

beforeEach(async () => {
  await db.$executeRawUnsafe(
    'TRUNCATE value_reviews, extracted_values, llm_calls, extraction_runs, document_files, document_versions, documents CASCADE',
  );
  await redis.flushdb();
});

afterAll(async () => {
  await queue.close();
  redis.disconnect();
  await db.$disconnect();
});

describe('processRun', () => {
  it('extracts, validates evidence against the stored text, and commits once', async () => {
    const doc = await createDocument(db, {
      type: 'market_report',
      title: 'Report',
      file: { bytes: pdf('market-report-excerpt-001') },
    });
    expect(await processRun(doc.runId, deps())).toBe('succeeded');

    const view = await getDocument(db, doc.documentId);
    expect(view.status).toBe('extracted');
    expect(view.version!.parsedText).toContain('EASTPORT RENTAL MARKET REPORT');
    const income = view.version!.values.find((v) => v.fieldKey === 'median_household_income')!;
    expect(income).toMatchObject({
      isGap: true,
      gapReason: 'evidence_not_in_document',
      normalizedValue: null,
    });
    expect(view.version!.values.filter((v) => !v.isGap)).toHaveLength(5);
    expect(await db.llmCall.count({ where: { runId: doc.runId } })).toBe(1);
  });

  it('is idempotent under re-delivery: a second run of the same job does nothing', async () => {
    const doc = await newInvoice();
    expect(await processRun(doc.runId, deps())).toBe('succeeded');
    expect(await processRun(doc.runId, deps())).toBe('skipped');
    expect(await db.extractedValue.count()).toBe(5);
    expect(await db.llmCall.count()).toBe(1);
  });

  it('fails permanently on an unreadable PDF without calling the LLM', async () => {
    const doc = await createDocument(db, {
      type: 'invoice',
      title: 'Broken',
      file: { bytes: new TextEncoder().encode('%PDF-1.4 garbage') },
    });
    const llm = new FakeProvider(() => {
      throw new Error('must not be called');
    });
    expect(await processRun(doc.runId, deps({ llm }))).toBe('failed');
    expect(await run(doc.runId)).toMatchObject({ status: 'failed', errorCode: 'PDF_INVALID', attempt: 1 });
  });

  it('fails visibly (not crashes) when no API key is configured', async () => {
    const doc = await newInvoice();
    expect(await processRun(doc.runId, deps({ llm: new GeminiProvider({}) }))).toBe('failed');
    expect(await run(doc.runId)).toMatchObject({ status: 'failed', errorCode: 'LLM_NOT_CONFIGURED' });
  });

  it('retries transient LLM failures within the budget, then fails with the last error', async () => {
    const doc = await newInvoice();
    const llm = new FakeProvider(() => {
      throw retryable('LLM_RATE_LIMITED', 'slow down');
    });
    expect(await processRun(doc.runId, deps({ llm }))).toBe('requeued');
    expect(await run(doc.runId)).toMatchObject({ status: 'queued', errorCode: 'LLM_RATE_LIMITED' });
    expect(await processRun(doc.runId, deps({ llm }))).toBe('requeued');
    expect(await processRun(doc.runId, deps({ llm }))).toBe('failed');
    expect((await getDocument(db, doc.documentId)).status).toBe('failed');
  });

  it('abandons work and writes nothing when a new version supersedes it mid-extraction', async () => {
    const v1 = await newInvoice();
    const slow = new FakeProvider(answer, 5_000);
    const pending = processRun(v1.runId, deps({ llm: slow, leaseMs: 1_000, heartbeatMs: 50 }));
    await waitFor(async () => (await run(v1.runId)).status === 'extracting');

    const v2 = await addVersion(db, v1.documentId, { bytes: pdf('invoice-001.v2') });
    expect(await pending).toBe('lost');
    expect(await db.extractedValue.count({ where: { versionId: v1.versionId } })).toBe(0);

    expect(await processRun(v2.runId, deps())).toBe('succeeded');
    expect((await getDocument(db, v1.documentId)).versions.map((v) => v.status)).toEqual([
      'superseded',
      'succeeded',
    ]);
  });

  it('hands work back on shutdown without consuming the attempt budget', async () => {
    const doc = await newInvoice();
    const shutdown = new AbortController();
    const pending = processRun(
      doc.runId,
      deps({ llm: new FakeProvider(answer, 5_000), shutdown: shutdown.signal }),
    );
    await waitFor(async () => (await run(doc.runId)).status === 'extracting');
    shutdown.abort();
    expect(await pending).toBe('released');
    expect(await run(doc.runId)).toMatchObject({
      status: 'queued',
      attempt: 1,
      maxAttempts: 4,
      lastDispatchedAt: null,
    });
  });
});

describe('end to end through Redis', () => {
  function startWorker() {
    return new Worker(
      EXTRACTION_QUEUE,
      async (job) => {
        const outcome = await processRun(parseExtractionJob(job.data).runId, deps());
        if (outcome === 'requeued') throw new Error('retry');
      },
      { connection, concurrency: 2 },
    );
  }

  const allExtracted = async () =>
    (await db.extractionRun.count({ where: { status: { not: 'succeeded' } } })) === 0;

  it('survives FLUSHALL: the reconciler rebuilds the queue from Postgres and nothing is duplicated', async () => {
    await seedFixtures(db, repo('fixtures'));
    const rdeps = { db, queue, log, dispatchAfterMs: 30_000, batchSize: 100 };

    expect((await reconcileOnce(rdeps)).dispatched).toBe(3);
    await redis.flushdb(); // the jobs are gone…
    expect((await reconcileOnce(rdeps)).dispatched).toBe(0); // …but were dispatched recently

    await db.extractionRun.updateMany({ data: { lastDispatchedAt: new Date(Date.now() - 60_000) } });
    expect((await reconcileOnce(rdeps)).dispatched).toBe(3); // stale → rebuilt

    const worker = startWorker();
    try {
      await waitFor(allExtracted);
    } finally {
      await worker.close();
    }
    expect(await db.extractedValue.count()).toBe(5 + 5 + 6);

    // A later flush + reconcile has nothing left to do: completed work is in Postgres.
    await redis.flushdb();
    await db.extractionRun.updateMany({ data: { lastDispatchedAt: new Date(Date.now() - 60_000) } });
    expect((await reconcileOnce(rdeps)).dispatched).toBe(0);
  });

  it('recovers a run whose worker died mid-extraction (expired lease)', async () => {
    const doc = await newInvoice();
    await claimRun(db, doc.runId, 'killed-worker', 60_000);
    await db.$executeRaw`UPDATE extraction_runs SET lease_expires_at = now() - interval '1 second'`;

    const r = await reconcileOnce({ db, queue, log, dispatchAfterMs: 30_000, batchSize: 100 });
    expect(r.dispatched).toBe(1);

    const worker = startWorker();
    try {
      await waitFor(allExtracted);
    } finally {
      await worker.close();
    }
    expect(await run(doc.runId)).toMatchObject({ status: 'succeeded', attempt: 2 });
    expect(await db.extractedValue.count()).toBe(5);
  });
});
