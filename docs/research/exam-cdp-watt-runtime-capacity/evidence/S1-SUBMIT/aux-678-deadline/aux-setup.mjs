/**
 * AUX deadline-drain 观测 — 考试夹具装配（#678；RESEARCH ONLY）。
 *
 * 在 name-guard 研究库上新建一场 closeAt=T+OFFSET 的 timed_window 考试，
 * 并把 30 名现有合成考生（cap678b-*，本轮 R1 后未被任何 run 消耗）直插
 * enroll 到该考试。考生 PREP/心跳由 aux-prep.mjs（driver 容器内）执行。
 * 唯一目的：给「截止至应收卷集合清空」观察终点一个可控截止时刻。
 * 不做任何测量采样——采样是 aux-watch.sh 的 DB 轮询。
 *
 * 用法（host，cwd 任意）：
 *   pnpm -C <worktree> --filter @exam/db exec tsx aux-setup.mjs \
 *     --run-dir=<abs> [--n=30] [--close-offset-ms=150000]
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createDatabase } from "../../../../../../packages/db/src/database.js";
import { ADMIN, API_BASE_URL, PUBLIC_ORIGIN, RUN_DB_URL, args } from "../../../harness/lib/config.js";

const A = Object.fromEntries(
  process.argv.slice(2).map((x) => (/^--([^=]+)=(.*)$/.exec(x)?.slice(1, 3) ?? [x.slice(2), "true"])),
);
const RUN_DIR = A["run-dir"];
if (!RUN_DIR) throw new Error("--run-dir=<abs> required");
const N = Number(A.n ?? 30);
const CLOSE_OFFSET_MS = Number(A["close-offset-ms"] ?? 150_000);

const BASE = A.api ?? API_BASE_URL;
const ORIGIN = A.origin ?? PUBLIC_ORIGIN;
async function api(method, path, body, cookie) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      origin: ORIGIN,
      ...(cookie ? { cookie: `auth-token=${cookie}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* raw */ }
  return { status: res.status, body: text, parsed, headers: res.headers };
}
function expect(what, res, ...ok) {
  if (!ok.includes(res.status)) throw new Error(`${what}: ${res.status} ${res.body.slice(0, 300)}`);
}

// admin login（canonical seed 凭据，仓库公开值）
const login = await api("POST", "/api/auth/login", { username: ADMIN.username, password: ADMIN.password });
expect("admin login", login, 200);
const cookie = (login.headers.getSetCookie?.() ?? []).find((c) => /^auth-token=/.test(c))?.split(";")[0]?.replace("auth-token=", "");
if (!cookie) throw new Error("no auth-token cookie from admin login");

// course + 12 题（同 seed 蓝图形态）
const course = await api("POST", "/api/courses", {
  name: `cap678aux-${Date.now()}`,
  code: `cap678aux-${Date.now()}`,
  description: "",
}, cookie);
expect("course", course, 201);
const courseId = course.parsed.id;
const questionIds = [];
for (let i = 0; i < 12; i++) {
  const q = await api("POST", "/api/questions", {
    courseId, type: "true_false", content: `AUX-Q${i}`, standardAnswer: i % 2 === 0, score: 10,
  }, cookie);
  expect(`question#${i}`, q, 201);
  questionIds.push(q.parsed.id);
}

// 考试：timed_window，closeAt = now + OFFSET（deadline scanner 的被测触发）
const closeAt = Date.now() + CLOSE_OFFSET_MS;
const exam = await api("POST", "/api/exams", {
  title: "cap678 aux deadline drain",
  description: "",
  courseId,
  timingMode: "timed_window",
  durationMinutes: 90,
  openAt: new Date(Date.now() - 3_600_000).toISOString(),
  closeAt: new Date(closeAt).toISOString(),
  passingScore: 60,
  totalScore: 120,
  questionSelectionMode: "manual",
  questionIds,
  resultPublicationMode: "immediate",
  controlFlags: {
    shuffleQuestions: false, shuffleOptions: false, detectTabSwitch: false,
    disableCopyPaste: false, requireQueue: false, showResultImmediately: true,
  },
  retakePolicy: "unlimited",
  scoreStrategy: "highest",
  maxAttempts: 1,
  interruptionTimePolicy: "strict",
}, cookie);
expect("exam", exam, 201);
const examId = exam.parsed.id;
// 发布（seed createPublishedExam 同 seam）：draft 态的 timed_window 考试
// start 会 409（首次 aux 观测即因此全量 start 失败，FAILED 记录保留）。
const pub = await api("POST", `/api/exams/${examId}/publish`, {}, cookie);
expect("publish", pub, 200);

// enroll N 名现有 cap678b 考生（本轮 R1 后未被消耗；DB 直插与 seed 同 seam）
const conn = await createDatabase(RUN_DB_URL);
const dbCheck = await conn.sql.unsafe(`SELECT current_database() AS db`);
console.log(`[aux-setup] connected to ${dbCheck[0].db}`);
const orgRows = await conn.sql.unsafe(`SELECT id::text AS id FROM organizations ORDER BY created_at LIMIT 1`);
const orgId = orgRows[0].id;
const pool = await conn.sql.unsafe(
  `SELECT cp.id::text AS candidate_id, u.username FROM users u
   JOIN candidate_profiles cp ON cp.user_id = u.id
   WHERE u.username LIKE 'cap678b-%'
   ORDER BY u.username LIMIT $1`, [N]);
if (pool.length < N) throw new Error(`only ${pool.length} cap678b candidates available (need ${N})`);
const nowIso = new Date().toISOString();
// 直插 exam_enrollments（列名与 seedCandidates 同表同列；unsafe() 位置参数
// 不做类型序列化，时间一律传 ISO 字符串）
for (const row of pool) {
  await conn.sql.unsafe(
    `INSERT INTO exam_enrollments (id, organization_id, exam_id, candidate_id, status, attempt_count, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'assigned', 0, $5, $5)`,
    [randomUUID(), orgId, examId, row.candidate_id, nowIso],
  );
}
await conn.sql.end();

mkdirSync(RUN_DIR, { recursive: true });
writeFileSync(join(RUN_DIR, "candidates.json"), JSON.stringify(
  pool.map((r) => ({ username: r.username, candidateId: r.candidate_id })), null, 1) + "\n");
writeFileSync(join(RUN_DIR, "aux-exam.json"), JSON.stringify({
  examId, courseId, closeAtEpochMs: closeAt, enrolled: pool.length,
  orgId, questionCount: questionIds.length,
}, null, 2) + "\n");
console.log(`[aux-setup] exam=${examId} closeAt=${new Date(closeAt).toISOString()} enrolled=${pool.length}`);
