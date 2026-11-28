import { markDispatched, reconcile, type Db } from '@app/db';
import { dispatchRun, type ExtractionQueue } from '@app/queue';
import type { Logger } from 'pino';

export interface ReconcilerDeps {
  db: Db;
  queue: ExtractionQueue;
  log: Logger;
  /** A queued run whose last dispatch is older than this is dispatched again. */
  dispatchAfterMs: number;
  batchSize: number;
}

/**
 * One reconciliation round. Postgres says what SHOULD be in flight; this makes Redis agree:
 *  - dead workers' expired leases go back to `queued` (or `failed` once the budget is spent),
 *  - every queued run without a recent dispatch gets an (idempotent) job.
 * After a Redis FLUSHALL this is what rebuilds the queue — nothing is lost because nothing that
 * matters ever lived only in Redis.
 */
export async function reconcileOnce(deps: ReconcilerDeps): Promise<{ dispatched: number; leader: boolean }> {
  const r = await reconcile(deps.db, { dispatchAfterMs: deps.dispatchAfterMs, limit: deps.batchSize });
  if (!r.leader) return { dispatched: 0, leader: false };
  if (r.requeued.length)
    deps.log.warn({ runIds: r.requeued }, 'requeued runs whose worker stopped responding');
  if (r.failed.length) deps.log.warn({ runIds: r.failed }, 'failed runs that exhausted their attempts');

  const dispatched: string[] = [];
  for (const runId of r.toDispatch) {
    try {
      await dispatchRun(deps.queue, runId);
      dispatched.push(runId);
    } catch (err) {
      // Redis down: leave it undispatched; the next round tries again.
      deps.log.warn({ err, runId }, 'dispatch failed; will retry next round');
      break;
    }
  }
  await markDispatched(deps.db, dispatched);
  if (dispatched.length) deps.log.info({ count: dispatched.length }, 'dispatched queued runs');
  return { dispatched: dispatched.length, leader: true };
}

/** Run reconcileOnce now and then every `intervalMs`, never overlapping, never throwing. */
export function startReconciler(
  deps: ReconcilerDeps,
  intervalMs: number,
  onRound?: () => void,
): { stop: () => Promise<void> } {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<unknown> = Promise.resolve();

  const tick = () => {
    if (stopped) return;
    current = reconcileOnce(deps)
      .catch((err: unknown) => deps.log.error({ err }, 'reconcile round failed'))
      .finally(() => {
        // Liveness signal: a round finished (even a failed one), so the event loop and this loop
        // are alive. A hung worker stops calling this and its health check goes stale.
        onRound?.();
        if (!stopped) timer = setTimeout(tick, intervalMs);
      });
  };
  tick();

  return {
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      await current;
    },
  };
}
