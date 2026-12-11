-- 0054_candidate_profile_org_user_fk.sql
--
-- ADR-030 D2 (#645): a bound candidate profile may only point at an account
-- in the SAME organization. The application commands already resolve the
-- target through the org-scoped user repository before writing; this
-- composite foreign key is the DB-level backstop. PostgreSQL MATCH SIMPLE
-- semantics leave unbound profiles (user_id NULL) unconstrained, so the
-- roster/no-account path is untouched.
--
-- The referenced (organization_id, id) pair is already unique through
-- users_org_id_unique, so no additional index is required. Valid same-org
-- writes and all reads are unaffected; a cross-org binding that the previous
-- application layer allowed now fails at the database (the intended
-- hardening). Because the FK depends on users_org_id_unique (created by
-- 0028), the guarded 0028 rollback correctly refuses to drop that index on a
-- schema where 0054 is applied.

ALTER TABLE "candidate_profiles" ADD CONSTRAINT "candidate_profiles_org_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "users"("organization_id","id");
