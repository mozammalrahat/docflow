import { describe, expect, it } from 'vitest';
import { DocumentStatus } from '../src/index.js';

describe('DocumentStatus', () => {
  it('accepts exactly the four statuses from the brief', () => {
    expect(DocumentStatus.options).toEqual(['queued', 'extracting', 'extracted', 'failed']);
    expect(DocumentStatus.safeParse('superseded').success).toBe(false);
  });
});
