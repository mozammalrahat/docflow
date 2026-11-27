import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import * as C from '@app/contracts';
import { submitReview } from '@app/db';
import type { AppDeps } from '../app.js';

const Params = z.object({ id: z.string().uuid() });
const IdempotencyKey = z.string().min(8).max(200).optional();

/**
 * Approve a value as-is, or correct it. A correction is an annotation BESIDE the extracted value:
 * the model's value and evidence are kept, and the response/reads expose `effectiveValue`.
 * Send an `Idempotency-Key` header to make double-submits safe.
 */
export function valueRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.post('/values/:id/review', async (req, reply) => {
    const { id } = Params.parse(req.params);
    const body = C.ReviewRequest.parse(req.body);
    const key = IdempotencyKey.parse(req.headers['idempotency-key']);

    const result = await submitReview(deps.db, {
      valueId: id,
      ...(body.action === 'correct' ? { action: 'correct', value: body.value } : { action: 'approve' }),
      note: body.note ?? null,
      clientRequestId: key ?? null,
    });
    const res: C.ReviewAccepted = result;
    return reply.status(result.replayed ? 200 : 201).send(res);
  });
}
