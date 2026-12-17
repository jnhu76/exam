// #824 — The single authority for the ratified runtime dependency boundaries.
// Plain ESM, node builtins only, like config/workspace-resolution.mjs, so the
// architecture checker and its regression tests import the SAME table and
// there is no second copy of either deny-list.
//
// Scope of this policy (Owner dispositions on #824, comments 6421300737):
//
//   - D3: a tiny explicit DENY-LIST, not a global allow-list. A workspace
//     package not named here is not thereby approved; a new cross-package
//     dependency stays a design change under code-quality §6.4 review.
//   - D1: the web five-set is a named, currently adopted server-side
//     boundary, not a complete policy for every hypothetical future package.
//   - D2: only `dependencies` is the product graph here. devDependencies
//     (the db→auth test witness, @exam/source-fixture fixtures) are the
//     sanctioned test-scope convention and stay outside this check.
//
// The source-level early-warning bans in scripts/check-architecture.mjs
// derive their specifier patterns from this table via
// forbiddenImportPattern() — the manifests are the declaration authority,
// the source scan is secondary defense-in-depth for undeclared imports.
//
// The module also hosts the write funnel table (LIFECYCLE_STATE_WRITE_RULES
// below) — the EXSEM-014 lifecycle-state funnels and the EXSEM-007
// answer-receipt funnels (#678 r3 §8 first static gate): the same "checker
// and regression tests import one table" contract — the allowlisted files
// are the as-built compliant callers, and growing them is a reviewed
// boundary change.

/**
 * One entry per importer whose runtime dependency declarations are machine-
 * checked. `forbidden` names the declared-package identities (root or any
 * subpath) this importer must not declare in `dependencies`.
 */
export const RUNTIME_DEPENDENCY_BOUNDARIES = Object.freeze([
  Object.freeze({
    importer: "@exam/authz",
    rule: "AUTHZ_RUNTIME_BOUNDARY",
    rationale:
      "@exam/authz is an RBAC leaf package and may only depend on @exam/domain (ADR-010-scoped-rbac-architecture.md)",
    forbidden: Object.freeze([
      "@exam/db",
      "@exam/contracts",
      "@exam/auth",
      "@exam/exam-engine",
      "@exam/import-export",
    ]),
  }),
  Object.freeze({
    importer: "@exam/web",
    rule: "WEB_RUNTIME_BOUNDARY",
    rationale:
      "@exam/web must not depend on server-side packages (AGENTS.md §5; docs/standards/code-quality.md §6.3; ratified for this scope by #824 D1)",
    forbidden: Object.freeze([
      "@exam/db",
      "@exam/auth",
      "@exam/exam-engine",
      "@exam/import-export",
      "@exam/api",
    ]),
  }),
]);

function findBoundary(importer) {
  return RUNTIME_DEPENDENCY_BOUNDARIES.find(
    (boundary) => boundary.importer === importer,
  );
}

/**
 * Manifest-level audit: which of a manifest's PRODUCT dependency
 * declarations (`dependencies` only) hit its boundary's deny-list.
 * Manifests of importers without a boundary, and every devDependency /
 * optionalDependencies / peerDependencies field, are out of scope and return
 * no findings — a test-only edge is not a production dependency violation.
 * Returns one finding per forbidden declared package, carrying the fields a
 * diagnostic must answer: importer, dependency, field, rule, rationale.
 */
