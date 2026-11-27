import { z } from 'zod';

/**
 * Redis carries only a wake-up call. Everything a job needs is read from Postgres by run id,
 * so a lost or duplicated job is recoverable / harmless (see docs/PLAN.md §2.1).
 */
export const EXTRACTION_QUEUE = 'extraction';

export const ExtractionJob = z.object({ runId: z.string().uuid() }).strict();
export type ExtractionJob = z.infer<typeof ExtractionJob>;

export function parseExtractionJob(data: unknown): ExtractionJob {
  return ExtractionJob.parse(data);
}
