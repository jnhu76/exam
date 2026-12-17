import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MODULE_BOUNDARY_RULES,
  moduleBoundaryFileViolations,
} from "../config/architecture-policy.mjs";

// ADR-030 D9.1 (Acceptance 13) — policy behavior witness. The checker applies
// these rules to the real tree; this test pins that each rule actually flags
// the forbidden shapes (a missing/renamed regex would otherwise pass
// vacuously) and keeps legitimate account-side imports green.

function rule(name) {
  const found = MODULE_BOUNDARY_RULES.find((entry) => entry.rule === name);
  assert.ok(found, `missing rule ${name}`);
  return found;
}

function flags(ruleEntry, text) {
  return ruleEntry.patterns.some(([pattern]) => pattern.test(text));
}

/**
 * The allow that governs the pattern matching `witness` — the pattern's own
 * allow when it carries one, else the rule-level allow. Per-pattern allows
 * exist so one anchor's owner+caller set never exempts another anchor
 * (#645 C5.9 review): the file-level skip that preceded the pattern loop
 * was exactly that defect shape.
 */
function patternAllowOf(ruleEntry, witness) {
  const found = ruleEntry.patterns.find(([pattern]) => pattern.test(witness));
  return found?.[2] ?? ruleEntry.allow;
}

test("candidate-runtime: roster repo/table imports and candidate_session are rejected", () => {
  const entry = rule("CANDIDATE_RUNTIME_ROSTER_ISOLATION");
  assert.equal(
    flags(
      entry,
      'import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";',
    ),
    true,
  );
  assert.equal(
    flags(entry, 'import { admissionSessions } from "@exam/db/schema/pg";'),
    true,
  );
  assert.equal(
    flags(entry, 'if (ctx.kind === "candidate_session") { return; }'),
    true,
  );
  assert.equal(
    flags(
      entry,
      'import { createAttemptLeaseRepo } from "@exam/db/repository/attemptLeaseRepo";',
    ),
    false,
  );
});

test("attempt-lease: roster dependencies and candidate_session are rejected", () => {
  const entry = rule("ATTEMPT_LEASE_ROSTER_ISOLATION");
  assert.equal(
    flags(
      entry,
      'import { createExamRosterRepo } from "@exam/db/repository/examRosterRepo";',
    ),
    true,
  );
  assert.equal(flags(entry, "const kind = ctx.candidate_session;"), true);
  assert.equal(
    flags(
      entry,
      'import { createAttemptRepo } from "@exam/db/repository/attemptRepo";',
    ),
    false,
  );
});

test("account routes: roster imports are rejected but the explicit owners are allowlisted", () => {
  const entry = rule("ACCOUNT_ROUTES_ROSTER_ISOLATION");
  assert.equal(
    flags(
      entry,
      'import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";',
    ),
    true,
  );
  assert.equal(
    entry.allow.includes("apps/api/src/routes/auth.ts"),
    true,
    "session-lifecycle logout is an explicit roster-session owner",
  );
  assert.equal(
    entry.allow.includes("apps/api/src/routes/admissionRoster.ts"),
    true,
  );
  assert.equal(
    entry.allow.includes("apps/api/src/routes/notifications.ts"),
    false,
  );
  // The rule-level allow is the per-pattern fallback: a file it names is
  // exempt from every pattern of the rule, a file it does not name is
  // scanned for all of them (pinned through the real evaluation semantics).
  assert.deepEqual(
    moduleBoundaryFileViolations(
      entry,
      "apps/api/src/routes/auth.ts",
      'import { repo } from "@exam/db/repository/admissionSessionRepo";',
    ),
    [],
    "a rule-level allowlisted owner is exempt from the rule's patterns",
  );
  assert.equal(
    moduleBoundaryFileViolations(
      entry,
      "apps/api/src/routes/notifications.ts",
      'import { repo } from "@exam/db/repository/admissionSessionRepo";',
    ).length,
    1,
    "a file outside the allowlist is scanned for every pattern",
  );
});

