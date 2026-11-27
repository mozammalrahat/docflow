import { useEffect, useMemo, useRef } from 'react';
import type { ExtractedValue } from '@app/contracts';
import { evidenceSegments } from '../lib/review-order';

interface Props {
  text: string;
  values: ExtractedValue[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}

/** The parsed document text with every verified quote marked; the selected value's quote is emphasised. */
export function EvidencePane({ text, values, selectedId, onSelect }: Props) {
  const segments = useMemo(() => evidenceSegments(text.length, values), [text, values]);
  const container = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!selectedId) return;
    container.current
      ?.querySelector(`[data-ids~="${CSS.escape(selectedId)}"]`)
      ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [selectedId]);

  return (
    <div className="evidence-pane" ref={container}>
      <pre>
        {segments.map((s) => {
          const chunk = text.slice(s.start, s.end);
          if (s.valueIds.length === 0) return <span key={s.start}>{chunk}</span>;
          const active = selectedId !== null && s.valueIds.includes(selectedId);
          return (
            <mark
              key={s.start}
              data-ids={s.valueIds.join(' ')}
              className={active ? 'active' : undefined}
              onClick={() => onSelect(s.valueIds.find((id) => id !== selectedId) ?? s.valueIds[0]!)}
            >
              {chunk}
            </mark>
          );
        })}
      </pre>
    </div>
  );
}
