# B3 — Evidence validation: LLM candidate → value or gap

**Trigger:** inside B2, after the LLM answers and before the commit. Pure function, no I/O.
**Code:** [packages/core/src/evidence.ts](../../../packages/core/src/evidence.ts) (`validateField`,
`validateExtraction`), [text.ts](../../../packages/core/src/text.ts),
[values.ts](../../../packages/core/src/values.ts).

**The point of this flow:** the hallucination defence. A value is stored only if the quote the model
gives for it appears **verbatim** in this version's stored text. Anything else is stored as a gap with
a reason, never as a value.

```mermaid
flowchart TD
  start(["catalogue field + LLM candidate<br/>{value, evidence, gap_reason}"]) --> ret{"did the model<br/>return the field?"}
  ret -->|no| g1["GAP not_returned"]:::gap
  ret -->|yes| val{"value null<br/>or blank?"}
  val -->|yes| g2["GAP not_found<br/>detail = model's gap_reason"]:::gap
  val -->|no| ev{"evidence null<br/>or blank?"}
  ev -->|yes| g3["GAP missing_evidence"]:::gap
  ev -->|no| len{"normalised quote<br/>≥ 5 characters?"}
  len -->|no| g4["GAP evidence_too_short"]:::gap
  len -->|yes| find{"quote found in this<br/>version's normalised text?"}
  find -->|no| g5["GAP evidence_not_in_document<br/>detail = the rejected quote"]:::gap
  find -->|yes| norm{"value parses as<br/>the field's type?"}
  norm -->|no| g6["GAP invalid_value_format"]:::gap
  norm -->|yes| keep["VALUE kept<br/>normalized_value, raw_value, evidence,<br/>evidence_start / evidence_end (raw offsets)"]:::ok
  keep --> cons{"value appears<br/>inside its own quote?"}
  cons -->|yes| ok["consistency = ok"]:::ok
  cons -->|no| warn["consistency = value_not_in_evidence<br/>(kept, amber chip in the UI)"]:::warn

  classDef gap fill:#fbe4e1,stroke:#c0392b,color:#5c140c
  classDef ok fill:#e3f4ea,stroke:#2e9d63,color:#123d26
  classDef warn fill:#fff3d6,stroke:#b07a1a,color:#5c3d00
```

Checks run in this order and stop at the first failure, so each gap has exactly one reason.
`validateExtraction` returns exactly one result per catalogue field, in catalogue order; extra fields
the model invents are ignored.

## What "verbatim" means

Both the document text and the quote go through the same normalisation (`normalizeWithMap`), which
erases only differences that carry no meaning between a PDF extractor and an LLM:

| Normalised                                                         | Not normalised (still must match exactly) |
| ------------------------------------------------------------------ | ----------------------------------------- |
| Unicode NFKC (ligatures like "ﬁ" → "fi", full-width forms)          | Letter case                               |
| Curly quotes `‘ ’ “ ”` → `' "`, primes                             | Words, digits, punctuation                |
| Dash variants `‐ ‑ ‒ – — ― −` → `-`                                 | Word order                                |
| Any run of whitespace (spaces, NBSP, newlines) → one space          | Anything fuzzy: no edit distance at all   |

The normaliser keeps a map from each normalised character back to its index in the raw text, so a
match found in normalised space becomes `[evidence_start, evidence_end)` in the **stored raw text**,
which is exactly what the UI highlights.

```mermaid
flowchart LR
  raw["raw parsed_text<br/>…Total Due:␠␠$6,126.45…"] --> n1["normalizeWithMap<br/>text + toRaw[]"]
  q["model quote<br/>Total Due: $6,126.45"] --> n2["normalizeText"]
  n1 --> f["indexOf in normalised text"]
  n2 --> f
  f --> o["toRaw[start], toRaw[end-1] + 1<br/>→ offsets into raw text"]
  o --> ui["UI: text.slice(start, end)<br/>is highlighted"]
```

## Value normalisation (the same function validates reviewer corrections, R8)

| Type      | Accepted examples                                  | Canonical form | Rejected                                 |
| --------- | -------------------------------------------------- | -------------- | ---------------------------------------- |
| `money`   | `5230.29`, `$5,230.29`, `USD 5230.29`              | `5230.29` (≥ 2 decimals) | words ("five"), ranges              |
| `date`    | `2025-03-01`, `March 1, 2025`, `1 March 2025`      | `2025-03-01`   | slash dates (`03/01/2025` is ambiguous)   |
| `percent` | `4.2`, `4.2%`, `4.2 percent`                       | `4.2`          | non-numbers                              |
| `number`  | `24`, `1,200`                                      | `24`, `1200`   | non-numbers                              |
| `string`  | anything non-empty                                 | normalised text | empty                                   |

## Guarantees

- **No value without a quote that exists in that version's text.** A quote copied from v1 is a gap
  when extracting v2 if v2 no longer contains it.
- **Gaps are explicit and explained,** never silently dropped and never filled with a guess.
- **Highlights are exact:** offsets point into the same stored string the UI displays.

## Notes and findings

- **Ambiguous quotes highlight the first occurrence.** `findNormalized` counts occurrences, but the
  count is not stored or shown; a short quote that appears twice is accepted and highlighted at its
  first position. The 5-character minimum keeps this rare; storing `occurrences` and flagging > 1
  would make it visible.
- The consistency check is deliberately soft: "twenty-four (24)" → `24` is legitimate, so a value
  missing from its quote is flagged, not rejected.

## Tests

- `packages/core/test/evidence.test.ts` — "keeps a value whose evidence is verbatim, with highlight
  offsets into the raw text"; "accepts quotes that differ only in whitespace and quote glyphs";
  "flags (but keeps) a value that does not appear in its own quote"; "turns a paraphrased quote into
  a gap, never a value"; "validates against THIS version: a v1 quote is a gap when extracting v2";
  "records the model's reason when it reports a field absent"; "accepts a correct extraction of
  every fixture document"
- `packages/core/test/text.test.ts`, `values.test.ts` — normalisation and offsets
