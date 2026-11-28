import type {
  DocType,
  DocumentDetail,
  DocumentList,
  RetryAccepted,
  ReviewAccepted,
  ReviewRequest,
  UploadAccepted,
} from '@app/contracts';

/** Thin typed client over the HTTP API. The SPA always calls `/api/*` (Vite proxy in dev, nginx in Docker). */

const BASE = '/api';
export const LIST_PAGE_SIZE = 25;

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
  /** Network failures and 5xx/429 are worth retrying; 4xx are answers. */
  get retryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, init);
  } catch {
    throw new ApiRequestError(0, 'NETWORK', 'Cannot reach the server. Check your connection.');
  }
  const isJson = res.headers.get('content-type')?.includes('json');
  const body: unknown = isJson ? await res.json().catch(() => null) : null;
  if (!res.ok) {
    const err = (body as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiRequestError(res.status, err?.code ?? `HTTP_${res.status}`, err?.message ?? res.statusText);
  }
  return body as T;
}

export const api = {
  /** One page of the review list; `cursor` comes from the previous page's `nextCursor`. */
  listDocuments: (cursor?: string, limit = LIST_PAGE_SIZE) =>
    request<DocumentList>(
      `/documents?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    ),

  getDocument: (id: string, versionNo?: number) =>
    request<DocumentDetail>(
      versionNo === undefined
        ? `/documents/${encodeURIComponent(id)}`
        : `/documents/${encodeURIComponent(id)}/versions/${versionNo}`,
    ),

  fileUrl: (id: string, versionNo: number) =>
    `${BASE}/documents/${encodeURIComponent(id)}/versions/${versionNo}/file`,

  upload: (input: { type: DocType; file: File; title?: string }) => {
    const form = new FormData();
    form.append('type', input.type);
    if (input.title) form.append('title', input.title);
    form.append('file', input.file);
    return request<UploadAccepted>('/documents', { method: 'POST', body: form });
  },

  uploadVersion: (id: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return request<UploadAccepted>(`/documents/${encodeURIComponent(id)}/versions`, {
      method: 'POST',
      body: form,
    });
  },

  retry: (id: string) =>
    request<RetryAccepted>(`/documents/${encodeURIComponent(id)}/retry`, { method: 'POST' }),

  /** `idempotencyKey` is created once per user action and reused across automatic retries. */
  review: (valueId: string, body: ReviewRequest, idempotencyKey: string) =>
    request<ReviewAccepted>(`/values/${valueId}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
      body: JSON.stringify(body),
    }),
};

// Every query/mutation goes through `request`, so errors are always ApiRequestError.
declare module '@tanstack/react-query' {
  interface Register {
    defaultError: ApiRequestError;
  }
}
