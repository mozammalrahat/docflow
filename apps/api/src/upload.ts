import type { FastifyRequest } from 'fastify';
import { HttpError } from './errors.js';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const PDF_MIME = 'application/pdf';
const PDF_MAGIC = Buffer.from('%PDF-');

export interface ParsedUpload {
  fields: Record<string, string>;
  file: { bytes: Buffer; fileName: string; mimeType: string };
}

/** Read a multipart body with exactly one PDF file part plus optional text fields. */
export async function readPdfUpload(req: FastifyRequest): Promise<ParsedUpload> {
  if (!req.isMultipart()) {
    throw new HttpError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      'Send the PDF as multipart/form-data with a "file" field',
    );
  }
  const fields: Record<string, string> = {};
  let file: ParsedUpload['file'] | undefined;

  for await (const part of req.parts({ limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 10 } })) {
    if (part.type === 'file') {
      if (part.fieldname !== 'file') {
        await part.toBuffer();
        continue;
      }
      // The declared content type is ignored: it is client-controlled and the file is later served
      // from the app's origin. The bytes are what decide whether this is a PDF (checked below).
      file = { bytes: await part.toBuffer(), fileName: part.filename, mimeType: PDF_MIME };
    } else if (typeof part.value === 'string') {
      fields[part.fieldname] = part.value;
    }
  }

  if (!file || file.bytes.length === 0)
    throw new HttpError(400, 'FILE_REQUIRED', 'A non-empty "file" is required');
  // Trust the bytes, not the declared content type.
  if (!file.bytes.subarray(0, 1024).includes(PDF_MAGIC)) {
    throw new HttpError(415, 'NOT_A_PDF', 'The uploaded file is not a PDF');
  }
  return { fields, file };
}
