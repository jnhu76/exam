#!/usr/bin/env bash
# Drop all test_* schemas from the test database.
# Safety: NEVER drops public, drizzle, pg_catalog, or information_schema.
# Usage:
#   bash scripts/db/drop-test-schemas.sh
#   TEST_DATABASE_URL="postgresql://..." bash scripts/db/drop-test-schemas.sh
#
# Since #1119 R3 this script is a THIN PROJECTION: every decision — target
# resolution (name-safety), connected-identity guard, run-lease exclusion
# against live worker-database runs, the lifecycle-lock critical section,
# the active-backend veto, bounded statement timeouts, and the drops
# themselves — is owned by the single cleanup authority in
# packages/db/src/testDbCleanup.ts, projected through testDbCleanupCli.ts.
# The shell owns no URL grammar, no guard copy, and no SQL.
#
# Exit codes (from the CLI):
#   0  success (including "nothing to drop")
#   2  REFUSED — unauthorized target, active run lease, or active backends
#      (nothing was changed)
#   1  failure (e.g. a failed or timed-out DROP) — fail closed

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# Direct tsx invocation (NOT `pnpm exec`): pnpm's run wrapper launders the
# child's exit code (a CLI exit 2 becomes pnpm's own 1), and the refusal /
# failure split below IS the contract. tsx and the file's imports resolve
# from @exam/db's own node_modules.
exec "$repo_root/packages/db/node_modules/.bin/tsx" \
  "$repo_root/packages/db/src/testDbCleanupCli.ts"
