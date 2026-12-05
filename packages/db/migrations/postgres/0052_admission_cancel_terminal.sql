-- 0052_admission_cancel_terminal.sql
--
-- ADR-030 D3 "主动撤销" S2 (#645 W6-b): an explicit admission-session
-- revocation must put the candidate's unconsumed queue membership into a
-- cancel/terminate path. `exam_admissions` gains the write-once terminal
-- fact `canceled_at` (CAS from the session.revoke transaction).
--
-- A canceled row is retained as history: it is never admitted afterwards,
-- never consumed, and never blocks a later re-join (retake or post-revocation
-- re-queue). The partial unique ACTIVE index and the active ordering index
-- now exclude canceled rows alongside consumed rows; a new CHECK pins the
-- canceled/consumed mutual exclusion at the DB (cancel applies only to
-- unconsumed rows — S3 memberships are already consumed and unaffected).
--
-- Additive plus index predicate replacement; no data backfill (every
-- existing row has canceled_at NULL, i.e. pre-0052 semantics preserved).
ALTER TABLE "exam_admissions" ADD COLUMN "canceled_at" timestamp with time zone;
--> statement-breakpoint
DROP INDEX "exam_admissions_org_exam_candidate_active_unique";
--> statement-breakpoint
CREATE UNIQUE INDEX "exam_admissions_org_exam_candidate_active_unique" ON "exam_admissions" USING btree ("organization_id", "exam_id", "candidate_id") WHERE consumed_at IS NULL AND canceled_at IS NULL;
--> statement-breakpoint
DROP INDEX "exam_admissions_org_exam_joined_idx";
--> statement-breakpoint
CREATE INDEX "exam_admissions_org_exam_joined_idx" ON "exam_admissions" USING btree ("organization_id", "exam_id", "joined_at", "id") WHERE consumed_at IS NULL AND canceled_at IS NULL;
--> statement-breakpoint
ALTER TABLE "exam_admissions" ADD CONSTRAINT "exam_admissions_canceled_unconsumed_check" CHECK ("canceled_at" IS NULL OR ("consumed_at" IS NULL AND "consumed_attempt_id" IS NULL));
