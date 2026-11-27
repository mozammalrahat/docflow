import { FIELD_CATALOGUE, normalizeWithMap, validateExtraction } from '@app/core';
import {
  LostLeaseError,
  claimRun,
  commitRun,
  failAttempt,
  failRun,
  heartbeat,
  loadRunContext,
  recordLlmCall,
  releaseRun,
  saveParsedText,
  type Claim,
  type Db,
} from '@app/db';
import { ExtractionError, PdfParseError, parsePdf, type LlmProvider, type ParsedPdf } from '@app/extraction';
import type { Logger } from 'pino';

export interface ProcessDeps {
  db: Db;
  llm: LlmProvider & { model?: string };
  log: Logger;
  workerId: string;
  leaseMs: number;
  heartbeatMs: number;
  parse?: (bytes: Uint8Array) => Promise<ParsedPdf>;
  /** Aborted when the process is shutting down: in-flight work is handed back, not failed. */
  shutdown?: AbortSignal;
}

export type ProcessOutcome =
  | 'succeeded' //  values committed
  | 'skipped' //    nothing to do: someone else owns it, or it is already terminal (idempotent re-delivery)
  | 'requeued' //   transient failure, attempts remain — caller should let the queue retry with backoff
  | 'failed' //     terminal failure, visible and retryable from the UI
  | 'lost' //       ownership lost mid-flight (superseded / lease stolen) — wrote nothing
  | 'released'; //  shutdown: handed back to `queued` without consuming the attempt budget

class LeaseLost extends Error {}
class ShuttingDown extends Error {}

/**
 * Process one extraction run end to end. Safe to call any number of times for the same run, from
 * any number of workers: only a successful claim does work, and only the current claim can commit.
 */
export async function processRun(runId: string, deps: ProcessDeps): Promise<ProcessOutcome> {
  const { db, log } = deps;
  const claim = await claimRun(db, runId, deps.workerId, deps.leaseMs);
  if (!claim) {
    log.debug({ runId }, 'run not claimable (owned elsewhere or terminal); skipping');
    return 'skipped';
  }
  const rlog = log.child({ runId, attempt: claim.attempt });
  rlog.info('claimed run');

  const ac = new AbortController();
  const onShutdown = () => ac.abort(new ShuttingDown('worker shutting down'));
  deps.shutdown?.addEventListener('abort', onShutdown, { once: true });
  const beat = setInterval(() => {
    heartbeat(db, claim, deps.leaseMs)
      .then((ok) => {
        if (!ok) ac.abort(new LeaseLost('lease lost'));
      })
      // A failed heartbeat isn't fatal: the lease is still valid until it expires, and if someone
      // else takes over, the fenced commit protects us.
      .catch((err: unknown) => rlog.warn({ err }, 'heartbeat failed'));
  }, deps.heartbeatMs);

  try {
    if (deps.shutdown?.aborted) throw new ShuttingDown('worker shutting down');
    const ctx = await loadRunContext(db, runId);
    const text =
      ctx.parsedText ?? (await saveParsedText(db, ctx.versionId, await (deps.parse ?? parsePdf)(ctx.pdf)));
    throwIfAborted(ac.signal);

    const fields = FIELD_CATALOGUE[ctx.docType];
    const candidates = await deps.llm.extract({ text, fields, signal: ac.signal }, (call) =>
      recordLlmCall(db, claim, call).catch((err: unknown) => rlog.warn({ err }, 'failed to record LLM call')),
    );
    throwIfAborted(ac.signal);

    const normalized = normalizeWithMap(text);
    const validated = validateExtraction(fields, candidates, normalized);
    const result = await commitRun(db, {
      claim,
      fields: validated,
      text: normalized,
      model: deps.llm.model ?? deps.llm.name,
    });
    rlog.info({ ...result, gaps: validated.filter((f) => f.kind === 'gap').length }, 'extraction committed');
    return 'succeeded';
  } catch (err) {
    return await settleFailure(err, ac.signal, claim, deps, rlog);
  } finally {
    clearInterval(beat);
    deps.shutdown?.removeEventListener('abort', onShutdown);
  }
}

async function settleFailure(
  err: unknown,
  signal: AbortSignal,
  claim: Claim,
  deps: ProcessDeps,
  log: Logger,
): Promise<ProcessOutcome> {
  const reason: unknown = signal.aborted ? signal.reason : undefined;

  if (err instanceof LostLeaseError || err instanceof LeaseLost || reason instanceof LeaseLost) {
    log.warn('lost ownership of run (superseded or re-claimed); discarding work');
    return 'lost';
  }
  if (err instanceof ShuttingDown || reason instanceof ShuttingDown) {
    const released = await releaseRun(deps.db, claim);
    log.info({ released }, 'shutdown: handed run back to the queue');
    return released ? 'released' : 'lost';
  }

  const failure = classify(err);
  if (failure.retryable) {
    const outcome = await failAttempt(deps.db, claim, failure);
    log.warn({ code: failure.code, outcome, err }, 'extraction attempt failed');
    return outcome === 'requeued' ? 'requeued' : outcome === 'failed' ? 'failed' : 'lost';
  }
  const ok = await failRun(deps.db, claim, failure);
  log.warn({ code: failure.code, err }, 'extraction failed permanently');
  return ok ? 'failed' : 'lost';
}

function classify(err: unknown): { code: string; message: string; retryable: boolean } {
  if (err instanceof ExtractionError)
    return { code: err.code, message: err.message, retryable: err.retryable };
  if (err instanceof PdfParseError) return { code: err.code, message: err.message, retryable: false };
  // Unknown errors (DB blips, bugs) get the bounded retry budget rather than failing on the first hiccup.
  const message = err instanceof Error ? err.message : String(err);
  return { code: 'INTERNAL_ERROR', message: message.slice(0, 500), retryable: true };
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new LeaseLost('aborted');
}
