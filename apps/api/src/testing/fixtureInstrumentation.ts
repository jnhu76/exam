/**
 * Counters and optional trace output for fixture preparation steps.
 *
 * Counters observe the ACTUAL harness calls (CREATE SCHEMA, migrate, seed,
 * reset, DROP) so tests can prove that repeated buildTestApp calls against a
 * prepared schema do not re-run migration or seeding. They are process-local
 * and reset explicitly by tests.
 */
export type FixturePreparationStep =
  | "createSchema"
  | "migrate"
  | "seed"
  | "resetPostgres"
  | "dropSchema";

export interface FixturePreparationCounters {
  createSchema: number;
  migrate: number;
  seed: number;
  resetPostgres: number;
  dropSchema: number;
}

const counters: FixturePreparationCounters = {
  createSchema: 0,
  migrate: 0,
  seed: 0,
  resetPostgres: 0,
  dropSchema: 0,
};

export function recordFixturePreparationStep(
  step: FixturePreparationStep,
  amount = 1,
): void {
  counters[step] += amount;
}

export function getFixturePreparationCounters(): FixturePreparationCounters {
  return { ...counters };
}

export function resetFixturePreparationCounters(): void {
  counters.createSchema = 0;
  counters.migrate = 0;
  counters.seed = 0;
  counters.resetPostgres = 0;
  counters.dropSchema = 0;
}

/** Emit a structured fixture trace line when TEST_FIXTURE_TRACE=1. */
export function traceFixtureEvent(event: Record<string, unknown>): void {
  if (process.env.TEST_FIXTURE_TRACE !== "1") return;
  process.stderr.write(
    `[fixture-trace] ${JSON.stringify({ pid: process.pid, ...event })}\n`,
  );
}
