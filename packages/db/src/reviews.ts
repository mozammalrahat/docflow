import { normalizeValue } from '@app/core';
import { isUniqueViolation, tx, type Db } from './client.js';
import { ConflictError, NotFoundError, ValidationError } from './errors.js';

export type ReviewInput =
  | {
      valueId: string;
      action: 'approve';
      note?: string | null;
      clientRequestId?: string | null;
      reviewer?: string;
    }
  | {
      valueId: string;
      action: 'correct';
      value: string;
      note?: string | null;
      clientRequestId?: string | null;
      reviewer?: string;
    };

export interface ReviewResult {
  reviewId: string;
  valueId: string;
  reviewState: 'approved' | 'corrected';
  /** True when this request was a replay of an already-stored review (same clientRequestId). */
  replayed: boolean;
}

/**
 * Append a human review. Corrections live BESIDE the extracted value (the LLM output is never
 * modified) and are validated with the same normaliser as LLM output.
 *
 * Only values of the document's CURRENT version are reviewable: older versions are read-only
 * history. This keeps carry-over unambiguous — the review a new version inherits is the one that
 * existed when it was extracted, because both take the document lock.
 */
export async function submitReview(db: Db, input: ReviewInput): Promise<ReviewResult> {
  if (input.clientRequestId) {
    const replay = await findReplay(db, input.clientRequestId, input.valueId);
    if (replay) return replay;
  }

  try {
    return await tx(db, async (t) => {
      const rows = await t.$queryRaw<
        { field_type: string; version_id: string; current_version_id: string | null; document_id: string }[]
      >`
        SELECT ev.field_type::text AS field_type, ev.version_id, d.current_version_id, d.id AS document_id
          FROM extracted_values ev
          JOIN document_versions v ON v.id = ev.version_id
          JOIN documents d ON d.id = v.document_id
         WHERE ev.id = ${input.valueId}::uuid
           FOR SHARE OF d`;
      const row = rows[0];
      if (!row) throw new NotFoundError('VALUE_NOT_FOUND', `Value ${input.valueId} not found`);
      if (row.version_id !== row.current_version_id) {
        throw new ConflictError(
          'VERSION_NOT_CURRENT',
          'This value belongs to an older version of the document; only the current version can be reviewed',
        );
      }

      let correctedValue: string | null = null;
      if (input.action === 'correct') {
        const n = normalizeValue(row.field_type as Parameters<typeof normalizeValue>[0], input.value);
        if (!n.ok) throw new ValidationError('INVALID_CORRECTION', `Invalid ${row.field_type}: ${n.reason}`);
        correctedValue = n.value;
      }

      const review = await t.valueReview.create({
        data: {
          valueId: input.valueId,
          action: input.action,
          correctedValue,
          note: input.note?.trim() || null,
          reviewer: input.reviewer ?? 'reviewer',
          source: 'human',
          clientRequestId: input.clientRequestId ?? null,
        },
      });
      const reviewState = input.action === 'approve' ? 'approved' : 'corrected';
      await t.extractedValue.update({
        where: { id: input.valueId },
        data: { latestReviewId: review.id, reviewState, reviewCarried: false },
      });
      return { reviewId: review.id, valueId: input.valueId, reviewState, replayed: false };
    });
  } catch (err) {
    // Two identical requests raced past the replay check: the unique key let exactly one in.
    if (input.clientRequestId && isUniqueViolation(err)) {
      const replay = await findReplay(db, input.clientRequestId, input.valueId);
      if (replay) return replay;
    }
    throw err;
  }
}

async function findReplay(db: Db, clientRequestId: string, valueId: string): Promise<ReviewResult | null> {
  const existing = await db.valueReview.findUnique({ where: { clientRequestId } });
  if (!existing) return null;
  if (existing.valueId !== valueId) {
    throw new ConflictError(
      'IDEMPOTENCY_KEY_REUSED',
      'This idempotency key was already used for another value',
    );
  }
  return {
    reviewId: existing.id,
    valueId,
    reviewState: existing.action === 'approve' ? 'approved' : 'corrected',
    replayed: true,
  };
}
