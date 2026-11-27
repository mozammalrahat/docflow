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

describe('redisConnection', () => {
  it('parses REDIS_URL into ioredis options BullMQ workers accept', async () => {
    const { redisConnection } = await import('../src/index.js');
    expect(redisConnection('redis://:s%40cret@redis:6380/2')).toEqual({
      host: 'redis',
      port: 6380,
      password: 's@cret',
      db: 2,
      maxRetriesPerRequest: null,
    });
    expect(redisConnection('redis://localhost')).toEqual({
      host: 'localhost',
      port: 6379,
      maxRetriesPerRequest: null,
    });
  });
});
