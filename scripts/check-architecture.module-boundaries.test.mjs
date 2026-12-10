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
