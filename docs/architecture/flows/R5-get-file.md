# R5 — `GET /documents/:id/versions/:n/file`: the original PDF

**Trigger:** the "Original PDF" link on the document page (opens in a new tab). **Entry point:**
[apps/api/src/routes/documents.ts:83](../../../apps/api/src/routes/documents.ts#L83).

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser (new tab)
  participant N as nginx
  participant A as API
  participant P as Postgres

  B->>N: GET /api/documents/:id/versions/:n/file
  N->>A: GET /documents/:id/versions/:n/file
  A->>P: SELECT version (document_id, version_no)<br/>JOIN document_files (bytes, mime_type)
  alt not found
    A-->>B: 404 VERSION_NOT_FOUND
  else found
    A->>A: file name: non [\w.-] characters → "_"
    A-->>B: 200 body = bytes<br/>Content-Type: stored mime_type<br/>Content-Disposition: inline, filename="…"
  end
```

## Steps

| #   | Component      | What happens                                                                         | Reads                               | Tx · lock  | If this step fails →            |
| --- | -------------- | ------------------------------------------------------------------------------------ | ----------------------------------- | ---------- | ------------------------------- |
| 1–2 | Browser → API  | Plain link, no JS                                                                    | —                                   | —          | —                               |
| 3   | API → Postgres | `getVersionFile` by the unique `(document_id, version_no)`                           | `document_versions`, `document_files` | plain read | 404 `VERSION_NOT_FOUND`          |
| 4–6 | API → Browser  | Sends the bytes with the **stored** content type, `inline` disposition and a sanitised file name | —                                   | —          | —                               |

PDF bytes live in a side table, so no other query (list, detail) ever loads them.

## Finding: stored cross-site scripting via the declared content type (security)

**What happens.** `readPdfUpload` accepts a file if the bytes contain `%PDF-` in the first 1 KB, but
it stores the **client-declared** multipart content type (`part.mimetype`) in
`document_files.mime_type`. This endpoint then serves the bytes back with that type, `inline`, from
the same origin as the app (`:8080` serves both the SPA and `/api`).

**Verified on the running stack:** a file containing `%PDF-1.4` followed by `<html><script>…`,
uploaded with `type=text/html`, is accepted (`202`) and served back as `Content-Type: text/html`,
`Content-Disposition: inline`. Opening the "Original PDF" link would run the script in the app's
origin. There is no `X-Content-Type-Options: nosniff` or `Content-Security-Policy` header either.

**Fix (small, recommended next):**

1. Store and serve `application/pdf` always; never echo the declared type.
2. Add `X-Content-Type-Options: nosniff` (and ideally a restrictive `Content-Security-Policy:
   sandbox` on this response).
3. Optionally parse the PDF at upload (it is parsed by the worker anyway) or serve files with
   `attachment` disposition.

Until then the risk is limited to users who can upload (there is no auth, so: anyone who can reach
the app).

## Code

- Route: [apps/api/src/routes/documents.ts:83](../../../apps/api/src/routes/documents.ts#L83)
- Query: [packages/db/src/queries.ts:304](../../../packages/db/src/queries.ts#L304) (`getVersionFile`)
- Where the type is stored: [apps/api/src/upload.ts](../../../apps/api/src/upload.ts) (`mimeType: part.mimetype`), [packages/db/src/documents.ts](../../../packages/db/src/documents.ts) (`insertVersion`)

## Tests

- `apps/api/test/integration/api.test.ts` — "serves the original PDF of a version" (happy path only;
  no test covers the content type of a hostile upload)
