-- 0050_attempt_leases.sql
--
-- ADR-030 D8 (#645, ACCEPTED 2026-11-26) — answer leases, generation, and the
-- authorized device-takeover handoff entities. This migration ships the
-- STORAGE + the receipt-command vocabulary extension; lease issuance,
-- per-entry holder proof and the takeover command are implemented in the API
-- slices (W3-a/W3-b).
--
-- exam_attempts.lease_generation is the CURRENT generation authority. It is
-- an attempt column, not only a lease column, because the `revoke` mode
-- advances the generation WITHOUT creating a lease or handoff; the takeover
-- CAS is a single conditional UPDATE on this row. 0 = "created before the
-- lease layer" (deploy-time in-flight attempts are generation 0 by
-- construction). `attempt_leases.generation` records the generation a lease
-- row was minted at.
--
-- attempt_leases: one active lease per attempt, enforced by the partial
-- unique index (revoked_at IS NULL AND superseded_at IS NULL). token_digest
-- is the hex SHA-256 of a 256-bit one-time token; the raw token only ever
-- exists in the holder's HttpOnly + SameSite=Strict cookie (or explicit
-- kiosk header). The active lease lives with the attempt; expires_at is a
-- wide hygiene bound, never a short TTL (the short-TTL object is the
-- handoff).
--
-- attempt_lease_takeover_requests: the new device's short-lived, NON-bearer
-- request id binding (attempt, target session). It grants no permission and
-- cannot be redeemed; the operator transcribes it into the staff command.
--
-- attempt_lease_handoffs: one-time delivery record minted by the staff
-- takeover transaction (same commit as the generation advance), bound to the
-- request's target session with a short TTL. Claim CAS-consumes it once.
--
-- Additive only; no backfill (all three tables start empty; every existing
-- attempt is generation 0 by the column default).
--> statement-breakpoint

ALTER TABLE "exam_attempts" ADD COLUMN "lease_generation" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "exam_attempts" ADD CONSTRAINT "exam_attempts_lease_generation_check" CHECK ("lease_generation" >= 0);
--> statement-breakpoint

