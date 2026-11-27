import type { FieldSpec } from '@app/core';

/** One field as returned by an LLM, before any validation. */
export interface LlmField {
  field: string;
  value: string | null;
  evidence: string | null;
  gap_reason: string | null;
}

export interface ExtractInput {
  text: string;
  fields: readonly FieldSpec[];
  signal?: AbortSignal;
}

export interface LlmCallLog {
  model: string;
  request: unknown;
  response?: unknown;
  error?: string;
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
}

export type LlmLogger = (call: LlmCallLog) => Promise<void>;

/** Vendor-neutral boundary: the worker and validators never import a vendor SDK. */
export interface LlmProvider {
  readonly name: string;
  extract(input: ExtractInput, log: LlmLogger): Promise<Map<string, LlmField>>;
}
