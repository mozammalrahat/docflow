import type { ExtractInput, LlmField, LlmLogger, LlmProvider } from './provider.js';

/** Deterministic provider for tests: returns canned fields, optionally after a delay or failure. */
export class FakeProvider implements LlmProvider {
  readonly name = 'fake';

  constructor(
    private readonly respond: (input: ExtractInput) => LlmField[] | Promise<LlmField[]>,
    private readonly delayMs = 0,
  ) {}

  async extract(input: ExtractInput, log: LlmLogger): Promise<Map<string, LlmField>> {
    const t0 = Date.now();
    if (this.delayMs > 0) await abortableDelay(this.delayMs, input.signal);
    const fields = await this.respond(input);
    await log({
      model: this.name,
      request: { fields: input.fields },
      response: fields,
      latencyMs: Date.now() - t0,
    });
    return new Map(fields.map((f) => [f.field, f]));
  }
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('aborted'));
    });
  });
}