export function forbiddenRuntimeDependencies(manifest) {
  const boundary = findBoundary(manifest?.name);
  if (!boundary) return [];
  const declared = manifest.dependencies ?? {};
  return boundary.forbidden
    .filter((dependency) => Object.hasOwn(declared, dependency))
    .map((dependency) =>
      Object.freeze({
        importer: boundary.importer,
        dependency,
        field: "dependencies",
        rule: boundary.rule,
        rationale: boundary.rationale,
      }),
    );
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Every specifier-position ban in this module (and everything derived from
// it) anchors the same import positions: `from "…"`, bare `import "…"`,
// `import("…")` and `require("…")`. One anchor, no per-rule spelling drift.
const IMPORT_POSITION_ANCHOR = String.raw`(?:\bfrom\s*|\bimport\s*(?:[(]\s*)?|\brequire\s*[(]\s*)`;

/**
 * Early-warning specifier pattern for one importer's forbidden set, derived
 * from the same table as the manifest audit. Matches the forbidden package
 * identity (root or any subpath) at an import position — `from "…"`,
 * `import "…"`, `import("…")`, `require("…")` — which covers static,
 * type-only, side-effect, re-export and literal dynamic import spellings.
 *
 * Deliberately NOT claimed coverage (see code-quality §6.2): computed
 * specifiers, aliases, arbitrary indirect module loading or full AST
 * analysis. The scan is textual and NOT comment/string aware: comment or
 * template-literal text that itself carries an import shape (e.g. a code
 * example in a comment) matches and reports a violation — the same
 * posture as the pre-existing from-anchored guards; only a bare prose
 * mention with no quoted specifier at an import position is ignored.
 * Undeclared imports that evade this scan still fail CI typecheck
 * (TS2307), and DECLARED forbidden imports fail the manifest audit above
 * regardless of spelling.
 */
export function forbiddenImportPattern(importer) {
  const boundary = findBoundary(importer);
  if (!boundary) {
    throw new TypeError(
      `no runtime dependency boundary for importer "${importer}"`,
    );
  }
  const names = boundary.forbidden.map(escapeRegExp).join("|");
  return new RegExp(
    `${IMPORT_POSITION_ANCHOR}["'](?:${names})(?:\\/[^"']*)?["']`,
  );
}

// ── #1072 (R-GATE-01) — route DB-access ban ───────────────────────────────
//
// Route handlers reach the database only through repositories (AGENTS.md §5;
// docs/standards/code-quality.md §7 Repository Guard): drizzle builder
// chains, raw execute, the relational query API, transactions and the
// $client escape hatch are repository-owned, and so is every drizzle-orm /
// @exam/db entry outside the seam subpaths listed below. This table is the
// single authority for the apps/api/src/routes scan in
// scripts/check-architecture.mjs — the checker imports it verbatim and holds
// no second copy — and the counterfactual witness
// scripts/check-architecture.routes-gate.test.mjs pins its kill set and
// zero-false-positive faces. Same documented textual posture as the import
// scan above: comment or template text carrying the shape matches, bare
// prose does not; computed receivers and computed specifiers stay out of
// reach (#1072 Known limitations).
//
// INVARIANT (diagnostic texts): "routes must use repositories", "routes must
// not import drizzle-orm directly" and "routes must not import DB schema
// directly" are pinned by #1076's kill-cases
// (apps/web/src/architectureBoundary.test.ts); rewording them requires
// updating that suite in the same change.

/**
 * @exam/db subpaths a route module may import: the repository seam, the org
 * advisory-lock seam, and the route-facing type/test-scope helpers. The root
 * entry (self-built connections) and every other subpath — schema first among
 * them — are repository territory (#1072).
 *
 * `lock` is route-facing because route handlers orchestrate org-scoped
 * advisory locks around executeInTransaction — the same seam the authz
 * admin-invariant modules consume (apps/api/src/authz/adminInvariant.ts) and
 * the candidate-identity protocol depends on (#1066).
 */
const ROUTE_ALLOWED_DB_SUBPATHS = Object.freeze([
  "repository/*",
  "types",
  "lock",
  "databaseUrl",
  "testWorkerDatabase",
  "testScope",
  "testIsolation",
]);

function routeAllowedDbImportAlternatives() {
  return ROUTE_ALLOWED_DB_SUBPATHS.map((allowed) =>
    allowed.endsWith("/*")
      ? `${escapeRegExp(allowed.slice(0, -2))}\\/[^"']*`
      : `${escapeRegExp(allowed)}["']`,
  ).join("|");
}

/**
 * Root + non-whitelisted @exam/db specifiers at any import position. The
 * negative lookahead sits directly after the subpath slash and consumes the
 * whole allowlist, so `repository/…` and the exact helper entries can never
 * match; `@exam/db/schema…` is excluded here because it carries its own
 * diagnostic in the table below.
 */
function routeForbiddenDbImportPattern() {
  return new RegExp(
    `${IMPORT_POSITION_ANCHOR}["']@exam\\/db(?:\\/(?!${routeAllowedDbImportAlternatives()}|schema(?:\\/[^"']*)?["'])[^"']*)?["']`,
  );
}

/**
 * forbid() table for apps/api/src/routes (#1072). The builder-chain pattern
 * anchors the chain SHAPE — `(select|insert|update|delete)(…)` continued by
 * `(from|values|set|where|returning)(` — not the receiver spelling, so
 * aliased receivers, destructured builders, optional chains and Prettier
 * reflow are all in scope. `executeInTransaction(fastify.db, …)` stays
 * green by construction: the transaction ban matches `.`-qualified
 * `transaction(` only. Import faces anchor every specifier position via the
 * same anchor forbiddenImportPattern() uses.
 */
export const ROUTE_DB_GATE_PATTERNS = Object.freeze([
  Object.freeze([
    /\b(?:select|insert|update|delete)\s*\([^()]*\)\s*\.\s*(?:from|values|set|where|returning)\s*\(/,
    "routes must use repositories",
  ]),
  Object.freeze([
    /\.execute\s*\(/,
    "routes must use repositories — raw SQL execution is repository-owned",
  ]),
  Object.freeze([
    /\.query\s*\.\s*[\w$]+\s*\.\s*find\w*\s*\(/,
    "routes must use repositories — the relational query API is repository-owned",
  ]),
  Object.freeze([
    /\.transaction\s*\(/,
    "routes must use repositories — transactions go through executeInTransaction",
  ]),
  Object.freeze([
    /\.\$client\b/,
    "routes must use repositories — the $client escape hatch is repository-owned",
  ]),
  Object.freeze([
    new RegExp(`${IMPORT_POSITION_ANCHOR}["']drizzle-orm(?:\\/[^"']*)?["']`),
    "routes must not import drizzle-orm directly",
  ]),
  Object.freeze([
    new RegExp(
      `${IMPORT_POSITION_ANCHOR}["']@exam\\/db\\/schema(?:\\/[^"']*)?["']`,
    ),
    "routes must not import DB schema directly",
  ]),
  Object.freeze([
    routeForbiddenDbImportPattern(),
    "routes must not import @exam/db directly — only the repository seam and route-facing helper subpaths are allowed",
  ]),
]);

// ── Write funnels: EXSEM-014 lifecycle state + EXSEM-007 answer receipts ──
//
// Lifecycle state columns (`status`, `gradingStatus`) are written only
// through the engine command funnel (EXSEM-014; ADR-005
// lock-reconcile-assert-mutate). The repo layer types that contract
// (narrowed `update` inputs + the named `updateIncludingLifecycleState`
// seam), and assignment revocation is the named revoke funnel.
//
// Answer save receipts are the idempotency ledger of the draft-answer
// acceptance protocol (EXSEM-007): the adapter method `appendAnswerReceipt`
// is issued only inside the answer save protocol's one-transaction commit
// (answerProtocol.ts, #669), and the repository method
// `appendAnswerSaveReceipt` is only called by the ctx-binding adapter
// (repoAdapters.ts) on the protocol's behalf — #678 r3 §8 first static
// gate, which requires ordinary AND optional-chained route calls to be
// rejected (the member-call anchor matches `?.` spellings too).
//
// The rules below are the name-anchored textual backstop for callers that
// bypass the type boundary (scripts, `as`-cast handles). A pattern matches
// the MEMBER-CALL form only — `x.seam(` — so the baseRepo definition,
// interface member declarations, return-object shorthand and bare prose
// mentions do not match; a comment carrying the call shape DOES match
// (same documented textual posture as the import scan above). `.test.`
// files and `testHelpers.ts` are exempt (test harness), mirroring the
// checker's forbid() exemptions.
//
// The allowlists are the as-built compliant callers. A new caller must be
// reviewed into the list (boundary change), never added silently.

export const LIFECYCLE_STATE_WRITE_SCAN_ROOTS = Object.freeze([
  "apps/api/src",
  "apps/web/src",
  "packages/db/src",
  "packages/domain/src",
  "packages/authz/src",
  "packages/auth/src",
  "packages/contracts/src",
  "packages/exam-engine/src",
  "packages/import-export/src",
]);

export const LIFECYCLE_STATE_WRITE_RULES = Object.freeze([
  Object.freeze({
    rule: "EXSEM014_LIFECYCLE_STATE_SEAM",
    pattern: Object.freeze(/\.updateIncludingLifecycleState\(/),
    allowedFiles: Object.freeze([
      "apps/api/src/adapters/repoAdapters.ts",
      "packages/exam-engine/src/incidentCommands.ts",
    ]),
    rationale:
      "lifecycle state columns (status, gradingStatus) are written only through the EXSEM-014 engine command funnel — new callers of updateIncludingLifecycleState must be reviewed into this allowlist",
  }),
  Object.freeze({
    rule: "EXSEM014_ASSIGNMENT_REVOKE_FUNNEL",
    pattern: Object.freeze(/\.revokeAssignment\(/),
    allowedFiles: Object.freeze([
      "packages/exam-engine/src/proctorAssignmentCommands.ts",
      "apps/api/src/routes/teacherAssignments.admin.ts",
      "apps/api/src/routes/graderAssignments.admin.ts",
    ]),
    rationale:
      "assignment revocation is a named lifecycle funnel (proctor/grader/teacher assignment commands) — new callers of revokeAssignment must be reviewed into this allowlist",
  }),
  Object.freeze({
    rule: "EXSEM007_ANSWER_RECEIPT_FUNNEL",
    pattern: Object.freeze(/\.appendAnswerReceipt\(/),
    allowedFiles: Object.freeze(["packages/exam-engine/src/answerProtocol.ts"]),
    rationale:
      "answer save receipts are the idempotency ledger of the EXSEM-007 answer acceptance protocol — the adapter method appendAnswerReceipt is issued only inside the answer save protocol's one-transaction commit (#669); new callers must be reviewed into this allowlist",
  }),
  Object.freeze({
    rule: "EXSEM007_ANSWER_SAVE_RECEIPT_FUNNEL",
    pattern: Object.freeze(/\.appendAnswerSaveReceipt\(/),
    allowedFiles: Object.freeze(["apps/api/src/adapters/repoAdapters.ts"]),
    rationale:
      "answer save receipts are the idempotency ledger of the EXSEM-007 answer acceptance protocol — the repository method appendAnswerSaveReceipt is only called by the ctx-binding adapter on the protocol's behalf; new callers must be reviewed into this allowlist",
  }),
]);

function isExemptFromLifecycleStateScan(path) {
  const normalized = path.replace(/\\/g, "/");
  return normalized.includes(".test.") || normalized.endsWith("testHelpers.ts");
}

/**
 * Classifies { path, text } production sources against
 * {@link LIFECYCLE_STATE_WRITE_RULES}. Returns one finding per
 * (file, rule) whose pattern matches outside the rule's allowlist, in the
 * checker's diagnostic format. scripts/check-architecture.mjs feeds it the
 * real tree; the regression test feeds it synthetic witnesses and the real
 * tree, asserting both classifications.
 */
export function lifecycleStateWriteViolations(files) {
  const findings = [];
  for (const { path, text } of files) {
    if (isExemptFromLifecycleStateScan(path)) continue;
    const normalized = path.replace(/\\/g, "/");
    for (const {
      rule,
      pattern,
      allowedFiles,
      rationale,
    } of LIFECYCLE_STATE_WRITE_RULES) {
      if (pattern.test(text) && !allowedFiles.includes(normalized)) {
        findings.push(`${normalized}: ${rule} — ${rationale}`);
      }
    }
  }
  return findings;
}

// ── ADR-030 D9.1 module boundaries (Acceptance 13) ─────────────────────
//
// The logical modules are one-way:
//
//   account-session ──┐
//                     ├──▶ candidate-runtime ──▶ attempt-lease
//   roster-admission ─┘
//
// `attempt-lease` must not depend on `roster-admission`, and
// `candidate-runtime` consumes only `CandidateActor` — it may not import the
// roster repositories/tables nor branch on a `candidate_session`
// discriminant. Account-only routes likewise may not reach into the roster
// module; the session-lifecycle endpoint (`auth.ts`) and the roster module
// files themselves are the explicit exceptions.
//
// Textual pattern contract mirrors the rest of this file (import positions,
// not occurrence counts); `.test.` files and `testHelpers.ts` are exempt via
// the checker's shared walker.
//
// ADR-031 D11.3 (2026-12-14 ruling) extends the same table for Mode D: the
// roster-admission guarded surface includes the shipped federation
// repositories AND the external-result outbox repository; the
// federated-admission module itself stays read-only on exam facts, and
// LaunchGrant verification plus external-result signing are funneled to one
// owner plus their legal callers via file-exact allowlists. The
// EXTERNAL_RESULT_ISOLATION rule and the funnel's signExternalResult half
// ship with the external-result slice, whose last root
// (routes/integrationResults.ts) exists as of #645 C5.9.

const ROSTER_ADMISSION_IMPORT = `${IMPORT_POSITION_ANCHOR}["']@exam\\/db\\/repository\\/(?:admissionSessionRepo|admissionCredentialRepo|admissionRecoveryRepo|examRosterRepo|candidateBindingRepo|externalIssuerRepo|externalIdentityBindingRepo|externalExamBindingRepo|launchGrantRepo|externalResultOutboxRepo)(?:\\/[^"']*)?["']`;
const ROSTER_TABLE_IMPORT = `${IMPORT_POSITION_ANCHOR}["']@exam\\/db\\/schema(?:\\/[^"']*)?["']`;
// ADR-031 D11.3 (2026-12-14 ruling, Mode D slice): the alternation above
// names the four shipped federation repositories plus the external-result
// outbox repository; candidate-runtime and attempt-lease additionally never
// see the @exam/auth LaunchGrant / result-signature subpaths or the
// lib/federation / lib/externalResult orchestration.
const FEDERATED_LAUNCHGRANT_AUTH_IMPORT = `${IMPORT_POSITION_ANCHOR}["']@exam\\/auth\\/launchGrant(?:\\/[^"']*)?["']`;
const FEDERATED_SIGNATURE_AUTH_IMPORT = `${IMPORT_POSITION_ANCHOR}["']@exam\\/auth\\/externalResultSignature(?:\\/[^"']*)?["']`;
const FEDERATION_LIB_IMPORT = `${IMPORT_POSITION_ANCHOR}["'][^"']*lib\\/federation(?:\\/[^"']*)?["']`;
const EXTERNAL_RESULT_LIB_IMPORT = `${IMPORT_POSITION_ANCHOR}["'][^"']*lib\\/externalResult(?:\\/[^"']*)?["']`;
const EXAM_ENGINE_IMPORT = `${IMPORT_POSITION_ANCHOR}["']@exam\\/exam-engine(?:\\/[^"']*)?["']`;
// ADR-031 D11.3 (external-result slice): the external-result module's own
// admission-repository ban. Single-column alternation on purpose — it must
// NOT share ROSTER_ADMISSION_IMPORT, which after this slice's extension also
// names externalResultOutboxRepo, the module's own legal repository.
const EXTERNAL_RESULT_ADMISSION_IMPORT = `${IMPORT_POSITION_ANCHOR}["']@exam\\/db\\/repository\\/(?:admissionSessionRepo|admissionCredentialRepo|admissionRecoveryRepo|examRosterRepo|candidateBindingRepo|externalIssuerRepo|externalIdentityBindingRepo|externalExamBindingRepo|launchGrantRepo)(?:\\/[^"']*)?["']`;
// ADR-031 D11.2/D11.3: the candidate-runtime module surface — the modules
// that serve the candidate request path (attempt routes, attempt
// orchestrators, the lease, the session policy and the CandidateActor type).
// The external-result module never imports any of them. Keyword + free-tail
// shape (same contract as FEDERATION_LIB_IMPORT) so relative `.js`-suffixed
// specifiers match too.
const CANDIDATE_RUNTIME_MODULE_IMPORT = `${IMPORT_POSITION_ANCHOR}["'][^"']*(?:lib\\/attemptLease|lib\\/examSessionPolicy|types\\/candidateActor|routes\\/attempts|orchestrators)[^"']*["']`;
// Member-call anchors, not import positions (ADR-031 D11.3: the same line
// carries `examRepo` and `.update(` / `.delete(`; cross-line spellings and
// renamed handles stay review-owned).
const EXAM_REPO_WRITE_CALL = /\bexamRepo\b[^\n]*\.(?:update|delete)\(/;
const VERIFY_LAUNCH_GRANT_CALL = /\bverifyLaunchGrant\(/;
const SIGN_EXTERNAL_RESULT_CALL = /\bsignExternalResult\(/;

export const MODULE_BOUNDARY_RULES = Object.freeze([
  Object.freeze({
    rule: "CANDIDATE_RUNTIME_ROSTER_ISOLATION",
    rationale:
      "candidate-runtime consumes CandidateActor only — it must not import roster-admission or federated-admission repositories/tables, the LaunchGrant verification / external-result signing mechanisms, or branch on candidate_session (ADR-030 D9.1/D9.2; ADR-031 D11.3)",
    roots: Object.freeze([
      "apps/api/src/routes/attempts.candidate.ts",
      "apps/api/src/routes/attempts.shared.ts",
      "apps/api/src/orchestrators",
    ]),
    patterns: Object.freeze([
      Object.freeze([
        new RegExp(ROSTER_ADMISSION_IMPORT),
        "candidate-runtime must not import roster-admission, federated-admission or external-result repositories",
      ]),
      Object.freeze([
        new RegExp(FEDERATED_LAUNCHGRANT_AUTH_IMPORT),
        "candidate-runtime must not import the @exam/auth LaunchGrant subpath",
      ]),
      Object.freeze([
        new RegExp(FEDERATED_SIGNATURE_AUTH_IMPORT),
        "candidate-runtime must not import the @exam/auth external-result signature subpath",
      ]),
      Object.freeze([
        new RegExp(FEDERATION_LIB_IMPORT),
        "candidate-runtime must not import lib/federation",
      ]),
      Object.freeze([
        new RegExp(EXTERNAL_RESULT_LIB_IMPORT),
        "candidate-runtime must not import lib/externalResult",
      ]),
      Object.freeze([
        new RegExp(ROSTER_TABLE_IMPORT),
        "candidate-runtime must not import roster tables directly",
      ]),
      Object.freeze([
        /\bcandidate_session\b/,
        "candidate-runtime must not branch on candidate_session",
      ]),
    ]),
  }),
  Object.freeze({
    rule: "ATTEMPT_LEASE_ROSTER_ISOLATION",
    rationale:
      "attempt-lease consumes CandidateActor.sessionRef and examScope only — it must not import roster-admission or federated-admission internals, the LaunchGrant verification mechanism, or read candidate_session internals (ADR-030 D9.1; ADR-031 D11.3)",
    roots: Object.freeze([
      "apps/api/src/lib/attemptLease.ts",
      "apps/api/src/routes/attemptLease.ts",
      "packages/db/src/repository/attemptLeaseRepo.ts",
    ]),
    patterns: Object.freeze([
      Object.freeze([
        new RegExp(ROSTER_ADMISSION_IMPORT),
        "attempt-lease must not import roster-admission or federated-admission repositories",
      ]),
      Object.freeze([
        new RegExp(FEDERATED_LAUNCHGRANT_AUTH_IMPORT),
        "attempt-lease must not import the @exam/auth LaunchGrant subpath",
      ]),
      Object.freeze([
        new RegExp(FEDERATION_LIB_IMPORT),
        "attempt-lease must not import lib/federation",
      ]),
      Object.freeze([
        new RegExp(ROSTER_TABLE_IMPORT),
        "attempt-lease must not import roster tables directly",
      ]),
      Object.freeze([
        /\bcandidate_session\b/,
        "attempt-lease must not read candidate_session internals",
      ]),
    ]),
  }),
  Object.freeze({
    rule: "ACCOUNT_ROUTES_ROSTER_ISOLATION",
    rationale:
      "account-only routes must not import roster-admission internals; the roster module files and the session-lifecycle endpoint are the explicit owners (ADR-030 D9.1/D9.3)",
    roots: Object.freeze(["apps/api/src/routes"]),
    allow: Object.freeze([
      "apps/api/src/routes/admissionRoster.ts",
      "apps/api/src/routes/admissionRedemption.ts",
      "apps/api/src/routes/admissionRecovery.ts",
      "apps/api/src/routes/candidateBinding.ts",
      "apps/api/src/routes/auth.ts",
      "apps/api/src/routes/federation.ts",
      "apps/api/src/routes/integrationAdmin.ts",
      "apps/api/src/routes/integrationResults.ts",
    ]),
    patterns: Object.freeze([
      Object.freeze([
        new RegExp(ROSTER_ADMISSION_IMPORT),
        "account-only route must not import roster-admission or federated-admission repositories",
      ]),
      Object.freeze([
        new RegExp(ROSTER_TABLE_IMPORT),
        "account-only route must not import roster tables directly",
      ]),
    ]),
  }),
  Object.freeze({
    rule: "FEDERATED_ADMISSION_NO_EXAM_MUTATION",
    rationale:
      "the federated-admission module only reads exam facts — it must not import exam-engine commands or call examRepo write methods, so a launch cannot overwrite frozen Exam/Attempt truth (ADR-031 D11.2/D11.3)",
    roots: Object.freeze([
      "apps/api/src/routes/federation.ts",
      "apps/api/src/routes/integrationAdmin.ts",
      "apps/api/src/lib/federation",
    ]),
    patterns: Object.freeze([
      Object.freeze([
        new RegExp(EXAM_ENGINE_IMPORT),
        "federated-admission must not import exam-engine commands",
      ]),
      Object.freeze([
        EXAM_REPO_WRITE_CALL,
        "federated-admission must not call examRepo write methods",
      ]),
    ]),
  }),
  Object.freeze({
    rule: "EXTERNAL_RESULT_ISOLATION",
    rationale:
      "external-result only reads exam facts and writes its own outbox and audit rows — it must not import any admission repository or candidate-runtime module, so delivery and Pull code can never enter the candidate request path (ADR-031 D11.2/D11.3, #645 C5.9)",
    roots: Object.freeze([
      "apps/api/src/lib/externalResult",
      "apps/api/src/plugins/externalResultLoop.ts",
      "apps/api/src/routes/integrationResults.ts",
    ]),
    patterns: Object.freeze([
      Object.freeze([
        new RegExp(EXTERNAL_RESULT_ADMISSION_IMPORT),
        "external-result must not import any admission repository (its own outbox/query repositories are outside this alternation)",
      ]),
      Object.freeze([
        new RegExp(CANDIDATE_RUNTIME_MODULE_IMPORT),
        "external-result must not import candidate-runtime modules",
      ]),
    ]),
  }),
  Object.freeze({
    rule: "SIGNATURE_VERIFICATION_FUNNEL",
    rationale:
      "LaunchGrant verification is funneled through verifyLaunchGrant and external-result signing through signExternalResult — each member-call anchor carries its own file-exact allow (the owner implementation plus its legal callers: the federated launch route; the delivery loop), and one anchor's allow never exempts the other's (ADR-031 D11.2/D11.3)",
    roots: Object.freeze(["apps/api/src"]),
    patterns: Object.freeze([
      Object.freeze([
        VERIFY_LAUNCH_GRANT_CALL,
        "verifyLaunchGrant( is only allowed in the allowlisted owner and launch route",
        Object.freeze([
          "apps/api/src/lib/federation/launchGrantVerifier.ts",
          "apps/api/src/routes/federation.ts",
        ]),
      ]),
      Object.freeze([
        SIGN_EXTERNAL_RESULT_CALL,
        "signExternalResult( is only allowed in the allowlisted owner and the delivery loop",
        Object.freeze([
          "apps/api/src/lib/externalResult/webhookJws.ts",
          "apps/api/src/plugins/externalResultLoop.ts",
        ]),
      ]),
    ]),
  }),
]);

/**
 * Per-file evaluation of one MODULE_BOUNDARY_RULES entry — the exemption
 * semantics scripts/check-architecture.mjs applies, exported so the
 * regression witness pins the semantics itself instead of restating it
 * (same checker-and-tests-import-one-table contract as the tables above).
 *
 * INVARIANT: the allow is file-exact and evaluated PER PATTERN. A pattern
 * may carry its own allow (third tuple member — e.g. the funnel anchors,
 * whose owner+caller sets are per mechanism); without one, the rule-level
 * `allow` applies to every pattern of the rule. A file exempt for one
 * anchor is still scanned for the others — a rule-level skip before the
 * pattern loop is the defect shape that let one mechanism's callers
 * mutually exempt the other's anchor (ADR-031 D11.3, #645 C5.9 review).
 * The diagnostic format (`path: message (RULE)`) is consumed by gate
 * kill-cases and must not drift.
 */
export function moduleBoundaryFileViolations(rule, normalizedPath, text) {
  const violations = [];
  for (const [pattern, message, patternAllow] of rule.patterns) {
    if ((patternAllow ?? rule.allow)?.includes(normalizedPath)) continue;
    if (pattern.test(text)) {
      violations.push(`${normalizedPath}: ${message} (${rule.rule})`);
    }
  }
  return violations;
}
