import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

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
 */
const examSource = readFileSync(
  fileURLToPath(new URL("../exam.ts", import.meta.url)),
  "utf8",
);
const apiSurfaceSource = readFileSync(
  fileURLToPath(new URL("../apiSurface.ts", import.meta.url)),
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
});
