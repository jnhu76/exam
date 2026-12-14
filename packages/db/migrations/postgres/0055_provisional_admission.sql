-- 0055_provisional_admission.sql
-- ADR-031 D1/D2.1/D2.2/D2.4/D2.7/D13-1..4 (#645): provisional admission storage.
--
-- The admission entities stay the ONE carrier for every mode. This migration
-- only relaxes the "a roster row is mandatory" shape so a provisional ticket,
-- session and recovery request are representable:
--   * candidate_profiles.source learns all four provenance values (D2.1/D13-1);
--   * admission_credentials.roster_entry_id becomes nullable (a NULL value IS
--     the provisional ticket; no discriminator column, D2.2/D13-2);
--   * admission_sessions.roster_entry_id becomes nullable (D13-3). SI1 stays
--     structurally guaranteed because admission_sessions.created_by_credential_id
--     remains NOT NULL: until launch_grants/launch_grant_id land in PR-4, the
--     credential is the one and only grant origin, so a zero-origin session is
--     impossible. The D1 three-branch origin CHECK is a null-pattern check on
--     existing columns, NOT a cross-table credential-kind check; it arrives
--     with launch_grant_id in PR-4.
--   * the three recovery locator columns become nullable with the D1
--     null-pattern CHECKs (D13-4);
--   * admission_session_recovery_requests.verification_basis is added nullable
--     (D2.7 approval evidence; existing/roster rows are not backfilled);
--   * admission_sessions_credential_issued_idx supports "the latest session
--     this credential created" (D2.7 step 1);
--   * exam_roster_entries_org_profile_idx supports the D2.5 display-identity
--     lookup by profile (the pre-0055 roster read was scoped by exam; the
--     account-less projection also resolves a profile across its exams).
--
-- Existing rows are all roster-shaped and need no data rewrite: every relaxed
-- column was NOT NULL before, and the new CHECKs are satisfied by non-null
-- locators (D1's "backfill is the default value" premise).

ALTER TABLE "candidate_profiles" DROP CONSTRAINT "candidate_profiles_source_check";
--> statement-breakpoint
ALTER TABLE "candidate_profiles" ADD CONSTRAINT "candidate_profiles_source_check" CHECK ("source" IN ('account', 'roster', 'provisional', 'federated'));
--> statement-breakpoint
ALTER TABLE "admission_credentials" ALTER COLUMN "roster_entry_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "admission_sessions" ALTER COLUMN "roster_entry_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ALTER COLUMN "roster_entry_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ALTER COLUMN "candidate_profile_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ALTER COLUMN "previous_session_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD COLUMN "verification_basis" text;
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD CONSTRAINT "admission_session_recovery_roster_locator_check" CHECK ("roster_entry_id" IS NULL OR ("candidate_profile_id" IS NOT NULL AND "previous_session_id" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD CONSTRAINT "admission_session_recovery_locator_pair_check" CHECK (("candidate_profile_id" IS NULL) = ("previous_session_id" IS NULL));
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD CONSTRAINT "admission_session_recovery_approved_locator_check" CHECK ("approved_at" IS NULL OR "previous_session_id" IS NOT NULL);
--> statement-breakpoint
CREATE INDEX "admission_sessions_credential_issued_idx" ON "admission_sessions" ("organization_id","created_by_credential_id","issued_at" DESC,"id" DESC);
--> statement-breakpoint
CREATE INDEX "exam_roster_entries_org_profile_idx" ON "exam_roster_entries" ("organization_id","candidate_profile_id");
