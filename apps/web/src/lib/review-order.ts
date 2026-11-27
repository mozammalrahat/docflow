import type { ExtractedValue } from '@app/contracts';

export interface ValueGroups {
  /** Values the model found that nobody has reviewed on this version. Changed/new ones first. */
  needsReview: ExtractedValue[];
  /** Fields with no verified value, still pending: confirm the absence or fill one in. */
  gaps: ExtractedValue[];
  /** Approved, corrected or carried over. */
  done: ExtractedValue[];
}

const changeRank = (v: ExtractedValue) => (v.changeKind === 'changed' ? 0 : v.changeKind === 'added' ? 1 : 2);

/** Order the review queue so the reviewer's attention goes where it is needed. Stable within groups. */
export function groupValues(values: readonly ExtractedValue[]): ValueGroups {
  const needsReview: ExtractedValue[] = [];
  const gaps: ExtractedValue[] = [];
  const done: ExtractedValue[] = [];
  for (const v of values) {
    if (v.reviewState !== 'pending') done.push(v);
    else if (v.isGap) gaps.push(v);
    else needsReview.push(v);
  }
  needsReview.sort((a, b) => changeRank(a) - changeRank(b));
  return { needsReview, gaps, done };
}

export interface Segment {
  start: number;
  end: number;
  /** Ids of values whose evidence covers this segment. */
  valueIds: string[];
}

/**
 * Split the document text into segments at every evidence boundary, so overlapping quotes (two
 * fields citing the same line) can both be highlighted.
 */
export function evidenceSegments(textLength: number, values: readonly ExtractedValue[]): Segment[] {
  const spans = values
    .filter((v) => v.evidenceStart !== null && v.evidenceEnd !== null && v.evidenceEnd > v.evidenceStart)
    .map((v) => ({
      id: v.id,
      start: Math.max(0, v.evidenceStart!),
      end: Math.min(textLength, v.evidenceEnd!),
    }));
  const cuts = new Set([0, textLength]);
  for (const s of spans) cuts.add(s.start).add(s.end);
  const points = [...cuts].filter((p) => p >= 0 && p <= textLength).sort((a, b) => a - b);
  const segments: Segment[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const start = points[i]!;
    const end = points[i + 1]!;
    if (end <= start) continue;
    segments.push({
      start,
      end,
      valueIds: spans.filter((s) => s.start <= start && s.end >= end).map((s) => s.id),
    });
  }
  return segments;
}
