-- 0057_external_result_outbox.sql
-- ADR-031 D8.4/D13-5/D13-7 (#645): the external-result delivery outbox.
--
-- One additive table; the delivery state machine and constraints mirror the
-- email outbox (ADR-031 D8.4: 状态机与约束同构于邮件 Outbox) with the two
-- delivery-specific extensions D8.4 freezes:
--   * the delivery identity is the six-column UNIQUE key (organization_id,
--     issuer_id, external_exam_key, external_subject, attempt_no,
--     result_version) — D8.3 rules out a separate hash/idempotency key
--     column, and the row id doubles as the deliveryId (the Webhook JWS
--     jti), so there is no attempt_id column either;
--   * status closes over the email outbox's five values plus 'cancelled',
--     which must carry a closed-set cancel_reason
--     ('exam_binding_revoked' | 'identity_binding_unbound') and never a
--     delivery lock;
--   * the worker indexes mirror the email outbox's claim/recovery shapes
--     plus a partial per-issuer in-flight count (the D8.4 claim-side
--     concurrency cap is a filtered count, not a per-issuer lock);
--   * D13-7 does not list this table as an org-composite-FK target (nothing
--     references it), so unlike the 0056 tables it carries no
--     (organization_id, id) unique index.
--
-- payload holds the canonical result projection's immutable snapshot
-- (D8.2/D8.4): the convergence scan freezes issuer/externalSubject/
-- externalExamKey plus totalScore/passed/gradedAt at enqueue time and never
-- rewrites it (retries and requeues send the same payload and deliveryId).
--
-- Additive only; no backfill. The new table starts empty, so no stored row
-- can violate the new CHECKs.
--> statement-breakpoint

CREATE TABLE "external_result_outbox" (
  "id" text PRIMARY KEY,
  "organization_id" text NOT NULL,
  "issuer_id" text NOT NULL,
  "payload" jsonb NOT NULL,
  "external_subject" text NOT NULL,
  "external_exam_key" text NOT NULL,
  "attempt_no" integer NOT NULL,
  "result_version" integer NOT NULL,
  "status" text NOT NULL,
  "attempt_count" integer NOT NULL,
  "max_attempts" integer NOT NULL,
  "locked_at" timestamp with time zone,
  "locked_by" text,
  "next_attempt_at" timestamp with time zone,
  "sent_at" timestamp with time zone,
  "last_status_code" integer,
  "last_error" text,
  "cancel_reason" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "external_result_outbox" ADD CONSTRAINT "external_result_outbox_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
--> statement-breakpoint
ALTER TABLE "external_result_outbox" ADD CONSTRAINT "external_result_outbox_issuer_id_external_issuers_id_fk" FOREIGN KEY ("issuer_id") REFERENCES "external_issuers"("id");
--> statement-breakpoint
ALTER TABLE "external_result_outbox" ADD CONSTRAINT "external_result_outbox_status_check" CHECK ("status" IN ('pending','processing','retry_wait','sent','dead','cancelled'));
--> statement-breakpoint
ALTER TABLE "external_result_outbox" ADD CONSTRAINT "external_result_outbox_attempt_count_check" CHECK ("attempt_count" >= 0);
--> statement-breakpoint
ALTER TABLE "external_result_outbox" ADD CONSTRAINT "external_result_outbox_max_attempts_check" CHECK ("max_attempts" >= 1);
--> statement-breakpoint
ALTER TABLE "external_result_outbox" ADD CONSTRAINT "external_result_outbox_processing_must_have_lock" CHECK (("status" <> 'processing') OR ("locked_at" IS NOT NULL AND "locked_by" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "external_result_outbox" ADD CONSTRAINT "external_result_outbox_retry_wait_must_have_next" CHECK (("status" <> 'retry_wait') OR ("next_attempt_at" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "external_result_outbox" ADD CONSTRAINT "external_result_outbox_sent_must_have_sent_at" CHECK (("status" <> 'sent') OR ("sent_at" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "external_result_outbox" ADD CONSTRAINT "external_result_outbox_dead_must_have_error" CHECK (("status" <> 'dead') OR ("last_error" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "external_result_outbox" ADD CONSTRAINT "external_result_outbox_non_processing_no_lock" CHECK (("status" = 'processing') OR ("locked_at" IS NULL AND "locked_by" IS NULL));
--> statement-breakpoint
ALTER TABLE "external_result_outbox" ADD CONSTRAINT "external_result_outbox_cancelled_must_have_reason" CHECK (("status" <> 'cancelled') OR ("cancel_reason" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "external_result_outbox" ADD CONSTRAINT "external_result_outbox_cancel_reason_check" CHECK ("cancel_reason" IN ('exam_binding_revoked', 'identity_binding_unbound'));
--> statement-breakpoint
CREATE INDEX "external_result_outbox_org_status_retry_idx" ON "external_result_outbox" USING btree ("organization_id", "status", "next_attempt_at");
--> statement-breakpoint
CREATE INDEX "external_result_outbox_org_status_locked_at_idx" ON "external_result_outbox" USING btree ("organization_id", "status", "locked_at");
--> statement-breakpoint
CREATE INDEX "external_result_outbox_issuer_processing_idx" ON "external_result_outbox" USING btree ("issuer_id") WHERE "status" = 'processing';
--> statement-breakpoint
CREATE UNIQUE INDEX "external_result_outbox_delivery_identity_unique" ON "external_result_outbox" USING btree ("organization_id", "issuer_id", "external_exam_key", "external_subject", "attempt_no", "result_version");
