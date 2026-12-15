import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODULE_BOUNDARY_RULES } from "../config/architecture-policy.mjs";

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
// (EXTERNAL_RESULT_ISOLATION and the funnel's signExternalResult half) ships
// later and gets its witnesses with it.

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

test("signature verification funnel: verifyLaunchGrant( is file-allowlisted (ADR-031 D11.3)", () => {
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
  assert.equal(
    entry.allow.includes("apps/api/src/lib/federation/launchGrantVerifier.ts"),
    true,
    "the funnel owner is file-allowlisted",
  );
  assert.equal(
    entry.allow.includes("apps/api/src/routes/federation.ts"),
    true,
    "the federated launch caller is file-allowlisted",
  );
  assert.equal(
    entry.allow.includes("apps/api/src/lib/federation"),
    false,
    "allow is file-exact, never a directory",
  );
});
