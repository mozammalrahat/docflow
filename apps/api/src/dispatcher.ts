import { markDispatched, type Db } from '@app/db';
import { dispatchRun, type ExtractionQueue } from '@app/queue';
import type { FastifyBaseLogger } from 'fastify';

/**
 * Best-effort, non-blocking dispatch after commit. The run row is already `queued` in Postgres,
 * so a failure here only delays the work until the worker's reconciler re-dispatches it.
 * The timeout guarantees a hung Redis can never pile up pending promises per request.
 */
export function createDispatcher(
  db: Db,
  queue: ExtractionQueue,
  log: FastifyBaseLogger,
  timeoutMs = 2_000,
): (runId: string) => void {
  return (runId) => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`dispatch timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    Promise.race([dispatchRun(queue, runId), timeout])
      .then(() => markDispatched(db, [runId]))
      .catch((err: unknown) =>
        log.warn({ runId, err: String(err) }, 'dispatch failed; the reconciler will dispatch this run'),
      )
      .finally(() => clearTimeout(timer));
  };
}
