#!/usr/bin/env node
/**
 * AUX deadline-drain — 考生 PREP + 心跳保活（#678；RESEARCH ONLY）。
 *
 * 在 driver 容器内运行：每考生独一源 IP（172.28.10.base+k）login → start(201)
 * → take → save:1(true)；随后每 40s 心跳保活（避免 scanner 在截止前把 idle
 * attempt 标 disrupted 改变被测路径；HEARTBEAT_TIMEOUT 默认 60s），直到
 * 截止后 +8s 停止。PREP 任一失败 → exit 3（loud）。
 *
 * 用法（容器内）：
 *   node aux-prep.mjs --candidates=/evidence/.../candidates.json \
 *     --exam-id=<id> --deadline-epoch=<ms> --out-dir=/tmp/run/<id> \
 *     [--source-base=10] [--timeout-ms=60000]
 */
import http from "node:http";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const A = Object.fromEntries(
  process.argv.slice(2).map((x) => (/^--([^=]+)=(.*)$/.exec(x)?.slice(1, 3) ?? [x.slice(2), "true"])),
);
const CANDS = JSON.parse(readFileSync(A.candidates, "utf8"));
const EXAM_ID = A["exam-id"];
const DEADLINE = Number(A["deadline-epoch"]);
const SOURCE_BASE = Number(A["source-base"] ?? 10);
const TIMEOUT_MS = Number(A["timeout-ms"] ?? 60_000);
const OUT_DIR = A["out-dir"];
const ORIGIN = A.origin ?? "http://127.0.0.1:8080";
const NGINX_ADDR = A["nginx-addr"] ?? "172.28.10.2:80";
const PASSWORD = process.env.CANDIDATE_PASSWORD;
if (!PASSWORD) { console.error("[aux-prep] FATAL: CANDIDATE_PASSWORD env not set"); process.exit(2); }
if (!EXAM_ID || !DEADLINE || !OUT_DIR) { console.error("[aux-prep] FATAL: --exam-id/--deadline-epoch/--out-dir required"); process.exit(2); }
mkdirSync(OUT_DIR, { recursive: true });

