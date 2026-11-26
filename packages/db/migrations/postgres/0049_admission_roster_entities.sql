-- 0049_admission_roster_entities.sql
--
-- ADR-030 D3 / D7 step 5 (#645, ACCEPTED 2026-11-26) — roster admission
-- entities, BEFORE the candidate-facing admission flow: the staff-side
-- command layer (roster register/update/revoke, credential issue/revoke,
-- session revoke, candidate binding) is the only writer in this slice.
-- Per-exam enablement (controlFlags) and profile materialization
-- (candidate_profiles(user_id NULL, source='roster') created by the roster
-- registration transaction) are deliberately NOT part of this migration's
-- writer set — they land with the S4-c slice; until then no production code
-- path creates unbound profiles, and roster rows keep
-- candidate_profile_id NULL with status='registered'.
--
-- exam_roster_entries: one exam's roster. (organization_id, exam_id,
-- registration_key) is UNIQUE — the roster registration key is the dedup
-- authority for unbound profiles (D2: candidate_profiles_org_user_unique
-- cannot dedup (org, NULL) rows). `snapshot` is the Q10-a frozen enrollment
-- snapshot — the minimal fields explaining THIS admission, write-once at
-- registration: no later command may rewrite it (the update path corrects
-- only the registration key). status: registered → claimed (S4-c
-- materialization backfills candidate_profile_id and flips status in the
-- same transaction) → revoked (terminal); revoked pairs with revoked_at.
-- registered forbids a profile id: registering materializes in one
-- transaction, so a registered row with a profile would mean a second
-- materialization path exists.
--
-- admission_credentials: single-exam high-entropy admission proof (D3 Q2-a:
-- SHA-256 digest only, no plaintext; single-statement CAS consumption).
-- (organization_id, operation_id) UNIQUE makes issue idempotent by command
-- identity (a retried operation returns the existing credential instead of
-- minting a second token). Consumption is terminal and guarded by the CAS
-- predicate (consumed_at IS NULL AND revoked_at IS NULL); revocation blocks
-- new redemption only (C2 dichotomy — it never touches sessions/attempts).
--
-- admission_sessions: the pre-attempt authorization record created at
-- credential redemption (same transaction as CAS consumption). The session
-- token is delivered ONLY as HttpOnly + SameSite=Strict cookie — never in
-- URL/query/body (enforced by the redemption route, not by storage).
-- expires_at covers the exam window plus the late-admission buffer; natural
-- expiry only affects NEW redemption, never an already-admitted candidate
-- (D3). bound_attempt_id is backfilled atomically by attempt start.
--
-- Additive only; no backfill (all three tables start empty).
--> statement-breakpoint

