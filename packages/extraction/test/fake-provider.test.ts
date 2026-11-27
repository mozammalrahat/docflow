import { describe, expect, it, vi } from 'vitest';
import { FakeProvider } from '../src/index.js';

describe('FakeProvider', () => {
  it('returns fields keyed by name and logs the call', async () => {
    const log = vi.fn(async () => {});
    const provider = new FakeProvider(() => [{ field: 'a', value: '1', evidence: 'A: 1', gap_reason: null }]);
    const out = await provider.extract({ text: 'A: 1', fields: [{ field: 'a', type: 'number' }] }, log);
    expect(out.get('a')?.value).toBe('1');
    expect(log).toHaveBeenCalledOnce();
  });

  it('honours abort while delayed', async () => {
    const ac = new AbortController();
    const provider = new FakeProvider(() => [], 10_000);
    const pending = provider.extract({ text: '', fields: [], signal: ac.signal }, async () => {});
    ac.abort(new Error('lease lost'));
    await expect(pending).rejects.toThrow('lease lost');
  });
});
