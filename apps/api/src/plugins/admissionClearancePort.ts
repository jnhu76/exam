import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import { assertProvisionalAdmissionCleared } from "../lib/admissionClearance.js";

/**
 * Composition-layer wiring for the ADR-031 D2.5 clearance port.
 *
 * Registered by `apiSurface` before any route module. `fp` breaks
 * encapsulation so the decoration is visible to the route plugins registered
 * in the same /api scope; `exam.ts` only sees the type augmentation from
 * `types/fastify-admission-clearance.d.ts` and never imports the admission
 * implementation.
 */
const admissionClearancePortPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.decorate(
    "assertProvisionalAdmissionCleared",
    assertProvisionalAdmissionCleared,
  );
};

export default fp(admissionClearancePortPlugin);
