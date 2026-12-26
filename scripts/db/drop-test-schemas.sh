#!/usr/bin/env bash
# Drop all test_* schemas from the test database.
# Safety: NEVER drops public, drizzle, pg_catalog, or information_schema.
# Usage:
#   bash scripts/db/drop-test-schemas.sh
#   TEST_DATABASE_URL="postgresql://..." bash scripts/db/drop-test-schemas.sh
#
# Target authority: the test database target is resolved by the canonical
# resolver (packages/db/src/databaseUrl.ts::resolveTestBranchUrl) through its
# executable projection (src/testDatabaseUrlCli.ts). Precedence:
#   TEST_DATABASE_URL > TEST_DB_URL (legacy) > constructed exam_test from
#   DB_HOST_PORT. DATABASE_URL is never consulted for the test target (#733 R6).
#
# DB guard: this script is DESTRUCTIVE (schema drops). Target authority and
# safety are independent layers: after connecting, it re-checks the ACTUAL
# database via current_database() and refuses to run against anything but a
# test database (exam_test / exam_test_w* worker databases) — pointing it at
# `exam` (dev) or `exam_e2e` (E2E) is an error.
#
# Active-resource guard (#1119 T1, TA-06/TA-07): the destructive DO block
# refuses to drop while ANY other backend is still connected to the target
# database — an active file-schema test run (its pooled connections carry
# the per-schema search_path), an inspection session, or a stray client must
# not have its schemas destroyed underneath it. The check and the drops run
# in ONE database snapshot, so there is no check-to-drop window. Every psql
# statement runs under a bounded statement_timeout: a blocked DROP (e.g. a
# foreign lock or prepared transaction) fails LOUD within the budget instead
# of hanging the script.

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# Canonical TEST_DATABASE_TARGET projection — no shell-local URL grammar.
# A non-zero seam exit stops here under set -e, before any psql call.
DB_URL="$(cd "$repo_root" && pnpm --filter @exam/db exec tsx src/testDatabaseUrlCli.ts)"

# Bounded statements everywhere: a lock held by a foreign backend or a
# prepared transaction must fail loud within the budget, never hang the
# script (the pre-fix shape blocked indefinitely with no diagnostics).
export PGOPTIONS="-c statement_timeout=30000"

CURRENT_DB="$(psql "$DB_URL" -v ON_ERROR_STOP=1 -t -A -c 'SELECT current_database();' | tr -d '[:space:]')"
case "${CURRENT_DB}" in
  exam_test|exam_test_w*)
    ;;
  *)
    echo "FAIL: refusing to drop schemas in database '${CURRENT_DB}' —" >&2
    echo "      this script may only run against a test database (exam_test)." >&2
    exit 2
    ;;
esac
echo "Guard OK: current database is '${CURRENT_DB}' (test database)."

echo "Listing test_* schemas before drop:"
psql "$DB_URL" -t -A -v ON_ERROR_STOP=1 <<'SQL'
  SELECT schema_name
  FROM information_schema.schemata
  WHERE schema_name LIKE 'test\_%'
  ORDER BY schema_name;
SQL

COUNT=$(psql "$DB_URL" -t -A -v ON_ERROR_STOP=1 <<'SQL'
  SELECT count(*)
  FROM information_schema.schemata
  WHERE schema_name LIKE 'test\_%';
SQL
)

if [ "$COUNT" -eq 0 ]; then
  echo "No test_* schemas found."
  exit 0
fi

echo ""
echo "Dropping ${COUNT} test_* schema(s)..."
psql "$DB_URL" -v ON_ERROR_STOP=1 <<'SQL'
  DO $$
  DECLARE
    rec RECORD;
    active_backends text;
  BEGIN
    -- TA-07 (#1119 T1): prove ownership AND quiescence inside the SAME
    -- snapshot that drops. Any backend other than this session connected to
    -- the target database vetoes the whole batch — an active file-schema
    -- test run's pooled connections, an inspection session, or a stray
    -- client must not lose its schemas underneath it. pid/datname are
    -- visible in pg_stat_activity to every role, so a restricted
    -- (non-superuser) caller cannot silently pass this guard.
    SELECT string_agg(DISTINCT pid::text, ', ')
      INTO active_backends
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND pid <> pg_backend_pid();
    IF active_backends IS NOT NULL THEN
      RAISE EXCEPTION
        'refusing to drop test_* schemas in %: active backend(s) still connected (pids: %) — a test run or inspection session may be live; close them and re-run',
        current_database(), active_backends;
    END IF;
    FOR rec IN
      SELECT schema_name
      FROM information_schema.schemata
      WHERE schema_name LIKE 'test\_%'
      ORDER BY schema_name
    LOOP
      EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', rec.schema_name);
      RAISE NOTICE 'Dropped schema: %', rec.schema_name;
    END LOOP;
  END $$;
SQL

echo ""
echo "Done. Remaining test_* schemas:"
psql "$DB_URL" -t -A -v ON_ERROR_STOP=1 <<'SQL'
  SELECT schema_name
  FROM information_schema.schemata
  WHERE schema_name LIKE 'test\_%'
  ORDER BY schema_name;
SQL

echo "All test schemas dropped."
