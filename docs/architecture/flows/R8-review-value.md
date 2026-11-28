# R8 — `POST /values/:id/review`: approve or correct a value

**Trigger:** **Approve** / **Confirm missing**, or **Correct** / **Fill in value** → "Save
correction" on a value card; "Change review" re-opens a reviewed card. **Entry point:**
[apps/api/src/routes/values.ts:16](../../../apps/api/src/routes/values.ts#L16).

**The point of this flow:** a review is an append-only annotation beside an immutable value; it is
stored exactly once per click even across retries; and it is only accepted on the document's
current version.

```mermaid
sequenceDiagram
  autonumber
  actor U as Reviewer
  participant B as Browser (ValueCard / useReview)
  participant A as API
  participant P as Postgres

  U->>B: Approve, or Correct + value + note
  B->>B: idempotencyKey = crypto.randomUUID() (once per click)
  B->>A: POST /api/values/:id/review<br/>Idempotency-Key: <key><br/>{action, value?, note?}
  A->>A: zod: id is uuid, body is approve | correct(value 1–500),<br/>key 8–200 chars
  A->>P: SELECT value_reviews WHERE client_request_id = key
  alt key already used for this value
    A-->>B: 200 {reviewId, reviewState, replayed: true}
  else key used for another value
    A-->>B: 409 IDEMPOTENCY_KEY_REUSED
  else new key
    rect rgb(227, 244, 234)
      note over A,P: ONE transaction
      A->>P: SELECT value + version + document … FOR SHARE OF documents
      alt value missing
        A-->>B: 404 VALUE_NOT_FOUND
      else value's version is not current
        A-->>B: 409 VERSION_NOT_CURRENT
      else correct with invalid value for the field type
        A-->>B: 422 INVALID_CORRECTION
      else ok
        A->>P: INSERT value_reviews (action, corrected_value normalised,<br/>note, source = human, client_request_id)
        A->>P: UPDATE extracted_values SET latest_review_id,<br/>review_state, review_carried = false
        P-->>A: COMMIT
        A-->>B: 201 {reviewId, valueId, reviewState, replayed: false}
      end
    end
  end
  B->>B: on 5xx / 429 / network: retry (≤ 3, backoff) with the SAME key
  B->>B: invalidate list + document → card moves to "Reviewed"
```

## Steps

| #     | Component      | What happens                                                                                                                                                       | Reads / writes                                        | Tx · lock                                          | If this step fails →                                                                                         |
| ----- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 1–2   | Browser        | One idempotency key per user action; the correction form is pre-filled with the current effective value                                                            | —                                                     | —                                                  | —                                                                                                            |
| 3–4   | API            | Validation: `id` must be a UUID; body is a discriminated union (`approve` with optional note ≤ 2000, or `correct` with a trimmed value 1–500 chars); header 8–200 chars | —                                                     | —                                                  | 400 `INVALID_REQUEST` with the failing path                                                                  |
| 5–7   | API → Postgres | **Replay check before any lock.** A stored review with this key is returned as-is                                                                                   | `value_reviews` by unique `client_request_id`         | plain read                                         | Key reused on a different value → 409 `IDEMPOTENCY_KEY_REUSED`                                                |
| 8     | API → Postgres | Load the value with its version and document; take a **shared** lock on the document row                                                                           | `extracted_values`, `document_versions`, `documents`  | **`FOR SHARE OF d`**: many reviews run in parallel, but they wait for (and block) `addVersion` / `commitRun` (`FOR UPDATE`) | —                                                                                                            |
| 9–10  | API            | Existence and **current-version** checks                                                                                                                           | —                                                     | same tx                                            | 404 `VALUE_NOT_FOUND`; 409 `VERSION_NOT_CURRENT`                                                              |
| 11    | API            | Corrections pass through the **same normaliser as LLM output** (`normalizeValue(field_type, value)`): money → `1234.56`, dates → ISO, percent/number → decimal       | —                                                     | —                                                  | 422 `INVALID_CORRECTION` ("Invalid date: …"), shown inline on the card                                      |
| 12–13 | API → Postgres | Append the review; move the value's denormalised pointer and state; a human review always clears `review_carried`                                                  | `value_reviews` insert; `extracted_values` 3 columns  | same tx                                            | Two identical requests racing past step 5: the unique key lets one in; the loser catches the violation and returns the replay |
| 14–15 | API → Browser  | 201 (new) or 200 (replay)                                                                                                                                          | —                                                     | —                                                  | —                                                                                                            |
| 16    | Browser        | `useReview` retries only transient errors (network, 5xx, 429), reusing the key, so a request whose response was lost is stored once                                | —                                                     | —                                                  | After 3 tries the error shows on the card                                                                    |
| 17    | Browser        | Invalidates list + document; on `VERSION_NOT_CURRENT` a toast explains that a newer version arrived                                                                | —                                                     | —                                                  | —                                                                                                            |

## The two kinds of review

| Action    | On a value                         | On a gap                                              | Stored                                    |
| --------- | ---------------------------------- | ----------------------------------------------------- | ----------------------------------------- |
| `approve` | "Approve": the extraction is right | "Confirm missing": the field really isn't there       | `action = approve`, `corrected_value` NULL |
| `correct` | "Correct": the right value is X    | "Fill in value": the model missed it, it's X          | `action = correct`, `corrected_value` normalised |

`effectiveValue` in every read = latest review's `corrected_value` if it is a correction, else the
extracted value. The extracted value and its quote are never modified.

## Why the document lock matters here

```mermaid
sequenceDiagram
  participant Rv as submitReview (v1 value)
  participant Doc as documents row
  participant Up as addVersion (v2)
  alt review first
    Rv->>Doc: FOR SHARE (granted)
    Up->>Doc: FOR UPDATE (waits)
    Rv->>Doc: v1 is current → review stored, COMMIT
    Doc-->>Up: granted → v2 becomes current
    note over Up: v2's commit later loads v1's latest reviews<br/>→ this review is carried over if unchanged
  else upload first
    Up->>Doc: FOR UPDATE (granted), v2 current, COMMIT
    Rv->>Doc: FOR SHARE (granted)
    Rv-->>Rv: v1 not current → 409 VERSION_NOT_CURRENT
  end
```

A review can never be accepted on a version that is no longer current, and it can never be lost
between versions: it lands before the switch (and is carried) or is rejected after it.

## Responses

| Status | Body / code                                      |
| ------ | ------------------------------------------------ |
| 201    | `{ reviewId, valueId, reviewState: approved \| corrected, replayed: false }` |
| 200    | same, `replayed: true`                           |
| 400    | `INVALID_REQUEST`                                |
| 404    | `VALUE_NOT_FOUND`                                |
| 409    | `VERSION_NOT_CURRENT`, `IDEMPOTENCY_KEY_REUSED`  |
| 422    | `INVALID_CORRECTION`                             |

## Notes and findings

- A replay returns the stored result **without comparing the payload**: the same key with a
  different action or value returns the original review. Standard idempotency-key behaviour, but
  undocumented to clients; the UI never reuses a key across different actions.
- While a new version is extracting, the current version has no values yet, so nothing is
  reviewable until extraction finishes; the previous version is read-only. This is the supersede
  policy's cost: reviewers wait seconds for the new version rather than reviewing stale data.
- The reviewer is always `reviewer` (no auth).

## Code

- Route: [apps/api/src/routes/values.ts:16](../../../apps/api/src/routes/values.ts#L16)
- Transaction: [packages/db/src/reviews.ts:38](../../../packages/db/src/reviews.ts#L38) (`submitReview`, `findReplay`)
- Normaliser: [packages/core/src/values.ts](../../../packages/core/src/values.ts) (`normalizeValue`)
- UI: [apps/web/src/components/ValueCard.tsx](../../../apps/web/src/components/ValueCard.tsx), `useReview` in [apps/web/src/lib/queries.ts](../../../apps/web/src/lib/queries.ts), [apps/web/src/lib/api.ts](../../../apps/web/src/lib/api.ts)

## Tests

- `apps/api/test/integration/api.test.ts` — "approves, and replays an identical request with the same
  Idempotency-Key"; "stores a correction beside the extracted value"; "404s unknown values";
  invalid corrections (e.g. money "five" → 422); `VERSION_NOT_CURRENT` on an old version's value
- `packages/db/test/integration/ledger.test.ts` — "stores a double-submitted review once (idempotency
  key)"; "rejects corrections that are not valid for the field type"
- `packages/core/test/values.test.ts` — normalisation rules
