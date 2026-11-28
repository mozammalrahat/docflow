# R6 — `GET /documents/:id/progress`: review counts

**Trigger:** API clients and integrations. The UI doesn't call it (it gets the same counts inside
R3 and R4), but the brief requires the endpoint. **Entry point:**
[apps/api/src/routes/documents.ts:93](../../../apps/api/src/routes/documents.ts#L93).

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant A as API
  participant P as Postgres

  C->>A: GET /documents/:id/progress
  A->>P: SELECT document → current version (version_no)<br/>→ values (review_state, review_carried, is_gap)
  alt document missing
    A-->>C: 404 DOCUMENT_NOT_FOUND
  else
    A->>A: computeProgress(values)
    A-->>C: 200 {versionNo, total, pending, approved, corrected, carriedOver, gaps}
  end
```

## Steps

| #   | Component      | What happens                                                                 | Reads                                             | Tx · lock  | If this step fails →     |
| --- | -------------- | ---------------------------------------------------------------------------- | ------------------------------------------------- | ---------- | ------------------------ |
| 1   | Client → API   | Path param validated (≤ 200 chars)                                            | —                                                 | —          | 400 `INVALID_REQUEST`    |
| 2   | API → Postgres | `getProgress`: only the three denormalised columns of the current version's values | `documents`, `document_versions`, `extracted_values` | plain read | 404 `DOCUMENT_NOT_FOUND` |
| 3–5 | API            | Buckets are exclusive and sum to `total`; `gaps` overlaps them               | —                                                 | —          | —                        |

## Bucket rules

| Bucket        | Condition                                       |
| ------------- | ----------------------------------------------- |
| `pending`     | `review_state = 'pending'` (includes unreviewed gaps) |
| `carriedOver` | reviewed and `review_carried = true`            |
| `approved`    | `review_state = 'approved'` and not carried      |
| `corrected`   | `review_state = 'corrected'` and not carried     |
| `gaps`        | `is_gap = true` (informational, overlaps the above) |

While the current version is still extracting it has no values, so every count is 0 and
`versionNo` is the new version's number.

## Code

- Route: [apps/api/src/routes/documents.ts:93](../../../apps/api/src/routes/documents.ts#L93)
- Query: [packages/db/src/queries.ts:282](../../../packages/db/src/queries.ts#L282) (`getProgress`)
- Buckets: [packages/core/src/review.ts](../../../packages/core/src/review.ts) (`computeProgress`)

## Tests

- `packages/core/test/review.test.ts` — bucket rules. The endpoint itself has no dedicated API test;
  the same computation is asserted through the list and detail responses.
