import type postgres from "postgres";
import type { FixtureLifecycle } from "./fixtureLifecycle.js";

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function trackCall<T>(
  lifecycle: FixtureLifecycle,
  kind: string,
  fn: () => T,
): T {
  // Admission happens BEFORE dispatch: a query from a stale generation or
  // after quiescence is rejected instead of starting a late write.
  const token = lifecycle.openWork(kind);
  let result: T;
  try {
    result = fn();
  } catch (err) {
    token.release();
    throw err;
  }
  if (isPromiseLike(result)) {
    Promise.resolve(result).then(
      () => token.release(),
      () => token.release(),
    );
  } else {
    token.release();
  }
  return result;
}

/**
 * Wraps a postgres.js client so every query dispatch / transaction is tracked
 * by the fixture lifecycle:
 * - tagged-template calls and `unsafe(...)` register "db-query" work;
 * - `begin(...)` holds one "db-transaction" token for the whole transaction
 *   (including COMMIT/ROLLBACK settlement), so destructive cleanup cannot
 *   proceed while a transaction is still open or settling.
 *
 * The underlying driver object and all non-query properties/methods are
 * forwarded to the real client unchanged (no connection or protocol change).
 */
export function wrapSqlClientForLifecycle(
  sql: postgres.Sql,
  lifecycle: FixtureLifecycle,
): postgres.Sql {
  return new Proxy(sql, {
    apply(target, thisArg, argArray) {
      return trackCall(lifecycle, "db-query", () =>
        Reflect.apply(target, thisArg, argArray),
      );
    },
    get(target, prop) {
      if (prop === "unsafe") {
        return (...args: unknown[]) =>
          trackCall(lifecycle, "db-query", () =>
            (target.unsafe as unknown as (...a: unknown[]) => unknown)(...args),
          );
      }
      if (prop === "begin") {
        return (...args: unknown[]) => {
          const token = lifecycle.openWork("db-transaction");
          return lifecycle.runWithToken(token, () =>
            (target.begin as unknown as (...a: unknown[]) => unknown)(...args),
          );
        };
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value === "function") {
        return value.bind(target);
      }
      return value;
    },
  });
}
