import { randomUUID } from 'node:crypto';
import {
  planCarryOver,
  type BaselineValue,
  type DocType,
  type NormalizedText,
  type PlannedValue,
  type ValidatedField,
} from '@app/core';
import { Prisma, tx, type Db, type Tx } from './client.js';
import { LostLeaseError, NotFoundError } from './errors.js';
import { lockDocument } from './documents.js';

/**
 * The extraction ledger. Every transition is a single fenced UPDATE:
 *
 *   queued ──claim──▶ extracting ──commit──▶ succeeded
 *     ▲                  │  │
 *     └──requeue/expire──┘  └──fail / attempts exhausted──▶ failed
 *   queued|extracting ──new version uploaded──▶ superseded
 *
 * `attempt` is incremented on every claim and acts as a fencing token: heartbeats and commits
 * carry the token they claimed with, and silently lose if anyone else has claimed since.
 */

export interface Claim {
  runId: string;
  versionId: string;
  attempt: number;
}

export interface RunError {
  code: string;
  message: string;
}

export async function claimRun(db: Db, runId: string, owner: string, leaseMs: number): Promise<Claim | null> {
  const rows = await db.$queryRaw<{ id: string; version_id: string; attempt: number }[]>`
    UPDATE extraction_runs
       SET status = 'extracting',
           attempt = attempt + 1,
           lease_owner = ${owner},
           lease_expires_at = now() + make_interval(secs => ${leaseMs / 1000}::double precision),
           started_at = coalesce(started_at, now())
     WHERE id = ${runId}::uuid
       AND attempt < max_attempts
       AND (status = 'queued' OR (status = 'extracting' AND lease_expires_at < now()))
    RETURNING id, version_id, attempt`;
  const row = rows[0];
  return row ? { runId: row.id, versionId: row.version_id, attempt: row.attempt } : null;
}

/** Extend the lease. `false` means ownership is gone (superseded / stolen) — abort the work. */
export async function heartbeat(db: Db, claim: Claim, leaseMs: number): Promise<boolean> {
  const n = await db.$executeRaw`
    UPDATE extraction_runs
       SET lease_expires_at = now() + make_interval(secs => ${leaseMs / 1000}::double precision)
     WHERE id = ${claim.runId}::uuid AND status = 'extracting' AND attempt = ${claim.attempt}`;
  return n === 1;
}

/**
 * Transient failure (rate limit, timeout, provider 5xx): back to `queued` while attempts remain,
 * otherwise `failed`. The error is recorded either way so the UI can show "retrying: …".
 */
export async function failAttempt(
  db: Db,
  claim: Claim,
  error: RunError,
): Promise<'requeued' | 'failed' | 'lost'> {
  const rows = await db.$queryRaw<{ status: string }[]>`
    UPDATE extraction_runs
       SET status = CASE WHEN attempt < max_attempts THEN 'queued'::"RunStatus" ELSE 'failed'::"RunStatus" END,
           finished_at = CASE WHEN attempt < max_attempts THEN NULL ELSE now() END,
           lease_owner = NULL, lease_expires_at = NULL,
           error_code = ${error.code}, error_message = ${error.message}
     WHERE id = ${claim.runId}::uuid AND status = 'extracting' AND attempt = ${claim.attempt}
    RETURNING status::text AS status`;
  const s = rows[0]?.status;
  return s === 'queued' ? 'requeued' : s === 'failed' ? 'failed' : 'lost';
}

/** Permanent failure (unparseable PDF, bad config, unusable model output): `failed` now. */
export async function failRun(db: Db, claim: Claim, error: RunError): Promise<boolean> {
  const n = await db.$executeRaw`
    UPDATE extraction_runs
       SET status = 'failed', finished_at = now(), lease_owner = NULL, lease_expires_at = NULL,
           error_code = ${error.code}, error_message = ${error.message}
     WHERE id = ${claim.runId}::uuid AND status = 'extracting' AND attempt = ${claim.attempt}`;
  return n === 1;
}

/**
 * Graceful shutdown: hand the run back immediately instead of waiting for the lease to expire.
 * The attempt budget is extended by one so a deploy/restart doesn't count as a failure.
 */
export async function releaseRun(db: Db, claim: Claim): Promise<boolean> {
  const n = await db.$executeRaw`
    UPDATE extraction_runs
       SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL, max_attempts = max_attempts + 1,
           last_dispatched_at = NULL
     WHERE id = ${claim.runId}::uuid AND status = 'extracting' AND attempt = ${claim.attempt}`;
  return n === 1;
}

export interface RunContext {
  runId: string;
  versionId: string;
  versionNo: number;
  documentId: string;
  docType: DocType;
  parsedText: string | null;
  pdf: Uint8Array;
}

