# U1 — UI freshness: adaptive polling and cache invalidation

**Trigger:** any page in the review UI. **Code:**
[apps/web/src/lib/queries.ts](../../../apps/web/src/lib/queries.ts),
[apps/web/src/lib/api.ts](../../../apps/web/src/lib/api.ts),
[apps/web/src/main.tsx](../../../apps/web/src/main.tsx), `HealthBanner` in
[apps/web/src/App.tsx](../../../apps/web/src/App.tsx).

**The decision:** poll, adaptively. Extraction takes a few seconds and state changes are few, so
polling every 2 s while something is in flight feels live; it needs no extra infrastructure, and it
survives API restarts with no reconnect logic. SSE would be worth it with many reviewers watching
large batches (X5).

## When each query refetches

```mermaid
flowchart TD
  q(["a query has data"]) --> hidden{"tab hidden?"}
  hidden -->|yes| pause["no polling<br/>(TanStack default:<br/>no background refetch)"]
  hidden -->|no| active{"anything shown is<br/>queued or extracting?"}
  active -->|yes| fast["refetch every 2 s"]
  active -->|no| slow["refetch every 15 s<br/>(picks up other people's<br/>uploads and reviews)"]
  focus(["window regains focus"]) --> now["refetch immediately"]
  mut(["this user uploads, reviews or retries"]) --> inv["invalidate affected queries<br/>→ refetch immediately"]
```

| Query                      | Key                                   | Fast (2 s) when                                         | Otherwise | Retries                                 |
| -------------------------- | ------------------------------------- | ------------------------------------------------------- | --------- | --------------------------------------- |
| `useDocuments` (R3)        | `['documents']`                       | any document `queued` / `extracting`                    | 15 s      | ≤ 3, only network / 5xx / 429           |
| `useDocument` (R4)         | `['document', id, versionNo \| 'current']` | the document, or the viewed version, `queued` / `extracting` | 15 s      | same                                    |
| `HealthBanner` (R9)        | `['readyz']`                          | —                                                       | 15 s      | none (the banner *is* the error display) |

## What each action invalidates

```mermaid
sequenceDiagram
  autonumber
  participant U as Reviewer
  participant C as TanStack Query cache
  participant A as API

  U->>A: POST /values/:id/review (useReview, Idempotency-Key)
  A-->>U: 201
  U->>C: invalidate ['documents'] and ['document', id, *]
  C->>A: GET /documents/:id (now) and GET /documents (now)
  A-->>C: fresh progress, card moves to "Reviewed"
```

| Mutation                         | Invalidates                                   | Effect                                                         |
| -------------------------------- | --------------------------------------------- | -------------------------------------------------------------- |
| Upload (`useUpload`)             | `['documents']`                               | New row appears as `queued`; list switches to 2 s polling      |
| New version (`useUploadVersion`) | `['documents']`, `['document', id]` (all versions) | Page shows "Extracting…"; polls at 2 s until extracted    |
| Retry (`useRetry`)               | same                                          | Failed → `queued`; polls at 2 s                                |
| Review (`useReview`)             | same                                          | Progress and grouping update; list count updates               |

## Errors

All requests go through one `request()` helper that turns every failure into an `ApiRequestError`
with `status`, a stable `code` and `retryable` (`status 0` network, 429, 5xx). Queries retry only
retryable errors; 4xx answers are shown as they are. The last good data stays on screen during an
outage, and the health banner explains what is down.

## Guarantees

- **A reviewer sees extraction finish within ~2 s** without touching anything.
- **Nothing polls when nobody is looking** (hidden tab).
- **The UI never needs to know about Redis or workers:** everything it shows is derived server-side
  from Postgres on each request.

## Tests

- No automated test drives the polling intervals. Checked by hand in the browser: a document
  uploaded from another client appeared after 12 s, within the 15 s idle interval. The 2 s interval
  while extracting was not timed separately. `apps/web/test/review-order.test.ts` covers the
  ordering logic the refetched data feeds.
