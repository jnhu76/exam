import type {
  APIRequestContext,
  APIResponse,
  BrowserContext,
} from "@playwright/test";

const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3000";

/** One roster entry as projected by the staff roster command. */
export interface RosterEntry {
  id: string;
  status: string;
  candidateProfileId: string | null;
}

async function assertStatus(
  response: APIResponse,
  expected: number,
  label: string,
): Promise<void> {
  if (response.status() !== expected) {
    throw new Error(
      `${label}: expected ${expected}, got ${response.status()}: ${await response.text()}`,
    );
  }
}

/**
 * Staff-side roster fixture helpers for the browser pilot specs. These wrap
 * the production admin endpoints; the browser lane seeds staff state through
 * the API so each spec stays focused on its candidate-device behavior (the
 * staff console UI has its own component coverage). They intentionally do not
 * touch the database or mint sessions outside the real redemption/recovery
 * flows.
 */
export async function registerRosterEntry(
  request: APIRequestContext,
  adminToken: string,
  examId: string,
  registrationKey: string,
  name: string,
): Promise<RosterEntry> {
  const response = await request.post(
    `${BASE_URL}/api/exams/${examId}/roster`,
    {
      data: { registrationKey, snapshot: { name } },
      headers: { Cookie: `auth-token=${adminToken}` },
    },
  );
  await assertStatus(response, 201, "roster register");
  return (await response.json()) as RosterEntry;
}

export async function issueRosterCredential(
  request: APIRequestContext,
  adminToken: string,
  examId: string,
  rosterEntryId: string,
): Promise<string> {
  const response = await request.post(
    `${BASE_URL}/api/exams/${examId}/admission-credentials`,
    {
      data: {
        rosterEntryId,
        operationId: `e2e-roster-${crypto.randomUUID()}`,
        ttlSeconds: 3600,
      },
      headers: { Cookie: `auth-token=${adminToken}` },
    },
  );
  await assertStatus(response, 201, "credential issue");
  const body = (await response.json()) as {
    token: string | null;
    newlyIssued: boolean;
  };
  if (!body.newlyIssued || typeof body.token !== "string") {
    throw new Error("credential issue did not return a freshly issued token");
  }
  return body.token;
}

/**
 * Redeems a roster credential INSIDE the browser context, so the HttpOnly
 * admission-session cookie lands in that context's cookie jar. The public
 * page journey is owned by roster-redemption.spec.ts; this helper keeps
 * API-level specs deterministic by using the context's request jar directly.
 */
export async function redeemRosterInContext(
  context: BrowserContext,
  token: string,
): Promise<void> {
  const response = await context.request.post(
    `${BASE_URL}/api/admission-sessions/redeem`,
    { data: { token } },
  );
  await assertStatus(response, 200, "roster redeem");
  const cookies = await context.cookies(BASE_URL);
  if (
    !cookies.some(
      (cookie) => cookie.name === "admission-session" && cookie.httpOnly,
    )
  ) {
    throw new Error("admission-session HttpOnly cookie missing after redeem");
  }
}

/**
 * Ends a roster candidate's session the way staff do: the candidate's
 * recovery request on the registration key, then the staff approval, which
 * revokes the previous admission session in the same transaction (ADR-030
 * D3). Besides the candidate's own logout it is the only revocation
 * trigger, so it is the realistic way to put an old device in the "session
 * ended elsewhere" state.
 */
export async function endRosterSessionViaRecovery(
  request: APIRequestContext,
  adminToken: string,
  examId: string,
  registrationKey: string,
): Promise<void> {
  // Deliberately neither authenticated nor bound to the old device's
  // context: in the real flow the NEW device raises the request; the old
  // device only observes the revocation.
  const recovery = await request.post(
    `${BASE_URL}/api/admission-sessions/recovery-request`,
    { data: { examId, registrationKey } },
  );
  await assertStatus(recovery, 200, "recovery request");
  const { requestId } = (await recovery.json()) as { requestId: string };
  const approval = await request.post(
    `${BASE_URL}/api/exams/${examId}/admission-sessions/recovery-requests/${requestId}/approve`,
    {
      headers: { Cookie: `auth-token=${adminToken}` },
      data: {
        verificationBasis: "E2E: operator verified the replacement device",
      },
    },
  );
  await assertStatus(approval, 200, "recovery approval");
}

/** Joins the durable queue over the API (pacer/anchor role). */
export async function queueRosterViaApi(
  request: APIRequestContext,
  examId: string,
  sessionCookie: string,
): Promise<void> {
  const response = await request.post(
    `${BASE_URL}/api/attempts/${examId}/queue`,
    {
      headers: { Cookie: `admission-session=${sessionCookie}` },
    },
  );
  await assertStatus(response, 200, "queue join");
  const body = (await response.json()) as { status: string };
  if (body.status !== "ready") {
    throw new Error(`queue join did not release the pacer: ${body.status}`);
  }
}

export function cookieFrom(response: APIResponse, name: string): string {
  const value = maybeCookieFrom(response, name);
  if (value === null) throw new Error(`${name} cookie missing from response`);
  return value;
}

export function maybeCookieFrom(
  response: APIResponse,
  name: string,
): string | null {
  const setCookie = response.headers()["set-cookie"] as unknown;
  const lines = Array.isArray(setCookie) ? setCookie : [setCookie];
  const line = lines.find((entry) => String(entry).startsWith(`${name}=`)) as
    | string
    | undefined;
  if (!line) return null;
  return line.split(";")[0]!.split("=").slice(1).join("=");
}
