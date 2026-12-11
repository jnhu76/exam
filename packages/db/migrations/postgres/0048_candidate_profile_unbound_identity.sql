-- 0048_candidate_profile_unbound_identity.sql
--
-- ADR-030 D2 / D7 step 2 (Q5-a / Q5.2, 2026-11-26) — optional account binding.
--
-- candidate_profiles.user_id becomes nullable so an account-less candidate
-- (roster admission, later slice) can be a first-class profile row with a
-- stable (organization_id, candidateId) attempt ownership. The users FK and
-- the candidate_profiles_org_user_unique index on (organization_id, user_id)
-- are KEPT: Q5-a requires the one-to-one bound-account constraint. PostgreSQL
-- unique indexes treat NULLs as distinct, so (org, NULL) rows do not collide;
-- unbound de-duplication is owned by the roster registration key in the
-- roster slice (exam_roster_entries (organization_id, exam_id,
-- registration_key)), not by this index.
--
-- source records the profile provenance required by D1. The only profile
-- writers today are the two account creation entry points (POST /candidates
-- and /candidates/import), both of which create the users row in the same
-- transaction BEFORE the profile; demo seed and test fixtures do the same.
-- Therefore ADD COLUMN ... DEFAULT 'account' is a provable backfill of every
-- existing row (Q5.2: keep existing bindings, never fabricate NULLs). The
-- default stays in place on purpose: existing account writers are unchanged,
-- and the single future roster materialization path passes source='roster'
-- explicitly (compile-time/DB CHECK enforced). If a second non-account
-- provenance ever appears, drop the default so every writer must be explicit.
--
-- Deployment / rollback: additive only. Old application code never writes a
-- NULL user_id and ignores the source column, so R1 (pre-first-unbound-row)
-- can redeploy the previous application without reverting this migration.
-- Restoring NOT NULL is possible only after deleting or rebinding NULL rows
-- (no such rows exist in R1).

ALTER TABLE "candidate_profiles" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "candidate_profiles" ADD COLUMN "source" text NOT NULL DEFAULT 'account';--> statement-breakpoint
ALTER TABLE "candidate_profiles" ADD CONSTRAINT "candidate_profiles_source_check" CHECK ("source" IN ('account', 'roster'));
