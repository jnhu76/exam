-- 0051_admission_session_recovery.sql
--
-- ADR-030 D3 (#645, ACCEPTED 2026-11-26) — the session-reissue delivery
-- carrier. The new device creates a short-lived recovery request bound to its
-- HttpOnly `recovery-device` cookie; staff approving the request revokes the
-- previous admission session; the new device claims it and receives a NEW
-- admission session token by cookie only (never in a console response, audit
-- payload, or log).
--
-- Additive only. `admission_sessions` gains a unique (organization_id, id)
-- index as the composite-FK target so previous/new session ids stay pinned to
-- the request's organization; no existing column changes.
--> statement-breakpoint

CREATE UNIQUE INDEX "admission_sessions_org_id_unique" ON "admission_sessions" USING btree ("organization_id", "id");
--> statement-breakpoint

CREATE TABLE "admission_session_recovery_requests" (
  "id" uuid PRIMARY KEY,
  "organization_id" text NOT NULL,
  "exam_id" text NOT NULL,
  "roster_entry_id" text NOT NULL,
  "candidate_profile_id" text NOT NULL,
  "previous_session_id" text NOT NULL,
  "device_token_digest" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "approved_at" timestamp with time zone,
  "approved_by" text,
  "consumed_at" timestamp with time zone,
  "new_session_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD CONSTRAINT "admission_session_recovery_previous_session_fk" FOREIGN KEY ("organization_id", "previous_session_id") REFERENCES "admission_sessions"("organization_id", "id");
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD CONSTRAINT "admission_session_recovery_new_session_fk" FOREIGN KEY ("organization_id", "new_session_id") REFERENCES "admission_sessions"("organization_id", "id");
--> statement-breakpoint
-- Plain users(id) FK: 0028's guarded rollback must remain able to drop its
-- users_org_id_unique index; the approver's org anchor is the row's
-- organization_id plus the exam-scoped route and audit row.
ALTER TABLE "admission_session_recovery_requests" ADD CONSTRAINT "admission_session_recovery_approved_by_fk" FOREIGN KEY ("approved_by") REFERENCES "users"("id");
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD CONSTRAINT "admission_session_recovery_org_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD CONSTRAINT "admission_session_recovery_exam_fk" FOREIGN KEY ("exam_id") REFERENCES "exams"("id");
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD CONSTRAINT "admission_session_recovery_roster_fk" FOREIGN KEY ("roster_entry_id") REFERENCES "exam_roster_entries"("id");
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD CONSTRAINT "admission_session_recovery_profile_fk" FOREIGN KEY ("candidate_profile_id") REFERENCES "candidate_profiles"("id");
--> statement-breakpoint
CREATE INDEX "admission_session_recovery_org_exam_idx" ON "admission_session_recovery_requests" USING btree ("organization_id", "exam_id", "created_at", "id");
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD CONSTRAINT "admission_session_recovery_device_digest_check" CHECK (char_length("device_token_digest") = 64);
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD CONSTRAINT "admission_session_recovery_expiry_check" CHECK ("expires_at" >= "created_at");
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD CONSTRAINT "admission_session_recovery_approval_pair_check" CHECK (("approved_at" IS NULL) = ("approved_by" IS NULL));
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD CONSTRAINT "admission_session_recovery_consumed_check" CHECK ("consumed_at" IS NULL OR ("approved_at" IS NOT NULL AND "new_session_id" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD CONSTRAINT "admission_session_recovery_new_session_check" CHECK ("new_session_id" IS NULL OR "consumed_at" IS NOT NULL);
