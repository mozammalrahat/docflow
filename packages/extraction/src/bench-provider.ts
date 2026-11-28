import { retryable } from './errors.js';
import type { ExtractInput, LlmField, LlmLogger, LlmProvider } from './provider.js';

/**
 * A stand-in LLM for load and fault testing (LLM_PROVIDER=fake). Never used unless selected.
 *
 * It answers like a well-behaved model: each field is found by a pattern over the document text and
 * returned with a verbatim quote, so evidence validation, normalisation and carry-over all run for
 * real (the revised invoice still yields exactly two changes). Latency follows a log-normal
 * distribution fitted to a median and a p99, and a fraction of calls can fail as a rate limit, so
 * the retry path is exercised too.
 */

export interface BenchProviderOptions {
  /** Median simulated LLM latency (ms). Measured Gemini median ≈ 2300 ms. */
  medianMs: number;
  /** 99th-percentile latency (ms); with the median this fixes the log-normal spread. */
  p99Ms: number;
  /** Probability [0, 1] that a call fails with a retryable 429. */
  errorRate: number;
  /** Injectable for tests. */
  random?: () => number;
}

/** field → pattern; capture group 1 is the value, the whole match is the evidence quote. */
const PATTERNS: Record<string, RegExp> = {
  invoice_number: /Invoice Number:\s*(\S+)/,
  issue_date: /Issue Date:\s*(\d{4}-\d{2}-\d{2})/,
  due_date: /Due Date:\s*(\d{4}-\d{2}-\d{2})/,
  vendor_name: /^([A-Z][A-Z ]+ LLC)$/m,
  total_amount: /Total Due:\s*\$([\d,]+\.\d{2})/,
  tenant_name: /and\s+([A-Z][a-z]+\s+[A-Z][a-z]+)\s+\("Tenant"\)/,
  monthly_rent: /monthly\s+rent\s+of\s+\$([\d,]+\.\d{2})/,
  security_deposit: /sum\s+of\s+\$([\d,]+\.\d{2})\s+as\s+a\s+security\s+deposit/,
  lease_start: /commencing\s+on\s+([A-Z][a-z]+\s+\d{1,2},\s+\d{4})/,
  term_months: /\((\d+)\)\s+months/,
  report_quarter: /Reporting Period:\s*(Q\d \d{4})/,
  market_area: /Market Area:\s*([^\n]+)/,
  vacancy_rate: /vacancy\s+rate\s+declined\s+to\s+([\d.]+)%/,
  average_rent_1br: /one-bedroom\s+unit\s+reached\s+\$([\d,]+)/,
  year_over_year_rent_growth: /year-over-year\s+increase\s+of\s+([\d.]+)%/,
};

/** Standard normal quantile at 0.99. */
const Z99 = 2.3263;

export class BenchProvider implements LlmProvider {
  readonly name = 'fake';
  readonly model = 'fake-bench';
  private readonly mu: number;
  private readonly sigma: number;
  private readonly random: () => number;

  constructor(private readonly opts: BenchProviderOptions) {
    this.mu = Math.log(Math.max(1, opts.medianMs));
    this.sigma = Math.max(
      0,
      Math.log(Math.max(opts.p99Ms, opts.medianMs) / Math.max(1, opts.medianMs)) / Z99,
    );
    this.random = opts.random ?? Math.random;
  }

  /** One log-normal latency sample (Box–Muller). */
  sampleLatencyMs(): number {
    const u1 = Math.max(this.random(), Number.EPSILON);
    const u2 = this.random();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    return Math.round(Math.exp(this.mu + this.sigma * z));
  }

  async extract(input: ExtractInput, log: LlmLogger): Promise<Map<string, LlmField>> {
    const t0 = Date.now();
    const latency = this.sampleLatencyMs();
    await sleep(latency, input.signal);
    if (this.random() < this.opts.errorRate) {
      await log({
        model: this.model,
        request: { fields: input.fields },
        error: 'simulated 429',
        latencyMs: Date.now() - t0,
      });
      throw retryable('LLM_RATE_LIMITED', 'Simulated rate limit (bench provider)');
    }
    const fields = input.fields.map(({ field }) => answer(field, input.text));
    await log({
      model: this.model,
      request: { fields: input.fields },
      response: fields,
      latencyMs: Date.now() - t0,
    });
    return new Map(fields.map((f) => [f.field, f]));
  }
}

export function answer(field: string, text: string): LlmField {
  const m = PATTERNS[field]?.exec(text);
  if (!m?.[1]) return { field, value: null, evidence: null, gap_reason: 'Not stated in the document.' };
  return { field, value: m[1].replace(/,/g, '').trim(), evidence: m[0].trim(), gap_reason: null };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error('aborted'));
      },
      { once: true },
    );
  });
}
