/**
 * Deterministic text normalisation used on BOTH sides of evidence matching.
 *
 * "Verbatim" means the same characters, but PDF extraction and LLM quoting disagree on things
 * that carry no meaning: runs of spaces/newlines, curly vs straight quotes, dash variants,
 * NBSP, ligatures. We erase exactly those differences and nothing else. In particular this is
 * case-sensitive and never fuzzy: a paraphrase must not match.
 */

const GLYPHS: Readonly<Record<string, string>> = {
  '‘': "'",
  '’': "'",
  '‚': "'",
  '‛': "'",
  '′': "'",
  '“': '"',
  '”': '"',
  '„': '"',
  '″': '"',
  '‐': '-',
  '‑': '-',
  '‒': '-',
  '–': '-',
  '—': '-',
  '―': '-',
  '−': '-',
};

const WHITESPACE = /\s/u;

export interface NormalizedText {
  /** Normalised string used for matching. */
  readonly text: string;
  /** toRaw[i] = index in the original string of normalised character i. */
  readonly toRaw: readonly number[];
}

/** Normalise and keep a map back to original offsets, so matches can be highlighted in the raw text. */
export function normalizeWithMap(raw: string): NormalizedText {
  const out: string[] = [];
  const toRaw: number[] = [];
  let pendingSpaceAt = -1;

  for (let i = 0; i < raw.length; i++) {
    const code = raw.codePointAt(i)!;
    const ch = String.fromCodePoint(code);
    const width = ch.length; // 2 for astral code points
    const expanded = (GLYPHS[ch] ?? ch).normalize('NFKC');

    for (const c of expanded) {
      const mapped = GLYPHS[c] ?? c;
      if (WHITESPACE.test(mapped)) {
        if (out.length > 0 && pendingSpaceAt < 0) pendingSpaceAt = i;
        continue;
      }
      if (pendingSpaceAt >= 0) {
        out.push(' ');
        toRaw.push(pendingSpaceAt);
        pendingSpaceAt = -1;
      }
      out.push(mapped);
      toRaw.push(i);
    }
    i += width - 1;
  }
  return { text: out.join(''), toRaw };
}

export function normalizeText(raw: string): string {
  return normalizeWithMap(raw).text;
}

export interface TextMatch {
  /** Offsets into the ORIGINAL (un-normalised) text: [start, end). */
  start: number;
  end: number;
  /** How many times the needle occurs; >1 means the quote alone is ambiguous. */
  occurrences: number;
}

/** Find a (normalised) needle in a normalised haystack and report original-text offsets. */
export function findNormalized(haystack: NormalizedText, needle: string): TextMatch | null {
  const n = normalizeText(needle);
  if (n.length === 0) return null;
  const at = haystack.text.indexOf(n);
  if (at < 0) return null;

  let occurrences = 0;
  for (let i = at; i >= 0; i = haystack.text.indexOf(n, i + 1)) occurrences++;

  const lastRaw = haystack.toRaw[at + n.length - 1]!;
  return { start: haystack.toRaw[at]!, end: lastRaw + 1, occurrences };
}