CREATE TABLE "attempt_lease_takeover_requests" (
  "id" uuid PRIMARY KEY,
  "organization_id" text NOT NULL,
  "attempt_id" text NOT NULL,
  "target_session_id" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "attempt_lease_takeover_requests" ADD CONSTRAINT "attempt_lease_takeover_requests_org_attempt_fk" FOREIGN KEY ("organization_id", "attempt_id") REFERENCES "exam_attempts"("organization_id", "id");
--> statement-breakpoint
ALTER TABLE "attempt_lease_takeover_requests" ADD CONSTRAINT "attempt_lease_takeover_requests_org_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
--> statement-breakpoint
CREATE UNIQUE INDEX "attempt_lease_takeover_requests_org_id_unique" ON "attempt_lease_takeover_requests" USING btree ("organization_id", "id");
--> statement-breakpoint
CREATE INDEX "attempt_lease_takeover_requests_org_attempt_idx" ON "attempt_lease_takeover_requests" USING btree ("organization_id", "attempt_id", "created_at", "id");
--> statement-breakpoint
ALTER TABLE "attempt_lease_takeover_requests" ADD CONSTRAINT "attempt_lease_takeover_requests_expiry_check" CHECK ("expires_at" >= "created_at");
--> statement-breakpoint

CREATE TABLE "attempt_leases" (
  "id" uuid PRIMARY KEY,
  "organization_id" text NOT NULL,
  "attempt_id" text NOT NULL,
  "generation" integer NOT NULL,
  "holder_kind" text NOT NULL,
  "holder_session_id" text NOT NULL,
  "token_digest" text NOT NULL,
  "issued_at" timestamp with time zone NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "revoked_at" timestamp with time zone,
  "superseded_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "attempt_leases" ADD CONSTRAINT "attempt_leases_org_attempt_fk" FOREIGN KEY ("organization_id", "attempt_id") REFERENCES "exam_attempts"("organization_id", "id");
--> statement-breakpoint
ALTER TABLE "attempt_leases" ADD CONSTRAINT "attempt_leases_org_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
--> statement-breakpoint
CREATE UNIQUE INDEX "attempt_leases_org_attempt_active_unique" ON "attempt_leases" USING btree ("organization_id", "attempt_id") WHERE "attempt_leases"."revoked_at" IS NULL AND "attempt_leases"."superseded_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "attempt_leases_org_attempt_generation_unique" ON "attempt_leases" USING btree ("organization_id", "attempt_id", "generation");
--> statement-breakpoint
CREATE UNIQUE INDEX "attempt_leases_org_id_unique" ON "attempt_leases" USING btree ("organization_id", "id");
--> statement-breakpoint
CREATE INDEX "attempt_leases_org_attempt_idx" ON "attempt_leases" USING btree ("organization_id", "attempt_id");
--> statement-breakpoint
ALTER TABLE "attempt_leases" ADD CONSTRAINT "attempt_leases_token_digest_check" CHECK (char_length("token_digest") = 64);
--> statement-breakpoint
ALTER TABLE "attempt_leases" ADD CONSTRAINT "attempt_leases_generation_check" CHECK ("generation" >= 0);
--> statement-breakpoint
ALTER TABLE "attempt_leases" ADD CONSTRAINT "attempt_leases_expiry_check" CHECK ("expires_at" >= "issued_at");
--> statement-breakpoint
ALTER TABLE "attempt_leases" ADD CONSTRAINT "attempt_leases_holder_kind_check" CHECK ("holder_kind" IN ('account_session', 'admission_session'));
--> statement-breakpoint
ALTER TABLE "attempt_leases" ADD CONSTRAINT "attempt_leases_terminal_pair_check" CHECK (NOT ("revoked_at" IS NOT NULL AND "superseded_at" IS NOT NULL));
--> statement-breakpoint

CREATE TABLE "attempt_lease_handoffs" (
  "id" uuid PRIMARY KEY,
  "organization_id" text NOT NULL,
  "attempt_id" text NOT NULL,
  "request_id" uuid NOT NULL,
  "generation" integer NOT NULL,
  "operation_id" uuid NOT NULL,
  "target_session_id" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "attempt_lease_handoffs" ADD CONSTRAINT "attempt_lease_handoffs_org_attempt_fk" FOREIGN KEY ("organization_id", "attempt_id") REFERENCES "exam_attempts"("organization_id", "id");
--> statement-breakpoint
ALTER TABLE "attempt_lease_handoffs" ADD CONSTRAINT "attempt_lease_handoffs_request_fk" FOREIGN KEY ("organization_id", "request_id") REFERENCES "attempt_lease_takeover_requests"("organization_id", "id");
--> statement-breakpoint
ALTER TABLE "attempt_lease_handoffs" ADD CONSTRAINT "attempt_lease_handoffs_org_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
--> statement-breakpoint
CREATE UNIQUE INDEX "attempt_lease_handoffs_org_operation_unique" ON "attempt_lease_handoffs" USING btree ("organization_id", "operation_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "attempt_lease_handoffs_org_attempt_generation_unique" ON "attempt_lease_handoffs" USING btree ("organization_id", "attempt_id", "generation");
--> statement-breakpoint
CREATE INDEX "attempt_lease_handoffs_org_attempt_request_idx" ON "attempt_lease_handoffs" USING btree ("organization_id", "attempt_id", "request_id");
--> statement-breakpoint
ALTER TABLE "attempt_lease_handoffs" ADD CONSTRAINT "attempt_lease_handoffs_generation_check" CHECK ("generation" >= 0);
--> statement-breakpoint

-- ADR-030 D8: the shared receipt arbiter gains the device-takeover command.
ALTER TABLE "attempt_command_receipts" DROP CONSTRAINT "attempt_command_receipts_command_type_check";
--> statement-breakpoint
ALTER TABLE "attempt_command_receipts" ADD CONSTRAINT "attempt_command_receipts_command_type_check" CHECK ("command_type" IN ('force_submit', 'misconduct_mark', 'lease_takeover'));