test("every module boundary rule is fail-closed on a missing root", () => {
  for (const entry of MODULE_BOUNDARY_RULES) {
    assert.ok(entry.roots.length > 0, `${entry.rule} has no roots`);
    for (const root of entry.roots) {
      assert.ok(root.length > 0);
    }
    assert.ok(entry.patterns.length > 0, `${entry.rule} has no patterns`);
  }
});

// ADR-031 D11.3 (2026-12-14 ruling, PR-4 Mode D slice) — witnesses for the
// federated-admission rule extensions, same contract as the ADR-030 blocks
// above: every rewritten/new pattern proves it flags the forbidden shape and
// keeps legal caller shapes green. The federation-repository positives use the
// shipped module paths (externalIssuerRepo, externalIdentityBindingRepo,
// externalExamBindingRepo, launchGrantRepo), so the alternation extension
// names real files rather than synthetic ones. The external-result slice
// witnesses (the alternation's externalResultOutboxRepo member, the
// candidate-runtime external-result bans, EXTERNAL_RESULT_ISOLATION and the
// funnel's signExternalResult half) live in the blocks below (ADR-031 D11.3,
// #645 C5.9).

const FEDERATION_REPOSITORIES = [
  "externalIssuerRepo",
  "externalIdentityBindingRepo",
  "externalExamBindingRepo",
  "launchGrantRepo",
];

test("roster-admission alternation names the shipped federation repositories (ADR-031 D11.3)", () => {
  for (const repo of FEDERATION_REPOSITORIES) {
    assert.ok(
      existsSync(
        fileURLToPath(
          new URL(`../packages/db/src/repository/${repo}.ts`, import.meta.url),
        ),
      ),
      `${repo} must exist — the alternation extension names shipped files`,
    );
  }
  for (const ruleName of [
    "CANDIDATE_RUNTIME_ROSTER_ISOLATION",
    "ATTEMPT_LEASE_ROSTER_ISOLATION",
    "ACCOUNT_ROUTES_ROSTER_ISOLATION",
  ]) {
    const entry = rule(ruleName);
    for (const repo of FEDERATION_REPOSITORIES) {
      assert.equal(
        flags(entry, `import { repo } from "@exam/db/repository/${repo}";`),
        true,
        `${ruleName} must flag federation repository import ${repo}`,
      );
    }
    assert.equal(
      flags(
        entry,
        'import { createAttemptRepo } from "@exam/db/repository/attemptRepo";',
      ),
      false,
      `${ruleName} must keep attempt-side repository imports green`,
    );
  }
});

test("candidate-runtime: federated-admission mechanism imports are rejected (ADR-031 D11.3)", () => {
  const entry = rule("CANDIDATE_RUNTIME_ROSTER_ISOLATION");
  assert.equal(
    flags(
      entry,
      'import { verifyLaunchGrantToken } from "@exam/auth/launchGrant";',
    ),
    true,
    "the @exam/auth LaunchGrant subpath must be flagged",
  );
  assert.equal(
    flags(
      entry,
      'import { verifyLaunchGrant } from "../lib/federation/launchGrantVerifier.js";',
    ),
    true,
    "lib/federation imports must be flagged",
  );
  assert.equal(
    flags(
      entry,
      'import { generateToken, hashToken } from "@exam/auth/tokens";',
    ),
    false,
    "non-LaunchGrant @exam/auth subpaths stay importable",
  );
  assert.equal(
    flags(
      entry,
      'import { attemptLeaseCookieName } from "../lib/attemptLease.js";',
    ),
    false,
  );
});

test("attempt-lease: federated-admission mechanism imports are rejected (ADR-031 D11.3)", () => {
  const entry = rule("ATTEMPT_LEASE_ROSTER_ISOLATION");
  assert.equal(
    flags(
      entry,
      'import type { LaunchGrantClaims } from "@exam/auth/launchGrant";',
    ),
    true,
    "the @exam/auth LaunchGrant subpath must be flagged (type-only imports too)",
  );
  assert.equal(
    flags(
      entry,
      'import { signLaunchHandoff } from "../../lib/federation/launchGrantVerifier.js";',
    ),
    true,
    "lib/federation imports must be flagged",
  );
  assert.equal(
    flags(entry, 'import { hashToken } from "@exam/auth/tokens";'),
    false,
    "non-LaunchGrant @exam/auth subpaths stay importable",
  );
  assert.equal(
    flags(
      entry,
      'import { createExamEngineRepos } from "../adapters/repoAdapters.js";',
    ),
    false,
  );
});

