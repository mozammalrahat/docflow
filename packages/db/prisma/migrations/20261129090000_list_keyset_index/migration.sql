-- Keyset pagination for the review list: newest first, ties broken by id.
-- Replaces the single-column index; every list page is an index range scan of `limit + 1` rows.
DROP INDEX "documents_created_at_idx";

CREATE INDEX "documents_created_at_id_idx" ON "documents"("created_at" DESC, "id" DESC);
