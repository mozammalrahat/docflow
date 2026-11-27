import {
  ApiError,
  GoogleGenAI,
  type GenerateContentParameters,
  type GenerateContentResponse,
} from '@google/genai';
import { z } from 'zod';
import { permanent, retryable, ExtractionError } from './errors.js';
import { PROMPT_VERSION, SYSTEM_PROMPT, buildResponseSchema, buildUserPrompt } from './prompt.js';
import type { ExtractInput, LlmField, LlmLogger, LlmProvider } from './provider.js';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

/** The subset of the SDK we use — injectable so the provider is unit-testable without network. */
export interface GenerateContentClient {
  models: { generateContent(params: GenerateContentParameters): Promise<GenerateContentResponse> };
}

export interface GeminiProviderOptions {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  client?: GenerateContentClient;
}

const FieldOut = z.object({
  value: z.string().nullable(),
  evidence: z.string().nullable(),
  gap_reason: z.string().nullable(),
});

export class GeminiProvider implements LlmProvider {
  readonly name = 'gemini';
  readonly model: string;
  private readonly client: GenerateContentClient | null;
  private readonly timeoutMs: number;

  constructor(opts: GeminiProviderOptions = {}) {
    this.model = opts.model || DEFAULT_GEMINI_MODEL;
    this.timeoutMs = opts.timeoutMs ?? 90_000;
    if (opts.client) this.client = opts.client;
    else if (opts.apiKey)
      this.client = new GoogleGenAI({
        apiKey: opts.apiKey,
        // Retries are owned by the run ledger (counted in Postgres), never hidden inside the SDK.
        httpOptions: { timeout: this.timeoutMs, retryOptions: { attempts: 1 } },
      });
    else this.client = null;
  }

  async extract(input: ExtractInput, log: LlmLogger): Promise<Map<string, LlmField>> {
    if (!this.client) {
      throw permanent('LLM_NOT_CONFIGURED', 'GEMINI_API_KEY is not set; add it to .env and retry.');
    }
    const params: GenerateContentParameters = {
      model: this.model,
      contents: buildUserPrompt(input.text, input.fields),
      config: {
        systemInstruction: SYSTEM_PROMPT,
        responseMimeType: 'application/json',
        responseJsonSchema: buildResponseSchema(input.fields),
        maxOutputTokens: 4096,
        httpOptions: { timeout: this.timeoutMs, retryOptions: { attempts: 1 } },
        ...(input.signal ? { abortSignal: input.signal } : {}),
      },
    };
    const logged = {
      promptVersion: PROMPT_VERSION,
      ...params,
      config: { ...params.config, abortSignal: undefined },
    };

    const t0 = Date.now();
    let res: GenerateContentResponse;
    try {
      res = await this.client.models.generateContent(params);
    } catch (err) {
      await log({ model: this.model, request: logged, error: describe(err), latencyMs: Date.now() - t0 });
      throw classifyGeminiError(err, input.signal);
    }

    await log({
      model: this.model,
      request: logged,
      response: res,
      latencyMs: Date.now() - t0,
      inputTokens: res.usageMetadata?.promptTokenCount,
      outputTokens: res.usageMetadata?.candidatesTokenCount,
    });
    return parseResponse(
      res,
      input.fields.map((f) => f.field),
    );
  }
}

export function parseResponse(
  res: GenerateContentResponse,
  fieldNames: readonly string[],
): Map<string, LlmField> {
  const candidate = res.candidates?.[0];
  if (!candidate) {
    const reason = res.promptFeedback?.blockReason ?? 'no candidates returned';
    throw permanent('LLM_BLOCKED', `The model returned no answer (${reason}).`);
  }
  const finish = candidate.finishReason;
  if (finish && finish !== 'STOP') {
    throw permanent('LLM_BLOCKED', `The model stopped early (finishReason=${finish}).`);
  }

  let json: unknown;
  try {
    json = JSON.parse(res.text ?? '');
  } catch {
    throw permanent('LLM_BAD_OUTPUT', 'The model response was not valid JSON.');
  }
  if (typeof json !== 'object' || json === null) {
    throw permanent('LLM_BAD_OUTPUT', 'The model response was not a JSON object.');
  }

  const out = new Map<string, LlmField>();
  for (const field of fieldNames) {
    const raw = (json as Record<string, unknown>)[field];
    if (raw === undefined) continue; // validator turns this into a `not_returned` gap
    const parsed = FieldOut.safeParse(raw);
    if (!parsed.success) {
      throw permanent('LLM_BAD_OUTPUT', `Field "${field}" did not match the expected shape.`);
    }
    out.set(field, { field, ...parsed.data });
  }
  return out;
}

/** Map any error from the SDK/transport to retryable vs permanent. Decided on status codes, never message text. */
export function classifyGeminiError(err: unknown, signal?: AbortSignal): ExtractionError {
  if (err instanceof ExtractionError) return err;
  if (signal?.aborted) return retryable('ABORTED', 'Extraction was cancelled (lease lost or shutdown).');
  if (err instanceof ApiError) {
    const s = err.status;
    if (s === 429) return retryable('LLM_RATE_LIMITED', 'Gemini rate limit reached; will retry.');
    if (s === 402) return permanent('LLM_QUOTA', 'Gemini credits are exhausted.');
    if (s === 408 || s === 499 || s >= 500)
      return retryable('LLM_UNAVAILABLE', `Gemini returned ${s}; will retry.`);
    if (s === 401 || s === 403) return permanent('LLM_AUTH', `Gemini rejected the API key (${s}).`);
    if (s === 404) return permanent('LLM_CONFIG', `Gemini model not found (${s}); check GEMINI_MODEL.`);
    return permanent('LLM_REQUEST_REJECTED', `Gemini rejected the request (${s}): ${err.message}`);
  }
  // Timeouts and network failures surface as plain errors from fetch.
  return retryable('LLM_NETWORK', `Could not reach Gemini: ${describe(err)}`);
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}
