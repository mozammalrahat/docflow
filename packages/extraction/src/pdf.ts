import { extractText, getDocumentProxy } from 'unpdf';

/**
 * Bumped whenever parsing output could change. Stored per document version so a parser
 * upgrade never silently rewrites the text that earlier versions' evidence was validated against.
 */
export const PARSER_VERSION = 'unpdf-2/v1';

export interface ParsedPdf {
  text: string;
  pageCount: number;
  parserVersion: string;
}

export class PdfParseError extends Error {
  constructor(
    readonly code: 'PDF_INVALID' | 'PDF_NO_TEXT',
    message: string,
  ) {
    super(message);
    this.name = 'PdfParseError';
  }
}

const PAGE_SEPARATOR = '\n\n';

/**
 * PDF bytes → canonical text. The output is NFKC-normalised with LF line endings so that the
 * stored text, evidence offsets and the validator all operate on exactly the same string.
 */
export async function parsePdf(bytes: Uint8Array): Promise<ParsedPdf> {
  let pages: string[];
  let pageCount: number;
  try {
    // unpdf/pdf.js may detach the buffer it is given; never hand it the caller's copy.
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const out = await extractText(pdf, { mergePages: false });
    pages = out.text;
    pageCount = out.totalPages;
  } catch (err) {
    throw new PdfParseError('PDF_INVALID', `Could not read PDF: ${(err as Error).message}`);
  }

  const text = pages
    .map((p) => p.normalize('NFKC').replace(/\r\n?/g, '\n').trimEnd())
    .join(PAGE_SEPARATOR)
    .trim();

  if (text.length === 0) {
    throw new PdfParseError('PDF_NO_TEXT', 'PDF contains no extractable text (scanned image?)');
  }
  return { text, pageCount, parserVersion: PARSER_VERSION };
}
