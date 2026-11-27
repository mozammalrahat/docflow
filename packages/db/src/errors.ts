/** Errors the API maps to HTTP statuses. Anything else is a 500. */
export class NotFoundError extends Error {
  readonly status = 404;
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends Error {
  readonly status = 409;
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ConflictError';
  }
}

export class ValidationError extends Error {
  readonly status = 422;
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ValidationError';
  }
}

/**
 * The caller no longer owns the run (it was superseded, or its lease expired and another worker
 * claimed it). The caller must stop and write nothing.
 */
export class LostLeaseError extends Error {
  constructor(readonly runId: string) {
    super(`Lost ownership of extraction run ${runId}`);
    this.name = 'LostLeaseError';
  }
}
