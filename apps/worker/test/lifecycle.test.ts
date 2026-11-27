import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { Lifecycle } from '../src/lifecycle.js';

const log = pino({ level: 'silent' });

describe('Lifecycle', () => {
  it('runs closers in reverse registration order, once', async () => {
    const order: string[] = [];
    const lc = new Lifecycle(log);
    lc.onShutdown(async () => void order.push('queue'));
    lc.onShutdown(async () => void order.push('worker'));
    await Promise.all([lc.shutdown('test'), lc.shutdown('again')]);
    expect(order).toEqual(['worker', 'queue']);
    expect(lc.isStopping).toBe(true);
  });

  it('keeps going when a closer throws', async () => {
    const order: string[] = [];
    const lc = new Lifecycle(log);
    lc.onShutdown(async () => void order.push('db'));
    lc.onShutdown(async () => {
      throw new Error('boom');
    });
    await lc.shutdown('test');
    expect(order).toEqual(['db']);
  });

  it('gives up at the deadline instead of hanging', async () => {
    const lc = new Lifecycle(log, 50);
    lc.onShutdown(() => new Promise(() => {}));
    const t0 = Date.now();
    await lc.shutdown('test');
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
