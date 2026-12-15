import type { APIRequestContext, APIResponse, Page } from "@playwright/test";
import type { SeededCandidate } from "./seed";
import { loginViaUi } from "./login";

const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3000";

export async function loginAsCandidate(
  page: Page,
  candidate: SeededCandidate,
): Promise<void> {
  await loginViaUi(page, candidate.username, candidate.password);
}

export const candidateLogin = loginAsCandidate;

export async function clickExamPrimaryAction(
  page: Page,
  examId: string,
  expectedAction: string,
): Promise<void> {
  const card = page.getByTestId(`exam-card-${examId}`);
  await card.waitFor({ state: "visible" });
  const action = card.getByTestId("exam-primary-action");
  await action.waitFor({ state: "visible" });
  await action.evaluate((el, expected) => {
    if (el.getAttribute("data-action") !== expected) {
      throw new Error(
        `Expected primary action ${expected}, got ${el.getAttribute(
          "data-action",
        )}`,
      );
    }
  }, expectedAction);
  await action.click();
}

export async function startExamFromList(
  page: Page,
  examId: string,
): Promise<void> {
  await clickExamPrimaryAction(page, examId, "start");
  await page.waitForURL((url) => /\/exam\/[^/]+\/start$/.test(url.pathname), {
    timeout: 15_000,
  });
  await page.getByTestId("exam-start-btn").click();
  await page.waitForURL((url) => /\/exam\/[^/]+\/take$/.test(url.pathname), {
    timeout: 15_000,
  });
  await page.getByTestId("take-question-section").waitFor({ state: "visible" });
}

export async function answerTrueFalse(
  page: Page,
  value: boolean,
): Promise<void> {
  await page.getByTestId(`true-false-${value}`).check();
}

export async function waitForSaveSaved(page: Page): Promise<void> {
  await page.getByText("已保存").waitFor({ state: "visible", timeout: 10_000 });
}

export async function submitExam(page: Page): Promise<void> {
  await page.getByTestId("take-submit-btn").click();
  await page.getByRole("dialog").waitFor({ state: "visible" });
  await page.getByTestId("confirm-submit-btn").click();
  await page.waitForURL("**/result", { timeout: 30_000 });
}

// --- API-level helpers (for E2E specs that assert on response status/body) ---

const MAX_LOGIN_RETRIES = 5;

async function apiLogin(
  request: APIRequestContext,
  username: string,
  password: string,
  label: string,
): Promise<string> {
  for (let attempt = 1; attempt <= MAX_LOGIN_RETRIES; attempt++) {
    const res = await request.post(`${BASE_URL}/api/auth/login`, {
      data: { username, password },
    });
    if (res.status() === 429) {
      if (attempt === MAX_LOGIN_RETRIES) {
        throw new Error(
          `${label} login rate-limited after ${MAX_LOGIN_RETRIES} attempts`,
        );
      }
      await new Promise((r) => setTimeout(r, 1000 * attempt));
      continue;
    }
    if (!res.ok()) {
      throw new Error(
        `${label} API login failed: ${res.status()} ${await res.text()}`,
      );
    }
    const token = res.headers()["set-cookie"]?.match(/auth-token=([^;]+)/)?.[1];
    if (!token) throw new Error(`${label} API login returned no auth-token`);
    return token;
  }
  throw new Error(`${label} login exhausted retries`);
}

/**
 * Log in as admin over the API and return the auth-token cookie value.
 * Retries on 429 (rate-limit) to tolerate rapid sequential E2E seeds.
 */
export async function adminApiToken(
  request: APIRequestContext,
): Promise<string> {
  return apiLogin(
    request,
    process.env.E2E_ADMIN_USERNAME ?? "admin",
    process.env.E2E_ADMIN_PASSWORD ?? "admin123",
    "admin",
  );
}