test("federated-admission: exam-engine import and examRepo write calls are rejected (ADR-031 D11.3)", () => {
  const entry = rule("FEDERATED_ADMISSION_NO_EXAM_MUTATION");
  assert.deepEqual(
    [...entry.roots],
    [
      "apps/api/src/routes/federation.ts",
      "apps/api/src/routes/integrationAdmin.ts",
      "apps/api/src/lib/federation",
    ],
  );
  assert.equal(
    flags(entry, 'import { startAttempt } from "@exam/exam-engine";'),
    true,
    "exam-engine imports must be flagged",
  );
  assert.equal(
    flags(entry, "await examRepo.update(examId, patch);"),
    true,
    "same-line examRepo write member calls must be flagged",
  );
  assert.equal(flags(entry, "await examRepo.delete(orgId, examId);"), true);
  assert.equal(
    flags(
      entry,
      'import { createExamRepo } from "@exam/db/repository/examRepo";',
    ),
    false,
    "importing examRepo is legal — only its write-method member calls are banned",
  );
  assert.equal(
    flags(entry, "await createExamRepo(tx).findByIdForUpdate(orgId, examId);"),
    false,
    "the federated module locks and reads the exam row — that is its job",
  );
});

test("signature verification funnel: verifyLaunchGrant( is file-allowlisted per pattern (ADR-031 D11.3)", () => {
  const entry = rule("SIGNATURE_VERIFICATION_FUNNEL");
  assert.deepEqual([...entry.roots], ["apps/api/src"]);
  assert.equal(
    flags(entry, "const verified = await verifyLaunchGrant("),
    true,
    "the member-call anchor must be flagged outside the allowlist",
  );
  assert.equal(
    flags(entry, "const { claims } = verifyLaunchGrantToken(input);"),
    false,
    "the @exam/auth mechanism name deliberately avoids the anchor",
  );
  // The allow lives on the pattern: owner plus the federated launch caller,
  // file-exact, never a directory.
  const verifyAllow = patternAllowOf(entry, "await verifyLaunchGrant(");
  assert.ok(verifyAllow, "the verify pattern carries its own allow");
  assert.ok(
    verifyAllow.includes("apps/api/src/lib/federation/launchGrantVerifier.ts"),
    "the funnel owner is file-allowlisted",
  );
  assert.ok(
    verifyAllow.includes("apps/api/src/routes/federation.ts"),
    "the federated launch caller is file-allowlisted",
  );
  assert.ok(
    !verifyAllow.includes("apps/api/src/lib/federation"),
    "allow is file-exact, never a directory",
  );
  // Per-pattern exemption, pinned through the real evaluation semantics:
  // the signing mechanism's files must NOT be exempt from the verify
  // anchor (the pre-fix rule-level allow exempted the whole file from the
  // whole rule — the defect shape this shape closes).
  assert.deepEqual(
    moduleBoundaryFileViolations(
      entry,
      "apps/api/src/lib/externalResult/webhookJws.ts",
      "const g = verifyLaunchGrant({});",
    ).length,
    1,
    "the signing owner is still scanned for the verify anchor",
  );
  assert.deepEqual(
    moduleBoundaryFileViolations(
      entry,
      "apps/api/src/plugins/externalResultLoop.ts",
      "const g = verifyLaunchGrant({});",
    ).length,
    1,
    "the delivery loop is still scanned for the verify anchor",
  );
  assert.deepEqual(
    moduleBoundaryFileViolations(
      entry,
      "apps/api/src/routes/federation.ts",
      "const g = verifyLaunchGrant({});",
    ),
    [],
    "the legal verify caller stays exempt",
  );
});

