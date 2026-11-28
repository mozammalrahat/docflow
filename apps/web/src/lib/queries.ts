import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DocType, DocumentStatus, ReviewRequest } from '@app/contracts';
import { api, ApiRequestError } from './api';

/**
 * Freshness: adaptive polling. While anything on screen is queued/extracting we poll every 2 s;
 * otherwise every 15 s, so uploads and reviews by other people still show up (and window focus
 * refetches immediately). Polling pauses while the tab is hidden. Extraction takes
 * seconds, so 2 s feels live without SSE/WebSocket infrastructure — see README "Open decisions".
 */
export const POLL_MS = 2000;
export const IDLE_POLL_MS = 15_000;
export const isActive = (s: DocumentStatus) => s === 'queued' || s === 'extracting';

export const keys = {
  list: ['documents'] as const,
  doc: (id: string, versionNo?: number) => ['document', id, versionNo ?? 'current'] as const,
};

const retryTransient = (count: number, err: ApiRequestError) =>
  count < 3 && (!(err instanceof ApiRequestError) || err.retryable);

/** One page of the list. Polling refreshes only the page on screen, so its cost is O(page size). */
export function useDocuments(cursor?: string) {
  return useQuery({
    queryKey: [...keys.list, cursor ?? 'first'],
    queryFn: () => api.listDocuments(cursor),
    placeholderData: keepPreviousData,
    retry: retryTransient,
    refetchInterval: (q) =>
      q.state.data?.documents.some((d) => isActive(d.status)) ? POLL_MS : IDLE_POLL_MS,
  });
}

export function useDocument(id: string, versionNo?: number) {
  return useQuery({
    queryKey: keys.doc(id, versionNo),
    queryFn: () => api.getDocument(id, versionNo),
    retry: retryTransient,
    refetchInterval: (q) => {
      const d = q.state.data;
      if (!d) return false;
      return isActive(d.status) || (d.version && ['queued', 'extracting'].includes(d.version.status))
        ? POLL_MS
        : IDLE_POLL_MS;
    },
  });
}

function useInvalidateDocument() {
  const qc = useQueryClient();
  return (id: string) =>
    Promise.all([
      qc.invalidateQueries({ queryKey: keys.list }),
      qc.invalidateQueries({ queryKey: ['document', id] }),
    ]);
}

export function useUpload() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.upload,
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.list }),
  });
}

export function useUploadVersion() {
  const invalidate = useInvalidateDocument();
  return useMutation({
    mutationFn: ({ id, file }: { id: string; file: File }) => api.uploadVersion(id, file),
    onSuccess: (_r, { id }) => invalidate(id),
  });
}

export function useRetry() {
  const invalidate = useInvalidateDocument();
  return useMutation({
    mutationFn: (id: string) => api.retry(id),
    onSettled: (_r, _e, id) => invalidate(id),
  });
}

export interface ReviewVars {
  documentId: string;
  valueId: string;
  body: ReviewRequest;
  idempotencyKey: string;
}

/**
 * Reviews retry transient failures automatically with the SAME idempotency key, so a request that
 * reached the server but lost its response is stored once, never twice.
 */
export function useReview() {
  const invalidate = useInvalidateDocument();
  return useMutation({
    mutationFn: (v: ReviewVars) => api.review(v.valueId, v.body, v.idempotencyKey),
    retry: retryTransient,
    retryDelay: (n) => Math.min(500 * 2 ** n, 4000),
    onSettled: (_r, _e, v) => invalidate(v.documentId),
  });
}

export type { DocType };
