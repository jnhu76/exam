import type { FastifyPluginAsync } from "fastify";
import { registerCandidateAttemptRoutes } from "./attempts.candidate.js";
import { registerAdminAttemptRoutes } from "./attempts.admin.js";
import { registerGradingQueueRoutes } from "./gradingQueue.js";
import { registerAttemptLeaseRoutes } from "./attemptLease.js";

/**
 * Fastify plugin that registers every attempt route. Acts as a registration
 * hub only — candidate runtime routes live in `attempts.candidate.ts` and
 * admin attempt routes (misconduct, force-submit, time-grants) live in
 * `attempts.admin.ts`; answer-lease (device takeover/claim) routes live in
 * `attemptLease.ts`. Manual-grading queue routes live in `gradingQueue.ts`.
 * Route-layer shared helpers live in `attempts.shared.ts`.
 */
const attemptRoutes: FastifyPluginAsync = async (fastify) => {
  await registerCandidateAttemptRoutes(fastify);
  await registerAdminAttemptRoutes(fastify);
  await registerAttemptLeaseRoutes(fastify);
  await registerGradingQueueRoutes(fastify);
};

export default attemptRoutes;
