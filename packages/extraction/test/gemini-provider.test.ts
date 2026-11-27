import {
  ApiError,
  FinishReason,
  GenerateContentResponse,
  type GenerateContentParameters,
} from '@google/genai';
import { FIELD_CATALOGUE } from '@app/core';
import { describe, expect, it, vi } from 'vitest';
import { ExtractionError, GeminiProvider, buildResponseSchema, classifyGeminiError } from '../src/index.js';

const fields = FIELD_CATALOGUE.invoice;

function response(body: unknown, finishReason: FinishReason = FinishReason.STOP): GenerateContentResponse {
  return Object.assign(new GenerateContentResponse(), {
    candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(body) }] }, finishReason }],
    usageMetadata: { promptTokenCount: 321, candidatesTokenCount: 123 },
  });
}

function providerReturning(impl: (p: GenerateContentParameters) => Promise<GenerateContentResponse>) {
  const generateContent = vi.fn(impl);
  return {
    provider: new GeminiProvider({ client: { models: { generateContent } }, model: 'test-model' }),
    generateContent,
  };
}

const field = (value: string | null, evidence: string | null, gap_reason: string | null = null) => ({
  value,
  evidence,
  gap_reason,
});

describe('GeminiProvider', () => {
  it('sends a schema-constrained JSON request and returns candidates keyed by field', async () => {
    const { provider, generateContent } = providerReturning(async () =>
      response({
        invoice_number: field('INV-2025-0847', 'Invoice Number: INV-2025-0847'),
        total_amount: field('5230.29', 'Total Due: $5,230.29'),
        due_date: field(null, null, 'not present'),
      }),
    );
    const log = vi.fn(async () => {});
    const out = await provider.extract({ text: 'doc text', fields }, log);

    expect(out.get('total_amount')).toEqual({
      field: 'total_amount',
      ...field('5230.29', 'Total Due: $5,230.29'),
    });
    expect(out.get('due_date')?.gap_reason).toBe('not present');
    expect(out.has('vendor_name')).toBe(false);

    const params = generateContent.mock.calls[0]![0];
    expect(params.model).toBe('test-model');
    expect(params.config).toMatchObject({
      responseMimeType: 'application/json',
      responseJsonSchema: buildResponseSchema(fields),
      httpOptions: { retryOptions: { attempts: 1 } },
    });
    expect(String(params.contents)).toContain('<document>\ndoc text\n</document>');
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'test-model', inputTokens: 321, outputTokens: 123 }),
    );
  });

  it('requires every catalogue field in the response schema', () => {
    const schema = buildResponseSchema(fields) as { required: string[]; properties: Record<string, unknown> };
    expect(schema.required).toEqual(fields.map((f) => f.field));
    expect(Object.keys(schema.properties)).toEqual(fields.map((f) => f.field));
  });

  it('fails permanently and visibly when no API key is configured', async () => {
    const err = await new GeminiProvider({})
      .extract({ text: 'x', fields }, async () => {})
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'LLM_NOT_CONFIGURED', retryable: false });
  });

  it.each([
    ['truncated output', response({}, FinishReason.MAX_TOKENS), 'LLM_BLOCKED'],
    ['safety stop', response({}, FinishReason.SAFETY), 'LLM_BLOCKED'],
    ['no candidates', Object.assign(new GenerateContentResponse(), { candidates: [] }), 'LLM_BLOCKED'],
    [
      'non-JSON text',
      Object.assign(new GenerateContentResponse(), {
        candidates: [{ content: { parts: [{ text: 'sorry' }] }, finishReason: FinishReason.STOP }],
      }),
      'LLM_BAD_OUTPUT',
    ],
    ['wrong field shape', response({ total_amount: { value: 5230.29 } }), 'LLM_BAD_OUTPUT'],
  ])('%s → permanent %s', async (_label, res, code) => {
    const { provider } = providerReturning(async () => res);
    const err = await provider.extract({ text: 'x', fields }, async () => {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExtractionError);
    expect(err).toMatchObject({ code, retryable: false });
  });

  it('logs failed calls before rethrowing a classified error', async () => {
    const { provider } = providerReturning(async () => {
      throw new ApiError({ message: 'slow down', status: 429 });
    });
    const log = vi.fn(async () => {});
    const err = await provider.extract({ text: 'x', fields }, log).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'LLM_RATE_LIMITED', retryable: true });
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining('slow down') }),
    );
  });
});

describe('classifyGeminiError', () => {
  it.each([
    [429, 'LLM_RATE_LIMITED', true],
    [500, 'LLM_UNAVAILABLE', true],
    [503, 'LLM_UNAVAILABLE', true],
    [504, 'LLM_UNAVAILABLE', true],
    [402, 'LLM_QUOTA', false],
    [400, 'LLM_REQUEST_REJECTED', false],
    [401, 'LLM_AUTH', false],
    [403, 'LLM_AUTH', false],
    [404, 'LLM_CONFIG', false],
  ])('HTTP %i → %s (retryable=%s)', (status, code, isRetryable) => {
    expect(classifyGeminiError(new ApiError({ message: 'x', status }))).toMatchObject({
      code,
      retryable: isRetryable,
    });
  });

  it('treats network errors as retryable and aborts as retryable cancellations', () => {
    expect(classifyGeminiError(new TypeError('fetch failed'))).toMatchObject({
      code: 'LLM_NETWORK',
      retryable: true,
    });
    const ac = new AbortController();
    ac.abort();
    expect(classifyGeminiError(new Error('aborted'), ac.signal)).toMatchObject({ code: 'ABORTED' });
  });
});
