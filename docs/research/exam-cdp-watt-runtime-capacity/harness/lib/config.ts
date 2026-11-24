/**
 * #678 capacity baseline campaign — shared harness config (RESEARCH ONLY).
 *
 * Rebuilt for the 678 baseline worktree (branch research/678-capacity-baseline,
 * master 775a8c67): the original #900/#1021 `config.ts` held literal synthetic
 * credential constants and was intentionally excluded from the archive
 * (README.md ②). This reconstruction follows the only archived env-fallback
 * precedent (`evidence/S2-TIMING/s2-live.mjs:42-44`): env var first, synthetic
 * literal default second.
 *
 * Credential discipline (README.md 敏感内容纪律): every constant below is a
 * SYNTHETIC credential that only exists inside the name-guarded, per-run
 * rebuilt research database (`exam_550*`, harness/lib/db.ts assertRunDb) —
 * never a production/dev credential. `ADMIN` reuses the canonical seed admin
 * already public in the repo (`packages/db/src/seed.ts:44`,
 * `docs/archive/dev/demo-seed-test-guide.md`). Synthetic passwords satisfy the
 * repo password policy (`packages/contracts/src/passwordPolicy.ts:14`,
 * minLength 8). Never log or archive these values.
 */
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
// harness/lib → harness → <研究目录> → research → docs → worktree root.
export const REPO_ROOT = join(THIS_DIR, "..", "..", "..", "..", "..");
export const LOGS_DIR = join(THIS_DIR, "..", "logs");
export const FIXTURES_DIR = join(THIS_DIR, "..", "..", "evidence", "fixtures");

// ── Research database (name-guarded; see harness/lib/db.ts assertRunDb) ────
export const RUN_DB = process.env.CAPACITY_DB ?? "exam_550_e2e";
export const RUN_DB_URL =
  process.env.CAPACITY_DB_URL ??
  `postgres://exam:exam@127.0.0.1:5432/${RUN_DB}`;
export const MAINT_URL =
  process.env.CAPACITY_MAINT_URL ?? "postgres://exam:exam@127.0.0.1:5432/postgres";

// ── Endpoints (must match topology.sh:27-37 defaults) ──────────────────────
export const API_PORT = Number(process.env.CAPACITY_API_PORT ?? 3300);
export const NGINX_PORT = Number(process.env.CAPACITY_NGINX_PORT ?? 8080);
export const API_BASE_URL = `http://127.0.0.1:${API_PORT}`;
export const PUBLIC_ORIGIN =
  process.env.CAPACITY_PUBLIC_ORIGIN ?? `http://127.0.0.1:${NGINX_PORT}`;
export const CAP_NET_SUBNET = "172.28.10.0/24";

// ── Synthetic fixture credentials (env-overridable, research DB only) ──────
// Extractor contract: evidence/driver/run.sh:99-101 (sed) and
// evidence/S2-TIMING/s2-live.mjs:42-44 (regex) fall back to scanning this
// file for the identifier followed by a space-equals-space quoted literal
// when the env var is unset. The destructuring defaults below ARE the env
// fallback AND the scanned lines — do not write that identifier+literal
// pattern anywhere else in this file (comments included), or the extractors
// would capture the wrong text.
const { CANDIDATE_PASSWORD = "cap678-candidate" } = process.env;
export { CANDIDATE_PASSWORD };

const { PROCTOR_PASSWORD = "cap678-proctor" } = process.env;
export { PROCTOR_PASSWORD };

// Canonical seed admin (repo-public value; see packages/db/src/seed.ts:44).
export const ADMIN = { username: "admin", password: "admin123" };

// R3: fresh JWT secret per API start (topology.sh uses `openssl rand -hex 32`).
export function jwtSecret(): string {
  return randomBytes(32).toString("hex");
}

// ── CLI args (--key=value pairs; `--flag` records "true") ──────────────────
export function args(): Record<string, string> {
  return Object.fromEntries(
    process.argv.slice(2).map(
      (a) =>
        /^--([^=]+)=(.*)$/.exec(a)?.slice(1, 3) ?? [a.slice(2), "true"] as [
          string,
          string,
        ],
    ),
  );
}
