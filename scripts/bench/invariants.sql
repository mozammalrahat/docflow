-- System invariants. Every row returned is a violation: the expected output is EMPTY.
-- Run after every benchmark or fault (scripts/bench/lib.mjs → checkInvariants()).
-- Thresholds use the default timings: lease 60 s, reconcile 10 s, dispatch-after 30 s.

-- I1 one value per field per version (no duplicate extraction)
SELECT 'I1 duplicate value' AS violation, version_id::text AS subject, count(*)::text AS detail
  FROM extracted_values GROUP BY version_id, field_key HAVING count(*) > 1
UNION ALL
-- I2 at most one queued/extracting/succeeded run per version
SELECT 'I2 >1 active run', version_id::text, count(*)::text
  FROM extraction_runs WHERE status IN ('queued', 'extracting', 'succeeded')
 GROUP BY version_id HAVING count(*) > 1
UNION ALL
-- I3 nothing stuck in extracting: an expired lease must be reclaimed within a reconcile round or two
SELECT 'I3 stuck extracting', id::text, (now() - lease_expires_at)::text
  FROM extraction_runs WHERE status = 'extracting' AND lease_expires_at < now() - interval '30 seconds'
UNION ALL
-- I4 values only from a succeeded run of the same version
SELECT 'I4 value without succeeded run', ev.id::text, r.status::text
  FROM extracted_values ev JOIN extraction_runs r ON r.id = ev.run_id
 WHERE r.status <> 'succeeded' OR r.version_id <> ev.version_id
UNION ALL
-- I5 a succeeded run has exactly one value per catalogue field (5 or 6)
SELECT 'I5 incomplete commit', r.id::text, count(ev.id)::text
  FROM extraction_runs r LEFT JOIN extracted_values ev ON ev.run_id = r.id
 WHERE r.status = 'succeeded' AND r.model <> 'bench-seed'
 GROUP BY r.id HAVING count(ev.id) NOT IN (5, 6)
UNION ALL
-- I6 review_state is the projection of the latest review
SELECT 'I6 review_state drift', ev.id::text, ev.review_state::text || ' vs ' || coalesce(vr.action::text, 'none')
  FROM extracted_values ev LEFT JOIN value_reviews vr ON vr.id = ev.latest_review_id
 WHERE (ev.latest_review_id IS NULL AND ev.review_state <> 'pending' AND ev.run_id IN
          (SELECT id FROM extraction_runs WHERE model <> 'bench-seed'))
    OR (vr.action = 'approve' AND ev.review_state <> 'approved')
    OR (vr.action = 'correct' AND ev.review_state <> 'corrected')
UNION ALL
-- I7 version numbers are contiguous per document
SELECT 'I7 version gap', document_id, max(version_no)::text || ' vs ' || count(*)::text
  FROM document_versions GROUP BY document_id HAVING max(version_no) <> count(*)
UNION ALL
-- I8 every document points at its own latest version
SELECT 'I8 current not latest', d.id, v.version_no::text
  FROM documents d JOIN document_versions v ON v.id = d.current_version_id
 WHERE v.document_id <> d.id
    OR v.version_no <> (SELECT max(version_no) FROM document_versions WHERE document_id = d.id)
UNION ALL
-- I9 attempts never exceed the budget
SELECT 'I9 attempt over budget', id::text, attempt::text || '/' || max_attempts::text
  FROM extraction_runs WHERE attempt > max_attempts;