CREATE TABLE "exam_roster_entries" (
  "id" text PRIMARY KEY,
  "organization_id" text NOT NULL,
  "exam_id" text NOT NULL,
  "registration_key" text NOT NULL,
  "snapshot" jsonb NOT NULL,
  "candidate_profile_id" text,
  "status" text DEFAULT 'registered' NOT NULL,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "exam_roster_entries" ADD CONSTRAINT "exam_roster_entries_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
--> statement-breakpoint
ALTER TABLE "exam_roster_entries" ADD CONSTRAINT "exam_roster_entries_exam_id_exams_id_fk" FOREIGN KEY ("exam_id") REFERENCES "exams"("id");
--> statement-breakpoint
ALTER TABLE "exam_roster_entries" ADD CONSTRAINT "exam_roster_entries_candidate_profile_id_candidate_profiles_id_fk" FOREIGN KEY ("candidate_profile_id") REFERENCES "candidate_profiles"("id");
--> statement-breakpoint
CREATE UNIQUE INDEX "exam_roster_entries_org_exam_key_unique" ON "exam_roster_entries" USING btree ("organization_id", "exam_id", "registration_key");
--> statement-breakpoint
CREATE INDEX "exam_roster_entries_org_exam_created_idx" ON "exam_roster_entries" USING btree ("organization_id", "exam_id", "created_at", "id");
--> statement-breakpoint
ALTER TABLE "exam_roster_entries" ADD CONSTRAINT "exam_roster_entries_status_check" CHECK ("status" IN ('registered', 'claimed', 'revoked'));
--> statement-breakpoint
ALTER TABLE "exam_roster_entries" ADD CONSTRAINT "exam_roster_entries_revoked_pair_check" CHECK (("status" = 'revoked') = ("revoked_at" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "exam_roster_entries" ADD CONSTRAINT "exam_roster_entries_registered_no_profile_check" CHECK ("status" <> 'registered' OR "candidate_profile_id" IS NULL);
--> statement-breakpoint
ALTER TABLE "exam_roster_entries" ADD CONSTRAINT "exam_roster_entries_claimed_profile_check" CHECK ("status" <> 'claimed' OR "candidate_profile_id" IS NOT NULL);
--> statement-breakpoint

CREATE TABLE "admission_credentials" (
  "id" text PRIMARY KEY,
  "organization_id" text NOT NULL,
  "exam_id" text NOT NULL,
  "roster_entry_id" text NOT NULL,
  "token_digest" text NOT NULL,
  "issued_at" timestamp with time zone NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "issued_by" text NOT NULL,
  "operation_id" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "admission_credentials" ADD CONSTRAINT "admission_credentials_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
--> statement-breakpoint
ALTER TABLE "admission_credentials" ADD CONSTRAINT "admission_credentials_exam_id_exams_id_fk" FOREIGN KEY ("exam_id") REFERENCES "exams"("id");
--> statement-breakpoint
ALTER TABLE "admission_credentials" ADD CONSTRAINT "admission_credentials_roster_entry_id_exam_roster_entries_id_fk" FOREIGN KEY ("roster_entry_id") REFERENCES "exam_roster_entries"("id");
--> statement-breakpoint
ALTER TABLE "admission_credentials" ADD CONSTRAINT "admission_credentials_issued_by_users_id_fk" FOREIGN KEY ("issued_by") REFERENCES "users"("id");
--> statement-breakpoint
CREATE UNIQUE INDEX "admission_credentials_org_operation_unique" ON "admission_credentials" USING btree ("organization_id", "operation_id");
--> statement-breakpoint
-- Org-anchored composite-FK target (the users/exams/exam_attempts
-- *_org_id_unique convention): admission_sessions references its issuing
-- credential through (organization_id, id) so the FK pins the org anchor.
CREATE UNIQUE INDEX "admission_credentials_org_id_unique" ON "admission_credentials" USING btree ("organization_id", "id");
--> statement-breakpoint
CREATE INDEX "admission_credentials_token_digest_idx" ON "admission_credentials" USING btree ("token_digest");
--> statement-breakpoint
CREATE INDEX "admission_credentials_org_exam_idx" ON "admission_credentials" USING btree ("organization_id", "exam_id", "roster_entry_id");
--> statement-breakpoint
ALTER TABLE "admission_credentials" ADD CONSTRAINT "admission_credentials_token_digest_check" CHECK (char_length("token_digest") = 64);
--> statement-breakpoint
ALTER TABLE "admission_credentials" ADD CONSTRAINT "admission_credentials_expiry_check" CHECK ("expires_at" >= "issued_at");
--> statement-breakpoint

CREATE TABLE "admission_sessions" (
  "id" text PRIMARY KEY,
  "organization_id" text NOT NULL,
  "exam_id" text NOT NULL,
  "roster_entry_id" text NOT NULL,
  "candidate_profile_id" text NOT NULL,
  "token_digest" text NOT NULL,
  "issued_at" timestamp with time zone NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "revoked_at" timestamp with time zone,
  "bound_attempt_id" text,
  "created_by_credential_id" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "admission_sessions" ADD CONSTRAINT "admission_sessions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
--> statement-breakpoint
ALTER TABLE "admission_sessions" ADD CONSTRAINT "admission_sessions_exam_id_exams_id_fk" FOREIGN KEY ("exam_id") REFERENCES "exams"("id");
--> statement-breakpoint
ALTER TABLE "admission_sessions" ADD CONSTRAINT "admission_sessions_roster_entry_id_exam_roster_entries_id_fk" FOREIGN KEY ("roster_entry_id") REFERENCES "exam_roster_entries"("id");
--> statement-breakpoint
ALTER TABLE "admission_sessions" ADD CONSTRAINT "admission_sessions_candidate_profile_id_candidate_profiles_id_fk" FOREIGN KEY ("candidate_profile_id") REFERENCES "candidate_profiles"("id");
--> statement-breakpoint
ALTER TABLE "admission_sessions" ADD CONSTRAINT "admission_sessions_credential_fk" FOREIGN KEY ("organization_id", "created_by_credential_id") REFERENCES "admission_credentials"("organization_id", "id");
--> statement-breakpoint
ALTER TABLE "admission_sessions" ADD CONSTRAINT "admission_sessions_org_attempt_fk" FOREIGN KEY ("organization_id", "bound_attempt_id") REFERENCES "exam_attempts"("organization_id", "id");
--> statement-breakpoint
CREATE INDEX "admission_sessions_token_digest_idx" ON "admission_sessions" USING btree ("token_digest");
--> statement-breakpoint
CREATE INDEX "admission_sessions_org_exam_idx" ON "admission_sessions" USING btree ("organization_id", "exam_id", "issued_at", "id");
--> statement-breakpoint
ALTER TABLE "admission_sessions" ADD CONSTRAINT "admission_sessions_token_digest_check" CHECK (char_length("token_digest") = 64);
--> statement-breakpoint
ALTER TABLE "admission_sessions" ADD CONSTRAINT "admission_sessions_expiry_check" CHECK ("expires_at" >= "issued_at");
