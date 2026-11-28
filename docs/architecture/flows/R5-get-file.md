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
    A-->>B: 200 body = bytes<br/>Content-Type: application/pdf, nosniff<br/>Content-Disposition: inline, filename="…"
  end
```

## Steps

| #   | Component      | What happens                                                                         | Reads                               | Tx · lock  | If this step fails →            |
| --- | -------------- | ------------------------------------------------------------------------------------ | ----------------------------------- | ---------- | ------------------------------- |
| 1–2 | Browser → API  | Plain link, no JS                                                                    | —                                   | —          | —                               |
| 3   | API → Postgres | `getVersionFile` by the unique `(document_id, version_no)`                           | `document_versions`, `document_files` | plain read | 404 `VERSION_NOT_FOUND`          |
| 4–6 | API → Browser  | Sends the bytes as `application/pdf` with `nosniff`, `inline`, sanitised file name; never the stored or declared type | —                                   | —          | —                               |

PDF bytes live in a side table, so no other query (list, detail) ever loads them.

## Fixed finding: stored cross-site scripting via the declared content type

**What happened.** `readPdfUpload` accepted a file if the bytes contained `%PDF-` in the first 1 KB,
but stored the **client-declared** multipart content type in `document_files.mime_type`, and this
endpoint served the bytes back with that type, `inline`, from the app's own origin (`:8080` serves
both the SPA and `/api`). Verified on the running stack: a file containing `%PDF-1.4` followed by
`<html><script>…`, uploaded as `text/html`, came back as `Content-Type: text/html`. Opening the
"Original PDF" link would have run the script in the app's origin.

**Fix.**

1. Uploads always store `application/pdf`; the declared type is ignored (the bytes decide).
2. This endpoint always sends `Content-Type: application/pdf` (rows stored before the fix may still
   hold a declared type; it is never echoed) and `X-Content-Type-Options: nosniff`, so the browser
   can't reinterpret the bytes as HTML.
3. No `Content-Security-Policy: sandbox`: Chrome can refuse to display a PDF inline under it (not
   verified here), and with the two headers above the response can't execute in our origin anyway.

Verified after the fix: the same probe document, stored before the fix as `text/html`, is now served
as `application/pdf` with `nosniff`. The regression test fails on the old code and passes on the new.

## Code

- Route: [apps/api/src/routes/documents.ts:83](../../../apps/api/src/routes/documents.ts#L83)
- Query: [packages/db/src/queries.ts:317](../../../packages/db/src/queries.ts#L317) (`getVersionFile`)
- Where the type is set: [apps/api/src/upload.ts](../../../apps/api/src/upload.ts) (`PDF_MIME`), [packages/db/src/documents.ts](../../../packages/db/src/documents.ts) (`insertVersion`)

## Tests

- `apps/api/test/integration/api.test.ts` — "serves the original PDF of a version"; "never serves
  an upload as anything but a PDF, whatever type the client declared" (a hostile upload and a row
  stored before the fix)