// ADR-031 D11.3 (2026-12-14 ruling, external-result slice, #645 C5.9) —
// witnesses for the D11.3 PR-5 half: the alternation's externalResultOutboxRepo
// member, the candidate-runtime external-result bans, the
// EXTERNAL_RESULT_ISOLATION rule and the funnel's signExternalResult( half.
// Same contract as every block above: each new/rewritten pattern proves it
// flags the forbidden shape and keeps the external-result module's own legal
// imports green.

test("roster-admission alternation names externalResultOutboxRepo (ADR-031 D11.3 external-result slice)", () => {
  assert.ok(
    existsSync(
      fileURLToPath(
        new URL(
          "../packages/db/src/repository/externalResultOutboxRepo.ts",
          import.meta.url,
        ),
      ),
    ),
    "externalResultOutboxRepo must exist — the alternation extension names shipped files",
  );
  for (const ruleName of [
    "CANDIDATE_RUNTIME_ROSTER_ISOLATION",
    "ATTEMPT_LEASE_ROSTER_ISOLATION",
    "ACCOUNT_ROUTES_ROSTER_ISOLATION",
  ]) {
    const entry = rule(ruleName);
    assert.equal(
      flags(
        entry,
        'import { enqueueDue } from "@exam/db/repository/externalResultOutboxRepo";',
      ),
      true,
      `${ruleName} must flag the external-result outbox repository import`,
    );
    assert.equal(
      flags(
        entry,
        'import { createAttemptRepo } from "@exam/db/repository/attemptRepo";',
      ),
      false,
      `${ruleName} must keep non-admission repository imports green`,
    );
  }
});

test("candidate-runtime: external-result mechanism imports are rejected (ADR-031 D11.3)", () => {
  const entry = rule("CANDIDATE_RUNTIME_ROSTER_ISOLATION");
  assert.equal(
    flags(
      entry,
      'import { signExamResultToken } from "@exam/auth/externalResultSignature";',
    ),
    true,
    "the @exam/auth external-result signature subpath must be flagged",
  );
  assert.equal(
    flags(
      entry,
      'import { buildExternalResultProjection } from "../lib/externalResult/externalResultProjection.js";',
    ),
    true,
    "lib/externalResult imports must be flagged",
  );
  assert.equal(
    flags(entry, 'import { hashToken } from "@exam/auth/tokens";'),
    false,
    "non-signature @exam/auth subpaths stay importable",
  );
  assert.equal(
    flags(
      entry,
      'import { verifyLaunchGrantToken } from "@exam/auth/launchGrant";',
    ),
    true,
    "the pre-existing LaunchGrant ban stays in force",
  );
});

test("external-result: admission repositories and candidate-runtime modules are rejected (ADR-031 D11.3)", () => {
  const entry = rule("EXTERNAL_RESULT_ISOLATION");
  assert.deepEqual(
    [...entry.roots],
    [
      "apps/api/src/lib/externalResult",
      "apps/api/src/plugins/externalResultLoop.ts",
      "apps/api/src/routes/integrationResults.ts",
    ],
  );
  for (const repo of [
    "admissionSessionRepo",
    "admissionCredentialRepo",
    "admissionRecoveryRepo",
    "examRosterRepo",
    "candidateBindingRepo",
    "externalIssuerRepo",
    "externalIdentityBindingRepo",
    "externalExamBindingRepo",
    "launchGrantRepo",
  ]) {
    assert.equal(
      flags(entry, `import { repo } from "@exam/db/repository/${repo}";`),
      true,
      `the admission repository ${repo} must be flagged`,
    );
  }
  assert.equal(
    flags(
      entry,
      'import { toCandidateAttemptResponse } from "../routes/attempts.shared.js";',
    ),
    true,
    "candidate-runtime route modules must be flagged",
  );
  assert.equal(
    flags(entry, 'import { orchestrator } from "../orchestrators/x.js";'),
    true,
    "orchestrators must be flagged",
  );
  assert.equal(
    flags(
      entry,
      'import type { CandidateActor } from "../types/candidateActor.js";',
    ),
    true,
    "the CandidateActor type module must be flagged",
  );
  assert.equal(
    flags(
      entry,
      'import { examSessionPolicy } from "../lib/examSessionPolicy.js";',
    ),
    true,
    "the exam session policy module must be flagged",
  );
  assert.equal(
    flags(
      entry,
      'import { attemptLeaseCookieName } from "../lib/attemptLease.js";',
    ),
    true,
    "the attempt-lease module must be flagged",
  );
  // The module's OWN repositories and its read-only exam-fact face stay green:
  // the alternation deliberately excludes externalResultOutboxRepo, the
  // external-result query repository is not an admission repository, and
  // resolveCandidateResultVisibility is the shared visibility authority
  // (EXSEM-018), not a candidate-runtime module.
  assert.equal(
    flags(
      entry,
      'import { createExternalResultOutboxRepo } from "@exam/db/repository/externalResultOutboxRepo";',
    ),
    false,
    "the outbox repository is external-result's own write face",
  );
  assert.equal(
    flags(
      entry,
      'import { createExternalResultQueryRepo } from "@exam/db/repository/externalResultQueryRepo";',
    ),
    false,
    "the query repository is external-result's own read face",
  );
  assert.equal(
    flags(
      entry,
      'import { resolveCandidateResultVisibility } from "@exam/exam-engine";',
    ),
    false,
    "the shared visibility authority stays importable",
  );
});

