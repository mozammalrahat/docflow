import { describe, expect, it, vi } from 'vitest';
import type { Db } from '@app/db';
import type { ExtractionQueue } from '@app/queue';
import { createDispatcher } from '../src/dispatcher.js';

const log = { warn: vi.fn() } as unknown as Parameters<typeof createDispatcher>[2];

describe('createDispatcher', () => {
  it('returns immediately even when Redis hangs, and gives up after the timeout', async () => {
    const queue = { getJob: () => new Promise(() => {}) } as unknown as ExtractionQueue;
    const db = { extractionRun: { updateMany: vi.fn() } } as unknown as Db;
    const dispatch = createDispatcher(db, queue, log, 50);

    const t0 = Date.now();
    dispatch('run-1');
    expect(Date.now() - t0).toBeLessThan(20);

    await vi.waitFor(() => expect(log.warn).toHaveBeenCalled(), { timeout: 1000 });
    expect(db.extractionRun.updateMany).not.toHaveBeenCalled();
  });
});