/**
 * Log in as `candidate` over the API and return the auth-token cookie value.
 * Lighter than the UI login for tests that only need to drive the candidate
 * API (e.g. start + submit an attempt) before asserting on an admin response.
 */
export async function candidateApiToken(
  request: APIRequestContext,
  candidate: SeededCandidate,
): Promise<string> {
  return apiLogin(request, candidate.username, candidate.password, "candidate");
}

/**
 * Log in as a candidate by username/password over the API. Unlike
 * `candidateApiToken` (which takes a SeededCandidate), this accepts raw
 * credentials — useful when the caller creates candidates outside seedExam().
 */
export async function candidateLoginApi(
  request: APIRequestContext,
  username: string,
  password: string,
): Promise<string> {
  return apiLogin(request, username, password, "candidate");
}

/**
 * Start a new attempt for `examId` and immediately submit it (no answers) over
 * the candidate API — reconciles a seeded exam to `open` with zero unresolved
 * attempts. Returns the attempt id.
 */
export async function startAndSubmitAttempt(
  request: APIRequestContext,
  token: string,
  examId: string,
): Promise<string> {
  const auth = { Cookie: `auth-token=${token}` };
  const start = await request.post(`${BASE_URL}/api/attempts/${examId}/start`, {
    headers: auth,
  });
  if (!start.ok()) {
    throw new Error(
      `start attempt failed: ${start.status()} ${await start.text()}`,
    );
  }
  const attemptId = ((await start.json()) as { id: string }).id;
  const submit = await request.post(
    `${BASE_URL}/api/attempts/${attemptId}/submit`,
    { headers: auth },
  );
  if (!submit.ok()) {
    throw new Error(
      `submit attempt failed: ${submit.status()} ${await submit.text()}`,
    );
  }
  return attemptId;
}

/**
 * POST as admin. Returns the raw response — caller asserts status.
 */
export async function adminPost(
  request: APIRequestContext,
  token: string,
  path: string,
  data?: unknown,
): Promise<APIResponse> {
  return request.post(`${BASE_URL}${path}`, {
    headers: { Cookie: `auth-token=${token}` },
    data: data ?? {},
  });
}

/** The first-round pilot pair; the resolver admits them only together. */
const ROSTER_PILOT_CAPABILITIES = [
  "admission.roster",
  "attempt.single_device",
] as const;

/** Provisional admission is INDEPENDENTLY appendable (ADR-031 D11.1). */
const PROVISIONAL_PILOT_CAPABILITY = "admission.provisional";

export type RosterPilotDeploymentState = "enabled" | "disabled";
export type ProvisionalPilotDeploymentState = "enabled" | "disabled";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Contract-validates the deployed `/system/public-config` projection and
 * returns its enabled capability list. A response outside the public-config
 * contract throws (missing/invalid `product`, revision != 1, unknown
 * presentation, non-string `enabled`).
 */
function parsePublicConfigProjection(body: unknown): string[] {
  if (!isRecord(body) || !isRecord(body.product)) {
    throw new Error(
      "public-config response is not the contract shape: missing `product` object",
    );
  }
  const product = body.product;
  if (product.revision !== 1) {
    throw new Error(
      `public-config contract violation: product.revision must be 1 (got ${JSON.stringify(product.revision)})`,
    );
  }
  if (
    product.presentation !== "standard" &&
    product.presentation !== "minimal"
  ) {
    throw new Error(
      `public-config contract violation: unexpected product.presentation ${JSON.stringify(product.presentation)}`,
    );
  }
  if (
    !Array.isArray(product.enabled) ||
    !product.enabled.every((entry) => typeof entry === "string")
  ) {
    throw new Error(
      "public-config contract violation: product.enabled must be a string array",
    );
  }
  return product.enabled as string[];
}

