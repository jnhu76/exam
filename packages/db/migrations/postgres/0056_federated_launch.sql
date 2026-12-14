-- 0056_federated_launch.sql
-- ADR-031 D1/D3.1/D5.1/D5.2/D7/D7.1/D13-3..5/D13-7 (#645): federated-launch
-- storage — the Mode D half of the admission entities.
--
-- Five new tables, each with its (organization_id, id) composite-FK target
-- (D13-7, <table>_org_id_unique):
--   * external_issuers (D3.1): one issuer per row. issuer_key is UNIQUE across
--     the deployment and deliberately NOT composite with organization_id —
--     the public launch endpoint resolves the issuer from `iss` before any
--     organization anchor exists, so one iss must not have two readings.
--     algorithm is the server-side closed set ('RS256'/'ES256'), never
--     token-selected. result_api_key_digest (partial UNIQUE WHERE NOT NULL)
--     and webhook_endpoint_url are created now but stay unconsumed until the
--     external-result slice lands.
--   * external_identity_bindings (D5.1): issuer + external_subject →
--     candidate. The two partial UNIQUE indexes enforce "one external
--     identity maps to at most one candidate" and "one candidate holds at
--     most one external identity per issuer" while active; both references
--     are org-composite FKs.
--   * external_identity_rebind_requests (D5.1): two-step privileged
--     rebinding. All three references are org-composite FKs, from <> to, at
--     most one pending request per binding, expires_at defaults to 15 minutes.
--   * external_exam_bindings (D5.2): issuer + external_exam_key → exam.
--     allow_jit_enrollment defaults to false (E1's second authorization
--     gate). The org-composite exam FK is the database premise of the D5.2
--     draft-delete protection (deletion fails with a mapped FK error while an
--     exam is still referenced).
--   * launch_grants (D7): the replay-control authority. UNIQUE (issuer_id,
--     jti) arbitrates replay at the database; rows are insert-only evidence
--     (never updated, never deleted). There is NO session_id column — the
--     session row points back at the grant. P5 ruling on the three time
--     columns: iat and expires_at record the LaunchGrant's own iat/exp
--     claims verbatim; consumed_at is the server receive time of the launch
--     request. Expiry and freshness are judged at verification time (D4.1),
--     never from derived values stored on the row; pinning the write-path
--     column values belongs to the launchGrantRepo tests.
--
-- admission_sessions (D1/D13-3) grows the third grant origin:
--   * created_by_credential_id relaxes to nullable and launch_grant_id is
--     added (nullable, org-composite FK → launch_grants);
--   * admission_sessions_grant_origin requires exactly one of the three
--     branches: roster (roster + credential), provisional (credential only),
--     or federated (grant only);
--   * the federated single-active-session partial UNIQUE index on
--     (organization_id, exam_id, candidate_profile_id) WHERE launch_grant_id
--     IS NOT NULL AND revoked_at IS NULL (D7).
--
-- admission_session_recovery_requests (D7.1/D13-4) grows the handoff
-- channel: requested_by (nullable; the staff proposer) and handoff_code_digest
-- (SHA-256 hex digest only, UNIQUE — the raw code never persists) are added,
-- and device_token_digest relaxes to nullable (empty at proposal time, written
-- back at device initiation; the existing 64-char CHECK passes NULL through).
--
-- candidate_profiles gains its (organization_id, id) composite-FK target
-- (D13-7); it previously only had (organization_id, user_id).
--
-- Additive only; no backfill. Existing rows need no rewrite:
-- created_by_credential_id is NOT NULL today, so every existing session
-- passes the roster or provisional branch of the new CHECK, the new
-- launch_grant_id / requested_by / handoff_code_digest columns start
-- all-NULL, and the federated partial unique index starts empty (no stored
-- row can match its predicate).
--> statement-breakpoint

CREATE UNIQUE INDEX "candidate_profiles_org_id_unique" ON "candidate_profiles" USING btree ("organization_id", "id");
--> statement-breakpoint

CREATE TABLE "external_issuers" (
  "id" text PRIMARY KEY,
  "organization_id" text NOT NULL,
  "issuer_key" text NOT NULL,
  "display_name" text NOT NULL,
  "algorithm" text NOT NULL,
  "public_key" text NOT NULL,
  "key_fingerprint" text NOT NULL,
  "previous_public_key" text,
  "previous_key_expires_at" timestamp with time zone,
  "status" text NOT NULL,
  "disabled_at" timestamp with time zone,
  "disabled_by" text,
  "disabled_key_fingerprint" text,
  "allow_jit" boolean DEFAULT false NOT NULL,
  "result_api_key_digest" text,
  "webhook_endpoint_url" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "external_issuers" ADD CONSTRAINT "external_issuers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
--> statement-breakpoint
ALTER TABLE "external_issuers" ADD CONSTRAINT "external_issuers_algorithm_check" CHECK ("algorithm" IN ('RS256', 'ES256'));
--> statement-breakpoint
ALTER TABLE "external_issuers" ADD CONSTRAINT "external_issuers_status_check" CHECK ("status" IN ('enabled', 'disabled'));
--> statement-breakpoint
ALTER TABLE "external_issuers" ADD CONSTRAINT "external_issuers_issuer_key_unique" UNIQUE ("issuer_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "external_issuers_org_id_unique" ON "external_issuers" USING btree ("organization_id", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX "external_issuers_result_api_key_digest_unique" ON "external_issuers" USING btree ("result_api_key_digest") WHERE "external_issuers"."result_api_key_digest" IS NOT NULL;
--> statement-breakpoint

CREATE TABLE "external_identity_bindings" (
  "id" text PRIMARY KEY,
  "organization_id" text NOT NULL,
  "issuer_id" text NOT NULL,
  "external_subject" text NOT NULL,
  "candidate_profile_id" text NOT NULL,
  "status" text NOT NULL,
  "revoked_at" timestamp with time zone,
  "revoked_by" text,
  "origin" text NOT NULL,
  "created_by" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "external_identity_bindings" ADD CONSTRAINT "external_identity_bindings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
--> statement-breakpoint
ALTER TABLE "external_identity_bindings" ADD CONSTRAINT "external_identity_bindings_issuer_fk" FOREIGN KEY ("organization_id", "issuer_id") REFERENCES "external_issuers"("organization_id", "id");
--> statement-breakpoint
ALTER TABLE "external_identity_bindings" ADD CONSTRAINT "external_identity_bindings_candidate_profile_fk" FOREIGN KEY ("organization_id", "candidate_profile_id") REFERENCES "candidate_profiles"("organization_id", "id");
--> statement-breakpoint
ALTER TABLE "external_identity_bindings" ADD CONSTRAINT "external_identity_bindings_origin_check" CHECK ("origin" IN ('staff', 'jit'));
--> statement-breakpoint
ALTER TABLE "external_identity_bindings" ADD CONSTRAINT "external_identity_bindings_status_check" CHECK ("status" IN ('active', 'revoked'));
--> statement-breakpoint
ALTER TABLE "external_identity_bindings" ADD CONSTRAINT "external_identity_bindings_subject_length_check" CHECK (char_length("external_subject") BETWEEN 1 AND 255);
--> statement-breakpoint
CREATE UNIQUE INDEX "external_identity_bindings_org_id_unique" ON "external_identity_bindings" USING btree ("organization_id", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX "external_identity_bindings_org_issuer_subject_active_unique" ON "external_identity_bindings" USING btree ("organization_id", "issuer_id", "external_subject") WHERE "external_identity_bindings"."status" = 'active';
--> statement-breakpoint
CREATE UNIQUE INDEX "external_identity_bindings_org_issuer_profile_active_unique" ON "external_identity_bindings" USING btree ("organization_id", "issuer_id", "candidate_profile_id") WHERE "external_identity_bindings"."status" = 'active';
--> statement-breakpoint

CREATE TABLE "external_identity_rebind_requests" (
  "id" text PRIMARY KEY,
  "organization_id" text NOT NULL,
  "identity_binding_id" text NOT NULL,
  "from_candidate_profile_id" text NOT NULL,
  "to_candidate_profile_id" text NOT NULL,
  "requested_by" text NOT NULL,
  "requested_at" timestamp with time zone NOT NULL,
  "status" text NOT NULL,
  "approved_by" text,
  "approved_at" timestamp with time zone,
  "expires_at" timestamp with time zone DEFAULT (now() + interval '15 minutes') NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "external_identity_rebind_requests" ADD CONSTRAINT "external_identity_rebind_requests_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
--> statement-breakpoint
ALTER TABLE "external_identity_rebind_requests" ADD CONSTRAINT "external_identity_rebind_requests_binding_fk" FOREIGN KEY ("organization_id", "identity_binding_id") REFERENCES "external_identity_bindings"("organization_id", "id");
--> statement-breakpoint
ALTER TABLE "external_identity_rebind_requests" ADD CONSTRAINT "external_identity_rebind_requests_from_candidate_fk" FOREIGN KEY ("organization_id", "from_candidate_profile_id") REFERENCES "candidate_profiles"("organization_id", "id");
--> statement-breakpoint
ALTER TABLE "external_identity_rebind_requests" ADD CONSTRAINT "external_identity_rebind_requests_to_candidate_fk" FOREIGN KEY ("organization_id", "to_candidate_profile_id") REFERENCES "candidate_profiles"("organization_id", "id");
--> statement-breakpoint
ALTER TABLE "external_identity_rebind_requests" ADD CONSTRAINT "external_identity_rebind_requests_status_check" CHECK ("status" IN ('pending', 'approved', 'cancelled', 'expired'));
--> statement-breakpoint
ALTER TABLE "external_identity_rebind_requests" ADD CONSTRAINT "external_identity_rebind_requests_from_to_check" CHECK ("from_candidate_profile_id" <> "to_candidate_profile_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "external_identity_rebind_requests_org_id_unique" ON "external_identity_rebind_requests" USING btree ("organization_id", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX "external_identity_rebind_requests_org_binding_pending_unique" ON "external_identity_rebind_requests" USING btree ("organization_id", "identity_binding_id") WHERE "external_identity_rebind_requests"."status" = 'pending';
--> statement-breakpoint

CREATE TABLE "external_exam_bindings" (
  "id" text PRIMARY KEY,
  "organization_id" text NOT NULL,
  "issuer_id" text NOT NULL,
  "external_exam_key" text NOT NULL,
  "exam_id" text NOT NULL,
  "allow_jit_enrollment" boolean DEFAULT false NOT NULL,
  "status" text NOT NULL,
  "created_by" text,
  "revoked_at" timestamp with time zone,
  "revoked_by" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "external_exam_bindings" ADD CONSTRAINT "external_exam_bindings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
--> statement-breakpoint
ALTER TABLE "external_exam_bindings" ADD CONSTRAINT "external_exam_bindings_issuer_fk" FOREIGN KEY ("organization_id", "issuer_id") REFERENCES "external_issuers"("organization_id", "id");
--> statement-breakpoint
ALTER TABLE "external_exam_bindings" ADD CONSTRAINT "external_exam_bindings_exam_fk" FOREIGN KEY ("organization_id", "exam_id") REFERENCES "exams"("organization_id", "id");
--> statement-breakpoint
ALTER TABLE "external_exam_bindings" ADD CONSTRAINT "external_exam_bindings_status_check" CHECK ("status" IN ('active', 'revoked'));
--> statement-breakpoint
ALTER TABLE "external_exam_bindings" ADD CONSTRAINT "external_exam_bindings_key_length_check" CHECK (char_length("external_exam_key") BETWEEN 1 AND 200);
--> statement-breakpoint
CREATE UNIQUE INDEX "external_exam_bindings_org_id_unique" ON "external_exam_bindings" USING btree ("organization_id", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX "external_exam_bindings_org_issuer_key_active_unique" ON "external_exam_bindings" USING btree ("organization_id", "issuer_id", "external_exam_key") WHERE "external_exam_bindings"."status" = 'active';
--> statement-breakpoint
CREATE UNIQUE INDEX "external_exam_bindings_org_issuer_exam_active_unique" ON "external_exam_bindings" USING btree ("organization_id", "issuer_id", "exam_id") WHERE "external_exam_bindings"."status" = 'active';
--> statement-breakpoint

CREATE TABLE "launch_grants" (
  "id" text PRIMARY KEY,
  "organization_id" text NOT NULL,
  "issuer_id" text NOT NULL,
  "jti" text NOT NULL,
  "external_subject" text NOT NULL,
  "external_exam_key" text NOT NULL,
  "exam_id" text NOT NULL,
  "candidate_profile_id" text,
  "iat" timestamp with time zone NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "launch_grants" ADD CONSTRAINT "launch_grants_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
--> statement-breakpoint
ALTER TABLE "launch_grants" ADD CONSTRAINT "launch_grants_exam_fk" FOREIGN KEY ("organization_id", "exam_id") REFERENCES "exams"("organization_id", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX "launch_grants_org_id_unique" ON "launch_grants" USING btree ("organization_id", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX "launch_grants_issuer_jti_unique" ON "launch_grants" USING btree ("issuer_id", "jti");
--> statement-breakpoint

ALTER TABLE "admission_sessions" ALTER COLUMN "created_by_credential_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "admission_sessions" ADD COLUMN "launch_grant_id" text;
--> statement-breakpoint
ALTER TABLE "admission_sessions" ADD CONSTRAINT "admission_sessions_launch_grant_fk" FOREIGN KEY ("organization_id", "launch_grant_id") REFERENCES "launch_grants"("organization_id", "id");
--> statement-breakpoint
ALTER TABLE "admission_sessions" ADD CONSTRAINT "admission_sessions_grant_origin" CHECK (("roster_entry_id" IS NOT NULL AND "created_by_credential_id" IS NOT NULL AND "launch_grant_id" IS NULL) OR ("roster_entry_id" IS NULL AND "created_by_credential_id" IS NOT NULL AND "launch_grant_id" IS NULL) OR ("roster_entry_id" IS NULL AND "created_by_credential_id" IS NULL AND "launch_grant_id" IS NOT NULL));
--> statement-breakpoint
CREATE UNIQUE INDEX "admission_sessions_org_exam_profile_grant_active_unique" ON "admission_sessions" USING btree ("organization_id", "exam_id", "candidate_profile_id") WHERE "admission_sessions"."launch_grant_id" IS NOT NULL AND "admission_sessions"."revoked_at" IS NULL;
--> statement-breakpoint

ALTER TABLE "admission_session_recovery_requests" ADD COLUMN "requested_by" text;
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ADD COLUMN "handoff_code_digest" text;
--> statement-breakpoint
ALTER TABLE "admission_session_recovery_requests" ALTER COLUMN "device_token_digest" DROP NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "admission_session_recovery_requests_handoff_code_digest_unique" ON "admission_session_recovery_requests" USING btree ("handoff_code_digest");
