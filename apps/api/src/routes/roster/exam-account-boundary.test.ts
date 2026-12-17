import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * R1 / ADR-031 D11.3 account-only boundary for `routes/exam.ts`.
 *
 * `pnpm lint:arch`'s ACCOUNT_ROUTES_ROSTER_ISOLATION rule only matches literal
 * import specifiers under `apps/api/src/routes`; it cannot see an indirect
 * hop through `lib/`. The draft PATCH needs the D2.5 clearance, so the
 * implementation must be injected by the composition layer
 * (`routes/apiSurface.ts`) and consumed as a Fastify decoration. This
 * source-level test pins the part the architecture checker cannot see:
 * `exam.ts` imports no admission implementation or admission repository and
 * calls the injected port.
 *
 * The suite also exercises the federated-admission rules (ADR-031 D11.3)
 * carried by the same authority table, config/architecture-policy.mjs — the
 * behavior mirror of the ADR-pinned witness harness
 * (scripts/check-architecture.module-boundaries.test.mjs), which is a root
 * node:test file that no package test runner collects. The policy module is
 * loaded dynamically (apps/api's production `tsc -b` includes test files
 * while the Docker builder copies neither config/ nor scripts/ — a static
 * cross-root import would break the production image build, TS2307; same
 * mechanism as apps/web/src/lifecycleStateWriteBoundary.test.ts).
 */
const examSource = readFileSync(
  fileURLToPath(new URL("../exam.ts", import.meta.url)),
  "utf8",
);
const apiSurfaceSource = readFileSync(
  fileURLToPath(new URL("../apiSurface.ts", import.meta.url)),
  "utf8",
);
const testHelpersSource = readFileSync(
  fileURLToPath(new URL("../testHelpers.ts", import.meta.url)),
  "utf8",
);
const importSpecifiers = [...examSource.matchAll(/from\s+["']([^"']+)["']/g)]
  .map((match) => match[1]!)
  .filter((specifier): specifier is string => typeof specifier === "string")
  .map((specifier) => specifier.replace(/\.js$/, ""));

// Mirrors ROSTER_ADMISSION_IMPORT in config/architecture-policy.mjs — the
// lint:arch authority this source-level pin cannot rely on for lib/ hops.
const FORBIDDEN_IMPORT_SPECIFIERS = [
  "@exam/db/repository/admissionCredentialRepo",
  "@exam/db/repository/admissionSessionRepo",
  "@exam/db/repository/admissionRecoveryRepo",
  "@exam/db/repository/examRosterRepo",
  "@exam/db/repository/candidateBindingRepo",
  "@exam/db/schema/pg",
  "../lib/admissionClearance",
  "./admissionRoster",
  "./admissionRedemption",
  "./admissionRecovery",
];

describe("account-only exam route boundary (R1 / ADR-031 D11.3)", () => {
  it("imports no admission implementation or admission repository", () => {
    expect(
      importSpecifiers.filter((specifier) =>
        FORBIDDEN_IMPORT_SPECIFIERS.some((forbidden) =>
          specifier.endsWith(forbidden),
        ),
      ),
    ).toEqual([]);
  });

  it("uses the composition-injected clearance port", () => {
    expect(examSource).toContain("fastify.assertProvisionalAdmissionCleared(");
  });

  it("wires the port in apiSurface before any route module registers", () => {
    expect(apiSurfaceSource).toContain("admissionClearancePortPlugin");
    const portRegistration = apiSurfaceSource.indexOf(
      "api.register(admissionClearancePortPlugin)",
    );
    const routeModules = apiSurfaceSource.indexOf(
      "registerApiRouteModules(api)",
    );
    expect(portRegistration).toBeGreaterThanOrEqual(0);
    expect(routeModules).toBeGreaterThan(portRegistration);
  });

  it("wires the port in the test assembly before routePlugin (ADR-031 D11.3 ruling)", () => {
    // The D11.3 ruling keeps the composition-layer port and registers it in
    // buildTestApp too, so test apps never hand-register it; exam.ts stays
    // out of the ACCOUNT allowlist (a whole-file exemption is wider than the
    // port seam).
    expect(testHelpersSource).toContain("admissionClearancePortPlugin");
    const portRegistration = testHelpersSource.indexOf(
      "app.register(admissionClearancePortPlugin)",
    );
    const routePluginRegistration = testHelpersSource.indexOf(
      "app.register(routePlugin",
    );
    expect(portRegistration).toBeGreaterThanOrEqual(0);
    expect(routePluginRegistration).toBeGreaterThan(portRegistration);
  });
});

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..", "..");
const POLICY_PATH = join(REPO_ROOT, "config", "architecture-policy.mjs");