/**
 * Classifies the deployed projection for the roster pilot pair. FAIL-CLOSED:
 *   - an out-of-contract response throws (see
 *     {@link parsePublicConfigProjection});
 *   - exactly ONE pilot capability enabled throws (the resolver admits the
 *     pair only together, so a half-pair projection is a corrupted
 *     deployment, not a reason to skip);
 *   - both enabled → "enabled"; both disabled → "disabled" (the ONLY state
 *     that authorizes a skip in the default lane).
 */
export function classifyRosterPilotDeployment(
  body: unknown,
): RosterPilotDeploymentState {
  const enabled = parsePublicConfigProjection(body);
  const hasRoster = enabled.includes(ROSTER_PILOT_CAPABILITIES[0]);
  const hasSingleDevice = enabled.includes(ROSTER_PILOT_CAPABILITIES[1]);
  if (hasRoster !== hasSingleDevice) {
    throw new Error(
      "public-config contract violation: the roster pilot pair must be enabled together " +
        `(admission.roster=${hasRoster}, attempt.single_device=${hasSingleDevice})`,
    );
  }
  return hasRoster ? "enabled" : "disabled";
}

/**
 * Classifies the deployed projection for provisional admission. The
 * capability is a single-member append group, so it is judged on its own:
 * a valid projection with the roster pair but WITHOUT `admission.provisional`
 * is a real disabled deployment (the default Standard lane), not a
 * corrupted one. Out-of-contract responses still throw.
 */
export function classifyProvisionalDeployment(
  body: unknown,
): ProvisionalPilotDeploymentState {
  const enabled = parsePublicConfigProjection(body);
  return enabled.includes(PROVISIONAL_PILOT_CAPABILITY)
    ? "enabled"
    : "disabled";
}

/**
 * Fetches and parses `/system/public-config`. FAIL-CLOSED: a failed request,
 * non-2xx response or invalid JSON THROWS with the probe label in the
 * message; it never degrades to a guessed projection.
 */