test("account routes: the pull surface is file-allowlisted (ADR-031 D11.3)", () => {
  const entry = rule("ACCOUNT_ROUTES_ROSTER_ISOLATION");
  assert.equal(
    entry.allow.includes("apps/api/src/routes/integrationResults.ts"),
    true,
    "integrationResults.ts is an explicit roster-internals importer owner (its own query repository)",
  );
  assert.equal(
    entry.allow.includes("apps/api/src/routes/integration"),
    false,
    "allow is file-exact, never a directory",
  );
});

test("signature verification funnel: signExternalResult( is file-allowlisted per pattern (ADR-031 D11.3)", () => {
  const entry = rule("SIGNATURE_VERIFICATION_FUNNEL");
  assert.deepEqual([...entry.roots], ["apps/api/src"]);
  assert.equal(
    flags(entry, "const jws = await signExternalResult("),
    true,
    "the member-call anchor must be flagged outside the allowlist",
  );
  assert.equal(
    flags(entry, "const token = signExamResultToken(input);"),
    false,
    "the @exam/auth mechanism name deliberately avoids the anchor",
  );
  // The allow lives on the pattern: owner plus the delivery loop,
  // file-exact, never a directory.
  const signAllow = patternAllowOf(entry, "await signExternalResult(");
  assert.ok(signAllow, "the sign pattern carries its own allow");
  assert.ok(
    signAllow.includes("apps/api/src/lib/externalResult/webhookJws.ts"),
    "the funnel owner is file-allowlisted",
  );
  assert.ok(
    signAllow.includes("apps/api/src/plugins/externalResultLoop.ts"),
    "the delivery-loop caller is file-allowlisted",
  );
  assert.ok(
    !signAllow.includes("apps/api/src/lib/externalResult"),
    "allow is file-exact, never a directory",
  );
  // Per-pattern exemption, pinned through the real evaluation semantics:
  // the verification mechanism's files must NOT be exempt from the sign
  // anchor.
  assert.deepEqual(
    moduleBoundaryFileViolations(
      entry,
      "apps/api/src/lib/federation/launchGrantVerifier.ts",
      "const j = signExternalResult({});",
    ).length,
    1,
    "the verify owner is still scanned for the sign anchor",
  );
  assert.deepEqual(
    moduleBoundaryFileViolations(
      entry,
      "apps/api/src/routes/federation.ts",
      "const j = signExternalResult({});",
    ).length,
    1,
    "the federated launch route is still scanned for the sign anchor",
  );
  assert.deepEqual(
    moduleBoundaryFileViolations(
      entry,
      "apps/api/src/plugins/externalResultLoop.ts",
      "const j = signExternalResult({});",
    ),
    [],
    "the legal sign caller stays exempt",
  );
});