interface ModuleBoundaryRule {
  readonly rule: string;
  readonly roots: readonly string[];
  // A pattern may carry a third member: its own file-exact allow (the
  // SIGNATURE_VERIFICATION_FUNNEL anchors do). Without one, the rule-level
  // `allow` governs every pattern of the rule.
  readonly patterns: readonly (readonly [RegExp, string, ...unknown[]])[];
  readonly allow?: readonly string[];
}

interface ArchitecturePolicy {
  readonly MODULE_BOUNDARY_RULES: readonly ModuleBoundaryRule[];
}

let policy: ArchitecturePolicy;
beforeAll(async () => {
  policy = (await import(
    /* @vite-ignore */ pathToFileURL(POLICY_PATH).href
  )) as ArchitecturePolicy;
});

function boundaryRule(name: string): ModuleBoundaryRule {
  const entry = policy.MODULE_BOUNDARY_RULES.find(
    (candidate) => candidate.rule === name,
  );
  expect(entry, `missing rule ${name}`).toBeDefined();
  return entry!;
}

function flags(entry: ModuleBoundaryRule, text: string): boolean {
  return entry.patterns.some(([pattern]) => pattern.test(text));
}

/**
 * The file-exact allow governing the pattern matching `witness` — the
 * pattern's own allow when it carries one, else the rule-level allow. One
 * anchor's allow never exempts another anchor's file.
 */
function patternAllow(
  entry: ModuleBoundaryRule,
  witness: string,
): readonly string[] | undefined {
  const found = entry.patterns.find(([pattern]) => pattern.test(witness));
  const allow = found?.[2];
  return Array.isArray(allow) ? allow : entry.allow;
}

const FEDERATION_REPOSITORIES = [
  "externalIssuerRepo",
  "externalIdentityBindingRepo",
  "externalExamBindingRepo",
  "launchGrantRepo",
];

