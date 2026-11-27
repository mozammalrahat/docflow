import { z } from 'zod';

/** Document status as exposed by the API (derived from the current version's latest extraction run). */
export const DocumentStatus = z.enum(['queued', 'extracting', 'extracted', 'failed']);
export type DocumentStatus = z.infer<typeof DocumentStatus>;

export const HealthResponse = z.object({
  status: z.enum(['ok', 'degraded', 'down']),
  checks: z.record(z.string(), z.enum(['up', 'down'])),
});
export type HealthResponse = z.infer<typeof HealthResponse>;