export async function loadRunContext(db: Db, runId: string): Promise<RunContext> {
  const run = await db.extractionRun.findUnique({
    where: { id: runId },
    select: {
      version: {
        select: {
          id: true,
          versionNo: true,
          parsedText: true,
          document: { select: { id: true, type: true } },
          file: { select: { bytes: true } },
        },
      },
    },
  });
  if (!run?.version.file) throw new NotFoundError('RUN_NOT_FOUND', `Run ${runId} or its file is missing`);
  const v = run.version;
  return {
    runId,
    versionId: v.id,
    versionNo: v.versionNo,
    documentId: v.document.id,
    docType: v.document.type,
    parsedText: v.parsedText,
    pdf: new Uint8Array(v.file!.bytes),
  };
}

/**
 * Write-once parsed text. If two attempts race, the first write wins and both use the stored
 * text, so evidence for this version is always validated against one immutable string.
 */
export async function saveParsedText(
  db: Db,
  versionId: string,
  parsed: { text: string; parserVersion: string; pageCount: number },
): Promise<string> {
  await db.documentVersion.updateMany({
    where: { id: versionId, parsedText: null },
    data: { parsedText: parsed.text, parserVersion: parsed.parserVersion, pageCount: parsed.pageCount },
  });
  const v = await db.documentVersion.findUniqueOrThrow({
    where: { id: versionId },
    select: { parsedText: true },
  });
  return v.parsedText!;
}

export interface LlmCallRecord {
  model: string;
  request: unknown;
  response?: unknown;
  error?: string;
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
}

export async function recordLlmCall(db: Db, claim: Claim, call: LlmCallRecord): Promise<void> {
  await db.llmCall.create({
    data: {
      runId: claim.runId,
      attempt: claim.attempt,
      model: call.model,
      request: toJson(call.request),
      response: call.response === undefined ? Prisma.DbNull : toJson(call.response),
      error: call.error ?? null,
      latencyMs: Math.round(call.latencyMs),
      inputTokens: call.inputTokens ?? null,
      outputTokens: call.outputTokens ?? null,
    },
  });
}

export interface CommitInput {
  claim: Claim;
  fields: readonly ValidatedField[];
  text: NormalizedText;
  model: string | null;
}

/**
 * The whole outcome of an extraction lands in ONE transaction, or not at all:
 *   1. lock the document (serialises with new-version uploads and reviews),
 *   2. fence: flip the run to `succeeded` only if we still own it at this attempt,
 *   3. read the baseline + its reviews under that lock and plan carry-over,
 *   4. insert values and carried reviews.
 * A lost fence throws LostLeaseError and rolls everything back. The unique (version, field)
 * index makes a duplicate set of values impossible even if some path skipped the fence.
 */
export async function commitRun(db: Db, input: CommitInput): Promise<{ values: number; carried: number }> {
  const { claim } = input;
  return tx(db, async (t) => {
    const ctx = await t.documentVersion.findUniqueOrThrow({
      where: { id: claim.versionId },
      select: { documentId: true, versionNo: true },
    });
    await lockDocument(t, ctx.documentId);

    const fenced = await t.$executeRaw`
      UPDATE extraction_runs
         SET status = 'succeeded', finished_at = now(), lease_owner = NULL, lease_expires_at = NULL,
             error_code = NULL, error_message = NULL, model = ${input.model}
       WHERE id = ${claim.runId}::uuid AND status = 'extracting' AND attempt = ${claim.attempt}`;
    if (fenced !== 1) throw new LostLeaseError(claim.runId);

    const baseline = await loadBaseline(t, ctx.documentId, ctx.versionNo);
    const plan = planCarryOver(input.fields, baseline, input.text);
    await insertPlannedValues(t, claim, plan);
    return { values: plan.length, carried: plan.filter((p) => p.carry).length };
  });
}

/** Values (+ latest review) of the most recent EARLIER version whose extraction succeeded. */
async function loadBaseline(t: Tx, documentId: string, versionNo: number): Promise<BaselineValue[] | null> {
  const prev = await t.documentVersion.findFirst({
    where: { documentId, versionNo: { lt: versionNo }, runs: { some: { status: 'succeeded' } } },
    orderBy: { versionNo: 'desc' },
    select: {
      values: {
        select: {
          id: true,
          fieldKey: true,
          fieldType: true,
          isGap: true,
          normalizedValue: true,
          evidence: true,
          latestReview: { select: { id: true, action: true, correctedValue: true, note: true } },
        },
      },
    },
  });
  if (!prev) return null;
  return prev.values.map((v) => ({
    id: v.id,
    fieldKey: v.fieldKey,
    fieldType: v.fieldType,
    isGap: v.isGap,
    normalizedValue: v.normalizedValue,
    evidence: v.evidence,
    review: v.latestReview,
  }));
}

