import type { Database, TenantContext } from "@exam/db/types";
import type { RequestContext } from "@exam/domain";

/**
 * ADR-031 D2.5 clearance port for account-only route modules.
 *
 * The four-check implementation lives in `lib/admissionClearance.ts`
 * (admission-owned code). `routes/exam.ts` is account-only under R1 and must
 * not import that implementation or any admission repository; the composition
 * layer (`routes/apiSurface.ts`) decorates this port so the draft PATCH can
 * run the SAME clearance under its exam row lock.
 *
 * The augmentation is type-only: `exam.ts` calls
 * `fastify.assertProvisionalAdmissionCleared(...)` without importing this
 * file.
 */
export type ProvisionalAdmissionClearance = (
  db: Database,
  ctx: TenantContext | RequestContext,
  examId: string,
  now: Date,
) => Promise<void>;

declare module "fastify" {
  interface FastifyInstance {
    assertProvisionalAdmissionCleared: ProvisionalAdmissionClearance;
  }
}