describe("federated-admission module boundary rules (ADR-031 D11.3)", () => {
  it("extends the roster-admission import alternation to the shipped federation repositories", () => {
    for (const repo of FEDERATION_REPOSITORIES) {
      expect(
        existsSync(
          join(REPO_ROOT, "packages", "db", "src", "repository", `${repo}.ts`),
        ),
        `${repo} must exist — the alternation extension names shipped files`,
      ).toBe(true);
    }
    for (const name of [
      "CANDIDATE_RUNTIME_ROSTER_ISOLATION",
      "ATTEMPT_LEASE_ROSTER_ISOLATION",
      "ACCOUNT_ROUTES_ROSTER_ISOLATION",
    ]) {
      const entry = boundaryRule(name);
      for (const repo of FEDERATION_REPOSITORIES) {
        expect(
          flags(entry, `import { repo } from "@exam/db/repository/${repo}";`),
          `${name} must flag federation repository import ${repo}`,
        ).toBe(true);
      }
      expect(
        flags(
          entry,
          'import { createAttemptRepo } from "@exam/db/repository/attemptRepo";',
        ),
        `${name} must keep attempt-side repository imports green`,
      ).toBe(false);
    }
  });

  it("candidate-runtime and attempt-lease reject federated-admission mechanism imports", () => {
    for (const name of [
      "CANDIDATE_RUNTIME_ROSTER_ISOLATION",
      "ATTEMPT_LEASE_ROSTER_ISOLATION",
    ]) {
      const entry = boundaryRule(name);
      expect(
        flags(
          entry,
          'import { verifyLaunchGrantToken } from "@exam/auth/launchGrant";',
        ),
        `${name} must flag the @exam/auth LaunchGrant subpath`,
      ).toBe(true);
      expect(
        flags(
          entry,
          'import { verifyLaunchGrant } from "../lib/federation/launchGrantVerifier.js";',
        ),
        `${name} must flag lib/federation imports`,
      ).toBe(true);
      expect(
        flags(entry, 'import { hashToken } from "@exam/auth/tokens";'),
        `${name} must keep non-LaunchGrant @exam/auth subpaths green`,
      ).toBe(false);
      expect(
        flags(
          entry,
          'import { attemptLeaseCookieName } from "../lib/attemptLease.js";',
        ),
        `${name} must keep attempt-lease lib imports green`,
      ).toBe(false);
    }
  });

  it("adds FEDERATED_ADMISSION_NO_EXAM_MUTATION over the federated-admission module", () => {
    const entry = boundaryRule("FEDERATED_ADMISSION_NO_EXAM_MUTATION");
    expect([...entry.roots]).toEqual([
      "apps/api/src/routes/federation.ts",
      "apps/api/src/routes/integrationAdmin.ts",
      "apps/api/src/lib/federation",
    ]);
    expect(
      flags(entry, 'import { startAttempt } from "@exam/exam-engine";'),
      "exam-engine imports must be flagged",
    ).toBe(true);
    expect(
      flags(entry, "await examRepo.update(examId, patch);"),
      "same-line examRepo write member calls must be flagged",
    ).toBe(true);
    expect(flags(entry, "await examRepo.delete(orgId, examId);")).toBe(true);
    expect(
      flags(
        entry,
        'import { createExamRepo } from "@exam/db/repository/examRepo";',
      ),
      "importing examRepo is legal — only its write-method member calls are banned",
    ).toBe(false);
    expect(
      flags(
        entry,
        "await createExamRepo(tx).findByIdForUpdate(orgId, examId);",
      ),
      "the federated module locks and reads the exam row — that is its job",
    ).toBe(false);
  });

  it("adds SIGNATURE_VERIFICATION_FUNNEL with the verifyLaunchGrant( per-pattern file allowlist", () => {
    const entry = boundaryRule("SIGNATURE_VERIFICATION_FUNNEL");
    expect([...entry.roots]).toEqual(["apps/api/src"]);
    expect(
      flags(entry, "const verified = await verifyLaunchGrant("),
      "the member-call anchor must be flagged outside the allowlist",
    ).toBe(true);
    expect(
      flags(entry, "const { claims } = verifyLaunchGrantToken(input);"),
      "the @exam/auth mechanism name deliberately avoids the anchor",
    ).toBe(false);
    const verifyAllow = patternAllow(entry, "await verifyLaunchGrant(");
    expect(
      verifyAllow?.includes(
        "apps/api/src/lib/federation/launchGrantVerifier.ts",
      ),
      "the funnel owner is file-allowlisted on its own pattern",
    ).toBe(true);
    expect(
      verifyAllow?.includes("apps/api/src/routes/federation.ts"),
      "the federated launch caller is file-allowlisted on its own pattern",
    ).toBe(true);
    expect(
      verifyAllow?.includes("apps/api/src/lib/federation"),
      "allow is file-exact, never a directory",
    ).toBe(false);
    expect(
      verifyAllow?.includes("apps/api/src/lib/externalResult/webhookJws.ts"),
      "the signing mechanism's files are NOT exempt from the verify anchor — the allow is per pattern",
    ).toBe(false);
    expect(
      verifyAllow?.includes("apps/api/src/plugins/externalResultLoop.ts"),
      "the delivery loop is NOT exempt from the verify anchor — the allow is per pattern",
    ).toBe(false);
  });
});