const t0 = performance.now();
const now = () => performance.now() - t0;
const iso = () => new Date().toISOString();
function request(agent, { method, path, body, cookie }) {
  return new Promise((resolve) => {
    const startedAt = now();
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    let settled = false;
    const finish = (r) => { if (!settled) { settled = true; resolve(r); } };
    const colon = NGINX_ADDR.indexOf(":");
    const req = http.request({
      host: NGINX_ADDR.slice(0, colon), port: Number(NGINX_ADDR.slice(colon + 1)),
      path, method, agent,
      headers: {
        host: new URL(ORIGIN).host, origin: ORIGIN, accept: "application/json",
        ...(payload === null ? {} : { "content-type": "application/json", "content-length": payload.length }),
        ...(cookie ? { cookie: `auth-token=${cookie}` } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => finish({
        status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"),
        headers: res.headers, latencyMs: now() - startedAt,
      }));
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error("client-timeout")));
    req.on("error", (err) => finish({ status: 0, body: "", headers: {}, latencyMs: now() - startedAt, errorClass: err.message }));
    if (payload !== null) req.write(payload);
    req.end();
  });
}
function emit(rec) { appendFileSync(join(OUT_DIR, "samples.jsonl"), JSON.stringify(rec) + "\n"); }

const sessions = [];
const failures = [];
async function prep(entry, idx) {
  const s = { username: entry.username, candidateId: entry.candidateId, idx };
  s.agent = new http.Agent({ keepAlive: true, maxSockets: 2, localAddress: `172.28.10.${SOURCE_BASE + idx}` });
  sessions.push(s);
  let res = await request(s.agent, { method: "POST", path: "/api/auth/login", body: { username: s.username, password: PASSWORD } });
  let ok = res.status === 200;
  if (ok) {
    const tok = (res.headers["set-cookie"] ?? []).find((c) => /^auth-token=/.test(c));
    s.cookie = tok ? /auth-token=([^;]+)/.exec(tok)[1] : null;
    ok = !!s.cookie;
  }
  emit({ phase: "prep", actor: s.username, kind: "login", status: res.status, latencyMs: Math.round(res.latencyMs), verified: ok });
  if (!ok) throw new Error(`login failed (${res.status})`);
  res = await request(s.agent, { method: "POST", path: `/api/attempts/${EXAM_ID}/start`, body: undefined, cookie: s.cookie });
  ok = res.status === 201;
  if (ok) { try { s.attemptId = JSON.parse(res.body).id; } catch { ok = false; } }
  emit({ phase: "prep", actor: s.username, kind: "start", status: res.status, latencyMs: Math.round(res.latencyMs), verified: ok });
  if (!ok) throw new Error(`start failed (${res.status})`);
  res = await request(s.agent, { method: "GET", path: `/api/candidate/attempts/${s.attemptId}/take`, cookie: s.cookie });
  ok = res.status === 200;
  if (ok) { try { s.questionId = JSON.parse(res.body).questions?.[0]?.id ?? null; ok = !!s.questionId; } catch { ok = false; } }
  emit({ phase: "prep", actor: s.username, kind: "take", status: res.status, latencyMs: Math.round(res.latencyMs), verified: ok });
  if (!ok) throw new Error(`take failed (${res.status})`);
  res = await request(s.agent, {
    method: "POST", path: `/api/attempts/${s.attemptId}/answers/${s.questionId}`, cookie: s.cookie,
    body: { attemptId: s.attemptId, questionId: s.questionId, answer: true, clientSeq: 1, clientSavedAt: iso(), baseVersion: 0 },
  });
  ok = false;
  try { const b = JSON.parse(res.body); ok = res.status === 200 && b.accepted === true; } catch { ok = false; }
  emit({ phase: "prep", actor: s.username, kind: "save:1", status: res.status, latencyMs: Math.round(res.latencyMs), verified: ok });
  if (!ok) throw new Error(`save:1 failed (${res.status})`);
}

// PREP 闭式并发 5（夹具准备，非测量）
let cursor = 0;
async function worker() {
  while (cursor < CANDS.length) {
    const idx = cursor++;
    try { await prep(CANDS[idx], idx); }
    catch (err) { failures.push({ actor: CANDS[idx].username, error: String(err.message ?? err).slice(0, 200) }); }
  }
}
await Promise.all(Array.from({ length: 5 }, () => worker()));
if (failures.length > 0) {
  writeFileSync(join(OUT_DIR, "aux-prep.json"), JSON.stringify({ failed: true, failures }, null, 2) + "\n");
  process.exit(3);
}
console.log(`[aux-prep] prep ok=${sessions.length}/${CANDS.length}; heartbeats every 40s until deadline+8s`);

// 心跳保活至截止+8s（每轮全员一次，40s 周期 < 60s HEARTBEAT_TIMEOUT）
let hbCount = 0;
const hbTimer = setInterval(async () => {
  if (Date.now() >= DEADLINE + 8000) { clearInterval(hbTimer); return; }
  for (const s of sessions) {
    const res = await request(s.agent, { method: "POST", path: `/api/attempts/${s.attemptId}/heartbeat`, cookie: s.cookie });
    hbCount += 1;
    if (res.status !== 200) emit({ phase: "keepalive", actor: s.username, kind: "heartbeat", status: res.status, verified: false });
  }
}, 40_000);
hbTimer.unref?.();

// 等到截止+10s 再收尾（心跳窗口覆盖截止时刻）
const waitMs = Math.max(0, DEADLINE + 10_000 - Date.now());
await new Promise((r) => setTimeout(r, waitMs));
for (const s of sessions) s.agent?.destroy();
writeFileSync(join(OUT_DIR, "aux-prep.json"), JSON.stringify({
  failed: false, prepared: sessions.length, heartbeatsSent: hbCount,
  deadlineEpochMs: DEADLINE, finishedAt: new Date().toISOString(),
}, null, 2) + "\n");
console.log(`[aux-prep] done: prepared=${sessions.length} heartbeats=${hbCount}`);
process.exit(0);