async function probePublicConfig(
  request: APIRequestContext,
  baseUrl: string,
  label: string,
): Promise<unknown> {
  let response: APIResponse;
  try {
    response = await request.get(`${baseUrl}/api/system/public-config`);
  } catch (error) {
    throw new Error(
      `${label} config probe failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!response.ok()) {
    throw new Error(
      `${label} config probe expected 200, got ${response.status()}: ${await response.text()}`,
    );
  }
  try {
    return await response.json();
  } catch (error) {
    throw new Error(
      `${label} config probe returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Whether the E2E deployment appended the roster pilot pair
 * (`PRODUCT_CAPABILITIES_APPEND=admission.roster,attempt.single_device`), as
 * projected by the server's ONE resolved product configuration.
 *
 * FAIL-CLOSED (F1): a failed probe, a non-2xx response, invalid JSON or an
 * out-of-contract projection THROWS — it never degrades to `false` (the old
 * fail-open behavior skipped the pilot specs when the config request was
 * broken). `false` is returned ONLY when a valid 200 projection explicitly
 * shows both pilot capabilities disabled, which is the only state the default
 * Standard lane may skip on. The pilot lane runs with the append env, so the
 * same call returns `true` there.
 */
export async function rosterPilotEnabled(
  request: APIRequestContext,
  baseUrl = BASE_URL,
): Promise<boolean> {
  const body = await probePublicConfig(request, baseUrl, "roster pilot");
  return classifyRosterPilotDeployment(body) === "enabled";
}

/**
 * Whether the E2E deployment appended `admission.provisional` (ADR-031
 * D11.1). Same FAIL-CLOSED contract as {@link rosterPilotEnabled}: only a
 * valid 200 projection that explicitly omits the capability returns `false`;
 * probe failures and contract violations throw. The default Standard lane
 * therefore skips the provisional spec only after a verified negative
 * projection, while the pilot lane (which appends the capability) runs it
 * and the guard reporter forbids skips.
 */
export async function provisionalPilotEnabled(
  request: APIRequestContext,
  baseUrl = BASE_URL,
): Promise<boolean> {
  const body = await probePublicConfig(request, baseUrl, "provisional pilot");
  return classifyProvisionalDeployment(body) === "enabled";
}

/** Federated launch is INDEPENDENTLY appendable (ADR-031 D11.1, #645 PR-4). */
const FEDERATED_PILOT_CAPABILITY = "admission.federated";

export type FederatedPilotDeploymentState = "enabled" | "disabled";

/**
 * Classifies the deployed projection for federated launch. The capability is
 * a single-member append group, so it is judged on its own: a valid
 * projection with the first three pilot capabilities but WITHOUT
 * `admission.federated` is a real disabled deployment (the default Standard
 * lane), not a corrupted one. Out-of-contract responses still throw.
 */
export function classifyFederatedDeployment(
  body: unknown,
): FederatedPilotDeploymentState {
  const enabled = parsePublicConfigProjection(body);
  return enabled.includes(FEDERATED_PILOT_CAPABILITY) ? "enabled" : "disabled";
}

/**
 * Whether the E2E deployment appended `admission.federated` (ADR-031 D11.1,
 * #645 C4.10). Same FAIL-CLOSED contract as {@link provisionalPilotEnabled}:
 * only a valid 200 projection that explicitly omits the capability returns
 * `false`; probe failures and contract violations throw. The default
 * Standard lane therefore skips the federated-launch spec only after a
 * verified negative projection, while the pilot lane (which appends the
 * capability) runs it and the guard reporter forbids skips.
 */
export async function federatedPilotEnabled(
  request: APIRequestContext,
  baseUrl = BASE_URL,
): Promise<boolean> {
  const body = await probePublicConfig(request, baseUrl, "federated pilot");
  return classifyFederatedDeployment(body) === "enabled";
}

/**
 * GET as admin. Returns the raw response — caller asserts status.
 */
export async function adminGet(
  request: APIRequestContext,
  token: string,
  path: string,
): Promise<APIResponse> {
  return request.get(`${BASE_URL}${path}`, {
    headers: { Cookie: `auth-token=${token}` },
  });
}

/**
 * Reads the candidate-visible persisted answer of the attempt's first
 * question (GET /api/attempts/:attemptId). Specs use it to assert the
 * server-side answer after UI saves without re-implementing the request.
 */
export async function getAnswer(
  request: APIRequestContext,
  token: string,
  attemptId: string,
): Promise<unknown> {
  const r = await request.get(`${BASE_URL}/api/attempts/${attemptId}`, {
    headers: { Cookie: `auth-token=${token}` },
  });
  if (!r.ok()) throw new Error(`GET attempt failed: ${await r.text()}`);
  const b = (await r.json()) as { answers: Array<{ answer: unknown }> };
  return b.answers[0]?.answer;
}

/**
 * Start a new attempt for `examId` as a candidate. Returns the attempt id.
 * Throws on non-2xx (unlike adminPost/adminGet which return raw response).
 */
export async function candidateStartAttempt(
  request: APIRequestContext,
  candidateToken: string,
  examId: string,
): Promise<string> {
  const res = await request.post(`${BASE_URL}/api/attempts/${examId}/start`, {
    headers: { Cookie: `auth-token=${candidateToken}` },
  });
  if (!res.ok()) {
    throw new Error(
      `candidate start attempt failed: ${res.status()} ${await res.text()}`,
    );
  }
  return ((await res.json()) as { id: string }).id;
}

/**
 * Close an exam over the admin API (ADR-005 Slice 1). Drives the REAL close
 * route — the deterministic path that replaces the old `endingSoonSec` E2E
 * timing workaround.
 */
export async function closeExamApi(
  request: APIRequestContext,
  adminToken: string,
  examId: string,
  reason?: string,
): Promise<APIResponse> {
  return request.post(`${BASE_URL}/api/exams/${examId}/close`, {
    headers: { Cookie: `auth-token=${adminToken}` },
    data: reason ? { reason } : {},
  });
}
