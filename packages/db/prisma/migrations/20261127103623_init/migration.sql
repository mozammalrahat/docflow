-- CreateEnum
CREATE TYPE "DocType" AS ENUM ('invoice', 'lease', 'market_report');

-- CreateEnum
CREATE TYPE "FieldType" AS ENUM ('string', 'date', 'money', 'number', 'percent');

-- CreateEnum
CREATE TYPE "RunStatus" AS ENUM ('queued', 'extracting', 'succeeded', 'failed', 'superseded');

-- CreateEnum
CREATE TYPE "ChangeKind" AS ENUM ('initial', 'unchanged', 'changed', 'added');

-- CreateEnum
CREATE TYPE "ReviewState" AS ENUM ('pending', 'approved', 'corrected');

-- CreateEnum
CREATE TYPE "ReviewAction" AS ENUM ('approve', 'correct');

-- CreateEnum
CREATE TYPE "ReviewSource" AS ENUM ('human', 'carry_over');

-- CreateTable
CREATE TABLE "documents" (
    "id" TEXT NOT NULL,
    "type" "DocType" NOT NULL,
    "title" TEXT NOT NULL,
    "current_version_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_versions" (
    "id" UUID NOT NULL,
    "document_id" TEXT NOT NULL,
    "version_no" INTEGER NOT NULL,
    "file_sha256" TEXT NOT NULL,
    "file_name" TEXT,
    "parsed_text" TEXT,
    "parser_version" TEXT,
    "page_count" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_files" (
    "version_id" UUID NOT NULL,
    "bytes" BYTEA NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,

    CONSTRAINT "document_files_pkey" PRIMARY KEY ("version_id")
);

-- CreateTable
CREATE TABLE "extraction_runs" (
    "id" UUID NOT NULL,
    "version_id" UUID NOT NULL,
    "status" "RunStatus" NOT NULL DEFAULT 'queued',
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 3,
    "lease_owner" TEXT,
    "lease_expires_at" TIMESTAMPTZ(3),
    "last_dispatched_at" TIMESTAMPTZ(3),
    "error_code" TEXT,
    "error_message" TEXT,
    "model" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "extraction_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "llm_calls" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "attempt" INTEGER NOT NULL,
    "model" TEXT NOT NULL,
    "request" JSONB NOT NULL,
    "response" JSONB,
    "error" TEXT,
    "input_tokens" INTEGER,
    "output_tokens" INTEGER,
    "latency_ms" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "llm_calls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "extracted_values" (
    "id" UUID NOT NULL,
    "version_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "field_key" TEXT NOT NULL,
    "field_type" "FieldType" NOT NULL,
    "position" INTEGER NOT NULL,
    "raw_value" TEXT,
    "normalized_value" TEXT,
    "evidence" TEXT,
    "evidence_start" INTEGER,
    "evidence_end" INTEGER,
    "is_gap" BOOLEAN NOT NULL,
    "gap_reason" TEXT,
    "gap_detail" TEXT,
    "consistency" TEXT,
    "change_kind" "ChangeKind" NOT NULL,
    "previous_value_id" UUID,
    "review_state" "ReviewState" NOT NULL DEFAULT 'pending',
    "review_carried" BOOLEAN NOT NULL DEFAULT false,
    "latest_review_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "extracted_values_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "value_reviews" (
    "id" UUID NOT NULL,
    "value_id" UUID NOT NULL,
    "action" "ReviewAction" NOT NULL,
    "corrected_value" TEXT,
    "note" TEXT,
    "reviewer" TEXT NOT NULL DEFAULT 'reviewer',
    "source" "ReviewSource" NOT NULL,
    "carried_from_review_id" UUID,
    "client_request_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "value_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "documents_current_version_id_key" ON "documents"("current_version_id");

-- CreateIndex
CREATE INDEX "documents_created_at_idx" ON "documents"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "document_versions_document_id_version_no_key" ON "document_versions"("document_id", "version_no");

-- CreateIndex
CREATE INDEX "extraction_runs_version_id_created_at_idx" ON "extraction_runs"("version_id", "created_at");

-- CreateIndex
CREATE INDEX "llm_calls_run_id_idx" ON "llm_calls"("run_id");

-- CreateIndex
CREATE UNIQUE INDEX "extracted_values_latest_review_id_key" ON "extracted_values"("latest_review_id");

-- CreateIndex
CREATE UNIQUE INDEX "extracted_values_version_id_field_key_key" ON "extracted_values"("version_id", "field_key");

-- CreateIndex
CREATE UNIQUE INDEX "value_reviews_client_request_id_key" ON "value_reviews"("client_request_id");

-- CreateIndex
CREATE INDEX "value_reviews_value_id_created_at_idx" ON "value_reviews"("value_id", "created_at");

-- AddForeignKey
ALTER TABLE "documents" ADD CONSTRAINT "documents_current_version_id_fkey" FOREIGN KEY ("current_version_id") REFERENCES "document_versions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_files" ADD CONSTRAINT "document_files_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "document_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extraction_runs" ADD CONSTRAINT "extraction_runs_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "document_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "llm_calls" ADD CONSTRAINT "llm_calls_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "extraction_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "document_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "extraction_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_previous_value_id_fkey" FOREIGN KEY ("previous_value_id") REFERENCES "extracted_values"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_latest_review_id_fkey" FOREIGN KEY ("latest_review_id") REFERENCES "value_reviews"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "value_reviews" ADD CONSTRAINT "value_reviews_value_id_fkey" FOREIGN KEY ("value_id") REFERENCES "extracted_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "value_reviews" ADD CONSTRAINT "value_reviews_carried_from_review_id_fkey" FOREIGN KEY ("carried_from_review_id") REFERENCES "value_reviews"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------------------------
-- Hand-written guarantees Prisma's schema language can't express.
-- ---------------------------------------------------------------------------------------------

-- At most ONE live-or-successful run per version. A retry after `failed` is allowed (failed and
-- superseded rows are excluded); a second `succeeded` run — and so a second set of values — is
-- impossible regardless of which code path tries it.
CREATE UNIQUE INDEX "extraction_runs_one_active_per_version"
  ON "extraction_runs" ("version_id")
  WHERE "status" IN ('queued', 'extracting', 'succeeded');

-- Reconciler scans touch only in-flight rows, so they stay O(active) as history grows.
CREATE INDEX "extraction_runs_queued_dispatch_idx"
  ON "extraction_runs" ("last_dispatched_at") WHERE "status" = 'queued';
CREATE INDEX "extraction_runs_lease_idx"
  ON "extraction_runs" ("lease_expires_at") WHERE "status" = 'extracting';

ALTER TABLE "extraction_runs"
  ADD CONSTRAINT "extraction_runs_attempt_range" CHECK ("attempt" >= 0 AND "max_attempts" >= 1),
  ADD CONSTRAINT "extraction_runs_lease_shape"
    CHECK (("status" = 'extracting') = ("lease_expires_at" IS NOT NULL));

ALTER TABLE "document_versions"
  ADD CONSTRAINT "document_versions_version_no_positive" CHECK ("version_no" >= 1);

-- A gap has no value but must say why; a value must carry its evidence.
ALTER TABLE "extracted_values"
  ADD CONSTRAINT "extracted_values_gap_shape" CHECK (
    ("is_gap" AND "normalized_value" IS NULL AND "evidence" IS NULL AND "gap_reason" IS NOT NULL)
    OR (NOT "is_gap" AND "normalized_value" IS NOT NULL AND "evidence" IS NOT NULL
        AND "evidence_start" IS NOT NULL AND "evidence_end" IS NOT NULL)
  );

ALTER TABLE "value_reviews"
  ADD CONSTRAINT "value_reviews_correct_needs_value"
    CHECK ("action" <> 'correct' OR "corrected_value" IS NOT NULL),
  ADD CONSTRAINT "value_reviews_carry_shape"
    CHECK (("source" = 'carry_over') = ("carried_from_review_id" IS NOT NULL));