async function insertPlannedValues(t: Tx, claim: Claim, plan: PlannedValue[]): Promise<void> {
  const rows = plan.map((p, position) => {
    const f = p.field;
    return {
      id: randomUUID(),
      versionId: claim.versionId,
      runId: claim.runId,
      fieldKey: f.fieldKey,
      fieldType: f.fieldType,
      position,
      changeKind: p.changeKind,
      previousValueId: p.previousValueId,
      ...(f.kind === 'value'
        ? {
            isGap: false,
            rawValue: f.rawValue,
            normalizedValue: f.normalizedValue,
            evidence: f.evidence,
            evidenceStart: f.evidenceStart,
            evidenceEnd: f.evidenceEnd,
            consistency: f.consistency,
          }
        : { isGap: true, gapReason: f.reason, gapDetail: f.detail }),
    };
  });
  await t.extractedValue.createMany({ data: rows });

  for (const [i, p] of plan.entries()) {
    if (!p.carry) continue;
    const valueId = rows[i]!.id;
    const review = await t.valueReview.create({
      data: {
        valueId,
        action: p.carry.action,
        correctedValue: p.carry.correctedValue,
        note: p.carry.note,
        reviewer: 'system',
        source: 'carry_over',
        carriedFromReviewId: p.carry.fromReviewId,
      },
    });
    await t.extractedValue.update({
      where: { id: valueId },
      data: {
        latestReviewId: review.id,
        reviewState: p.carry.action === 'approve' ? 'approved' : 'corrected',
        reviewCarried: true,
      },
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Reconciler: rebuilds the Redis queue from Postgres (FLUSHALL, failed enqueue, crashed worker).
// ---------------------------------------------------------------------------------------------

const RECONCILER_LOCK_KEY = 7_340_001;

export interface ReconcileResult {
  /** False when another worker holds the reconciler lock this round. */
  leader: boolean;
  requeued: string[];
  failed: string[];
  /** Queued runs that may have no Redis job: dispatch them (idempotently). */
  toDispatch: string[];
}

export async function reconcile(
  db: Db,
  opts: { dispatchAfterMs: number; limit: number },
): Promise<ReconcileResult> {
  return tx(db, async (t) => {
    const [lock] = await t.$queryRaw<
      { ok: boolean }[]
    >`SELECT pg_try_advisory_xact_lock(${RECONCILER_LOCK_KEY}::bigint) AS ok`;
    if (!lock?.ok) return { leader: false, requeued: [], failed: [], toDispatch: [] };

    // Expired leases: the worker died mid-extraction. Requeue, or fail once the budget is spent
    // (a PDF that crashes the worker every time must end up visibly failed, not loop forever).
    const expired = await t.$queryRaw<{ id: string; status: string }[]>`
      UPDATE extraction_runs
         SET status = CASE WHEN attempt < max_attempts THEN 'queued'::"RunStatus" ELSE 'failed'::"RunStatus" END,
             finished_at = CASE WHEN attempt < max_attempts THEN NULL ELSE now() END,
             error_code = CASE WHEN attempt < max_attempts THEN error_code ELSE 'WORKER_LOST' END,
             error_message = CASE WHEN attempt < max_attempts THEN error_message
                                  ELSE 'The worker stopped responding during extraction' END,
             lease_owner = NULL, lease_expires_at = NULL, last_dispatched_at = NULL
       WHERE status = 'extracting' AND lease_expires_at < now()
      RETURNING id, status::text AS status`;

    const due = await t.$queryRaw<{ id: string }[]>`
      SELECT id FROM extraction_runs
       WHERE status = 'queued'
         AND (last_dispatched_at IS NULL
              OR last_dispatched_at < now() - make_interval(secs => ${opts.dispatchAfterMs / 1000}::double precision))
       ORDER BY created_at
       LIMIT ${opts.limit}`;

    return {
      leader: true,
      requeued: expired.filter((r) => r.status === 'queued').map((r) => r.id),
      failed: expired.filter((r) => r.status === 'failed').map((r) => r.id),
      toDispatch: due.map((r) => r.id),
    };
  });
}

export async function markDispatched(db: Db, runIds: readonly string[]): Promise<void> {
  if (runIds.length === 0) return;
  await db.extractionRun.updateMany({
    where: { id: { in: [...runIds] } },
    data: { lastDispatchedAt: new Date() },
  });
}

function toJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
}
