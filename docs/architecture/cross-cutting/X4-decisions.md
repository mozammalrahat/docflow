# X4 — Architecture decision records

Short records of the decisions that shape the system: the context, what was chosen, what it costs,
and what was rejected. Each is "accepted" for this build; the X5 column says what would reopen it.

---

## ADR-001 — Three deployables in a modular monorepo, not microservices

- **Context.** The brief asks for a Turborepo monorepo and warns that some options are "deliberately
  tempting". The system's correctness rests on single Postgres transactions (upload + run, commit +
  carry-over, review + state).
- **Decision.** Three deployables (`api`, `worker`, `web`) and five libraries with enforced
  dependency directions (03). The API and worker share one implementation of every state transition
  (`@app/db`).
- **Consequences.** + No distributed transactions or service-to-service calls; + API and workers
  scale independently (two workers from day one); − one database is a shared dependency.
- **Rejected.** Service per concern (ingest / extraction / review): network hops and sagas to keep
  consistent what one transaction does today.
- **Revisit when** independent teams own parts of the domain, or extraction needs a different
  runtime.

## ADR-002 — Postgres is the ledger, Redis is a doorbell

- **Context.** "Redis coordinates work; anything that must survive lives in Postgres." "A Redis flush
  is not a disaster. We will do this."
- **Decision.** Every state transition is in Postgres. Jobs carry `{ runId }` only. The run row is the
  outbox; a reconciler re-derives Redis from Postgres. Upload commits first and dispatches after.
- **Consequences.** + FLUSHALL, Redis outages and lost dispatches are recoverable by construction;
  + uploads never wait for Redis; − up to 40 s extra latency after a flush; − a reconciler to operate.
- **Rejected.** Transactional outbox table + separate relay (the run row already is the outbox);
  BullMQ as the source of truth (doesn't survive FLUSHALL); dispatch inside the transaction (couples
  upload latency and success to Redis).

## ADR-003 — Leases with fencing tokens for exactly-once results

- **Context.** Workers crash, stall and get duplicate deliveries; values must never be duplicated.
- **Decision.** Claim = conditional update that increments `attempt` (the fencing token) and sets a
  lease; heartbeats extend it; every later write is fenced on `attempt`; the commit is one
  transaction. Unique constraints back it up.
- **Consequences.** + At-least-once delivery becomes exactly-once results; + a crashed worker's run
  is recovered automatically; − recovery after SIGKILL takes a lease length (≤ 70 s).
- **Rejected.** Relying on BullMQ's job locks alone (lost on FLUSHALL, not visible to Postgres);
  `SELECT … FOR UPDATE` held across the LLM call (long transactions holding locks for seconds).

## ADR-004 — A new version supersedes in-flight extraction

- **Context.** "A new version can arrive while the previous one is still extracting. Decide …"
- **Decision.** Supersede, in the same transaction that makes the new version current. The old
  worker learns at its next heartbeat (≤ 15 s), aborts the LLM call and writes nothing.
- **Consequences.** + Reviewers always work on the latest document; + no tokens spent on obsolete
  versions; − nothing is reviewable until the new version finishes (seconds).
- **Rejected.** Reject (pushes a timing problem onto users); queue behind (spends tokens and reviewer
  time on an obsolete version).

## ADR-005 — Corrections are annotations beside immutable values

- **Context.** "Whether a correction replaces the value or lives beside it as an annotation is your call."
- **Decision.** `extracted_values` are immutable model output; `value_reviews` are append-only;
  `effectiveValue = correction ?? extracted`. Review state is denormalised onto the value in the same
  transaction.
- **Consequences.** + Full provenance (what the model said, what it quoted, who changed it, why);
  + carry-over compares like with like (extracted values) and carries the correction; − reads must
  compute the effective value (one coalesce).
- **Rejected.** Overwriting the value (loses provenance and breaks version-to-version comparison).

## ADR-006 — "Unchanged" means same value and the evidence still stands

- **Context.** "Deciding what 'unchanged' means — and making it hold up when the whole document's
  text shifts around — is yours to design."
- **Decision.** Unchanged ⇔ both gaps, or same extracted value **and** (same normalised quote **or**
  the old quote still verbatim in the new text). Baseline = latest earlier succeeded version.
- **Consequences.** + Position-independent; + robust to the model quoting a different passage;
  + never auto-carries a changed value; − a value that is the same but whose original passage was
  reworded goes back to pending (conservative by design).
- **Rejected.** Offsets / line diffs (everything shifts when a header is added); value-only
  comparison (would carry a coincidentally equal value from a different passage); fuzzy matching
  (would let paraphrases through).

## ADR-007 — Verbatim evidence with light, explicit normalisation

- **Context.** "Validate that the quoted evidence actually appears verbatim … this is your
  hallucination defence."
- **Decision.** Match after NFKC, quote/dash/whitespace unification only; case-sensitive; no fuzzy
  matching; minimum 5 characters; otherwise a gap with a reason.
- **Consequences.** + A paraphrase can never pass; + offsets map back to the raw text for
  highlighting; − occasionally a genuinely correct value is a gap because the model reformatted the
  quote (the reviewer fills it in).
- **Rejected.** Edit distance / embeddings (turns the defence into a judgement call).

## ADR-008 — Store each version's parsed text, write-once

- **Context.** "Evidence validation and the review UI for version N must always work against version
  N's text, including after version N+1 exists."
- **Decision.** Parse once per version, store the text with the parser version, never rewrite it.
- **Consequences.** + Version N's offsets and quotes are valid forever, even after a parser upgrade;
  + retries reuse the same text; − storage (small for text).
- **Rejected.** Re-parsing on demand (a library upgrade would silently change what old evidence is
  checked against).

## ADR-009 — Adaptive polling for UI freshness

- **Context.** "Whether the UI polls, streams, or refreshes on demand is your call — pick what this
  problem actually needs and say why."
- **Decision.** Poll every 2 s while anything shown is in flight, 15 s otherwise, paused while hidden;
  invalidate on every mutation.
- **Consequences.** + Feels live for second-scale extractions; + no connection state, survives API
  restarts; − idle requests every 15 s per open tab.
- **Rejected.** SSE / WebSocket (infrastructure and reconnect logic for a handful of slow state
  changes); manual refresh (reviewers would miss completions).
- **Revisit when** many reviewers watch large batches (X5).

## ADR-010 — Gemini behind a provider interface, retries owned by the ledger

- **Context.** LLM extraction is required; the provider is open. The user chose Gemini.
- **Decision.** `@google/genai` with a per-field required JSON schema, `gemini-3.5-flash-lite` by
  default (`GEMINI_MODEL`), SDK retries off, errors classified by status code into retryable and
  permanent. Every call logged to `llm_calls`.
- **Consequences.** + Retries are visible and bounded in Postgres; + every extraction is debuggable;
  + swapping vendors is one `LlmProvider` implementation.
- **Rejected.** SDK-internal retries (invisible, multiply with ours); free-text output parsed by
  regex.

## ADR-011 — Serve uploads only as PDF

- **Context.** Found while documenting R5: the declared content type was stored and served back
  inline from the app's origin, enabling stored XSS.
- **Decision.** Accept on bytes (`%PDF-`), always store and serve `application/pdf` with `nosniff`;
  no CSP sandbox (Chrome can refuse to render a PDF inline under it; not verified here, and the two
  headers above already close the hole).
- **Consequences.** + Uploaded content can't execute in the app's origin; − none for legitimate use.
