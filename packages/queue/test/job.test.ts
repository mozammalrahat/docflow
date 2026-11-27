import { describe, expect, it } from 'vitest';
import { parseExtractionJob } from '../src/index.js';

describe('extraction job payload', () => {
  it('carries only a run id', () => {
    const runId = '7f1c1a7e-8b9c-4c7e-9f2a-1d2e3f4a5b6c';
    expect(parseExtractionJob({ runId })).toEqual({ runId });
  });

  it('rejects extra state smuggled into Redis', () => {
    expect(() =>
      parseExtractionJob({ runId: '7f1c1a7e-8b9c-4c7e-9f2a-1d2e3f4a5b6c', status: 'done' }),
    ).toThrow();
  });
});
