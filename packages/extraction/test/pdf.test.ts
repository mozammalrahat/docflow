import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PARSER_VERSION, PdfParseError, parsePdf } from '../src/pdf.js';

const root = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));

// The core package tests evidence/carry-over against these snapshots; this test keeps them
// identical to what the production parser produces. Regenerate with UPDATE_TEXT_SNAPSHOTS=1.
const FIXTURES = ['invoice-001', 'invoice-001.v2', 'lease-excerpt-001', 'market-report-excerpt-001'];

describe('parsePdf', () => {
  it.each(FIXTURES)('%s matches the text snapshot used by core tests', async (name) => {
    const parsed = await parsePdf(readFileSync(root(`fixtures/documents/${name}.pdf`)));
    const snapshotPath = root(`packages/core/test/fixtures/${name}.txt`);
    if (process.env.UPDATE_TEXT_SNAPSHOTS) writeFileSync(snapshotPath, parsed.text);
    expect(parsed.text).toBe(readFileSync(snapshotPath, 'utf8'));
    expect(parsed.pageCount).toBe(1);
    expect(parsed.parserVersion).toBe(PARSER_VERSION);
  });

  it('does not mutate or detach the caller buffer', async () => {
    const bytes = new Uint8Array(readFileSync(root('fixtures/documents/invoice-001.pdf')));
    const before = bytes.byteLength;
    await parsePdf(bytes);
    expect(bytes.byteLength).toBe(before);
  });

  it('rejects bytes that are not a PDF with a typed, permanent error', async () => {
    const err = await parsePdf(new TextEncoder().encode('not a pdf')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PdfParseError);
    expect((err as PdfParseError).code).toBe('PDF_INVALID');
  });
});
