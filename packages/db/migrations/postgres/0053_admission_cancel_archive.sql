-- 0053_admission_cancel_archive.sql
--
-- R1 rollback compatibility for the admission queue write path (#645 review
-- round 2). The previous release (v0.0.17) joins the queue with the partial
-- unique arbiter
--
--   ON CONFLICT (organization_id, exam_id, candidate_id)
--   WHERE consumed_at IS NULL DO NOTHING
--
-- PostgreSQL only infers a partial unique index whose predicate is implied by
-- that `index_predicate`. 0052 had replaced the arbiter's predicate with
-- `consumed_at IS NULL AND canceled_at IS NULL`, which the old statement
-- cannot imply, so the old image's queue INSERT failed with SQLSTATE 42P10
-- even when no row existed (no canceled rows required).
--
-- This migration keeps both terminal families out of the live uniqueness
-- domain without changing the arbiter: a canceled membership is MOVED to
-- `exam_admission_terminations` (same id, so the revoke audit's
-- terminatedAdmissionId still resolves), the live unique index returns to the
-- v0.0.17 shape byte-for-byte, and a post-revocation re-queue still inserts a
-- fresh live membership. No admission history is lost: canceled rows are
-- copied into `exam_admission_terminations`, the durable history of terminated
-- admissions, before they leave the live table.
--
-- Idempotent only in the migration-journal sense (single application). The
-- data move runs after the table/index creation and before the old index is
-- restored; no live app writes are concurrent with a migration run.
CREATE TABLE "exam_admission_terminations" (
  "id" text PRIMARY KEY NOT NULL,
  "organization_id" text NOT NULL,
  "exam_id" text NOT NULL,
  "candidate_id" text NOT NULL,
  "joined_at" timestamp with time zone NOT NULL,
  "admitted_at" timestamp with time zone,
  "canceled_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "exam_admission_terminations_org_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id"),
  CONSTRAINT "exam_admission_terminations_exam_fk" FOREIGN KEY ("exam_id") REFERENCES "exams"("id"),
  CONSTRAINT "exam_admission_terminations_candidate_fk" FOREIGN KEY ("candidate_id") REFERENCES "candidate_profiles"("id")
);
--> statement-breakpoint
CREATE INDEX "exam_admission_terminations_org_exam_joined_idx" ON "exam_admission_terminations" USING btree ("organization_id", "exam_id", "joined_at", "id");
--> statement-breakpoint
INSERT INTO "exam_admission_terminations"
  ("id", "organization_id", "exam_id", "candidate_id", "joined_at", "admitted_at", "canceled_at")
SELECT "id", "organization_id", "exam_id", "candidate_id", "joined_at", "admitted_at", "canceled_at"
FROM "exam_admissions"
WHERE "canceled_at" IS NOT NULL;
--> statement-breakpoint
DELETE FROM "exam_admissions" WHERE "canceled_at" IS NOT NULL;
--> statement-breakpoint
-- Restore the v0.0.17 arbiter exactly: `consumed_at IS NULL` and nothing else.
DROP INDEX "exam_admissions_org_exam_candidate_active_unique";
--> statement-breakpoint
CREATE UNIQUE INDEX "exam_admissions_org_exam_candidate_active_unique" ON "exam_admissions" USING btree ("organization_id", "exam_id", "candidate_id") WHERE consumed_at IS NULL;
--> statement-breakpoint
DROP INDEX "exam_admissions_org_exam_joined_idx";
--> statement-breakpoint
CREATE INDEX "exam_admissions_org_exam_joined_idx" ON "exam_admissions" USING btree ("organization_id", "exam_id", "joined_at", "id") WHERE consumed_at IS NULL;
--> statement-breakpoint
ALTER TABLE "exam_admissions" DROP CONSTRAINT "exam_admissions_canceled_unconsumed_check";
--> statement-breakpoint
ALTER TABLE "exam_admissions" DROP COLUMN "canceled_at";
