/**
 * Every failure the worker can hit is classified exactly once, here, into:
 *   retryable     → back to `queued` (backoff), until the attempt budget is spent
 *   non-retryable → `failed` immediately (retrying would burn money for the same result)
 * Either way the run ends in a visible state with a code the UI can explain.
 */
export class ExtractionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'ExtractionError';
  }
}

export const retryable = (code: string, message: string) => new ExtractionError(code, message, true);
export const permanent = (code: string, message: string) => new ExtractionError(code, message, false);
