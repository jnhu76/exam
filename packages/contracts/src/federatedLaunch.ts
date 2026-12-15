import { z } from "zod";

/**
 * Federated launch wire contract (ADR-031 D4.1 :1002 / D7 :1247-1248,
 * #645). The endpoint is POST /federation/launch: the one-time LaunchGrant
 * travels in the JSON body only (never query string, never URL), the
 * session token is delivered ONLY by the HttpOnly admission-session cookie,
 * so the success body carries the examId as the sole navigation anchor.
 */

/** The LaunchGrant's verification input bound (D4.1 :1002): 8192 chars. */
export const LAUNCH_GRANT_MAX_LENGTH = 8192;

export const FederatedLaunchRequestSchema = z
  .object({
    grant: z.string().min(1).max(LAUNCH_GRANT_MAX_LENGTH),
  })
  .strict();

export const FederatedLaunchResponseSchema = z
  .object({
    launched: z.literal(true),
    examId: z.string().uuid(),
  })
  .strict();

export type FederatedLaunchRequest = z.infer<
  typeof FederatedLaunchRequestSchema
>;
export type FederatedLaunchResponse = z.infer<
  typeof FederatedLaunchResponseSchema
>;
