import { pathToFileURL } from "node:url";
import {
  CleanupRefusedError,
  dropTestSchemasWithGuard,
} from "./testDbCleanup.js";

/**
 * Shell-consumable projection of the guarded `test_*` schema sweep (#1119
 * R3). This is the ONLY destructive path behind
 * `scripts/db/drop-test-schemas.sh` — the shell owns no target resolution,
 * no identity guard, no lease, and no drop SQL; every fact is decided here
 * (see testDbCleanup.ts for the guard composition).
 *
 * Contract:
 *   - INPUT   : the already-supplied process env (no dotenv admission).
 *   - STDOUT  : a human-readable result summary (schema names, counts).
 *   - STDERR  : refusals and progress notes.
 *   - EXIT    : 0 on success (including "nothing to drop");
 *               2 on a REFUSAL (unauthorized target, active run lease,
 *               active backends — the sweep changed nothing);
 *               1 on any other failure (e.g. a failed DROP — fail closed,
 *               never reported as success).
 *
 * Usage (repo convention, from any cwd inside the workspace):
 *   pnpm --filter @exam/db exec tsx src/testDbCleanupCli.ts
 */

/** Minimal structural sink so tests can assert output without real streams. */
interface TextSink {
  write(chunk: string): unknown;
}

export async function runTestDbCleanupCli(
  env: NodeJS.ProcessEnv,
  out: TextSink,
  err: TextSink,
): Promise<number> {
  try {
    const outcome = await dropTestSchemasWithGuard(env);
    if (outcome.dropped === 0) {
      out.write(`No test_* schemas found in ${outcome.databaseName}.\n`);
      return 0;
    }
    for (const schemaName of outcome.droppedSchemas) {
      err.write(`Dropped schema: ${schemaName}\n`);
    }
    out.write(
      `Dropped ${outcome.dropped} test_* schema(s) from ${outcome.databaseName}.\n`,
    );
    return 0;
  } catch (error) {
    if (error instanceof CleanupRefusedError) {
      err.write(`REFUSED: ${error.message}\n`);
      return 2;
    }
    err.write(
      `testDbCleanupCli: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    return 1;
  }
}

const isMain = (): boolean => {
  try {
    return import.meta.url === pathToFileURL(process.argv[1] ?? "").href;
  } catch {
    return false;
  }
};

if (isMain()) {
  const exit = await runTestDbCleanupCli(
    process.env,
    process.stdout,
    process.stderr,
  );
  process.exit(exit);
}
