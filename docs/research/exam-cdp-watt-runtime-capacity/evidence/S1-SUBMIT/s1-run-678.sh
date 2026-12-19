#!/usr/bin/env bash
# S1-SUBMIT 单 run 编排 — #678 C2 基线重建（RESEARCH ONLY）。
#
# #900 原编排 s1-run.sh 未归档（README.md:38-39 ②，内嵌口令字面量仅研究机）；
# 本脚本按在档组件重建：s1-driver.mjs 相位契约（PREP/STEADY/HB/BURST/SETTLE）、
# arrival-p3-{20,200}.json、s1-oracle.ts、s1-pg-sampler.ts、s1-analyze.py 输入
# 清单（driver.json/samples.jsonl/api-*/pg-*/oracle.json/db-oracle.json/
# clock-offset.txt/s1-run-meta.json）。678 执行选择（登记 W5-registration.md
# §10）：arm=same 的 submitter = abField.examB（显式 B 场）；arm=cross =
# crossField 10×20；overlay 背景 cohort = abField.examA（显式 A 场，两臂与
# 交卷者永不同场）；proctorA→examB、proctorB→examA。
#
# 每 run 一条链（协议 §11 R1——每 run 之间完整重置）：
#   1. topology.sh reset：loud DROP/CREATE→migrate→canonical seed（620 合成
#      考生）→ fresh API → nginx → health；
#   2. driver 容器与源 IP 池在位检查（submitter N + bg 20 + proctor 2，
#      bg .210+ / proctor .230/.231 由本脚本幂等补齐——sources.sh 上限 200）；
#   3. clock-offset.txt（容器↔宿主墙钟差，analyzer 校正用）；
#   4. 背景启动 l1-api-sampler（API /proc + research 快照）与 s1-pg-sampler
#      （pg_stat_activity，独立连接不占 API 池）；
#   5. 生成 candidates.json（不含凭据）；
#   6. driver 容器内执行 s1-driver.mjs（凭据经 docker exec -e 注入不落盘）；
#   7. 停采样器 → db-oracle（psql 全局不变量）+ s1-oracle.ts（考生级权威）；
#   8. 归档 + s1-run-meta.json + cmd.sh。
#
# 用法（cwd 任意）：
#   s1-run-678.sh --run-id=S1-SUBMIT-678-same-overlay-r1 --arm=same --mode=overlay \
#                 [--n=200] [--bg-n=20] [--reset=1] [--pair=1]
set -euo pipefail

S1_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EVIDENCE="$(cd "$S1_DIR/.." && pwd)"
RESEARCH="$(cd "$EVIDENCE/.." && pwd)"
HARNESS="$RESEARCH/harness"
WORKTREE="$(cd "$RESEARCH/../../.." && pwd)"
MANIFEST="$EVIDENCE/fixtures/seed-manifest.json"
CONFIG_TS="$HARNESS/lib/config.ts"
CONTAINER="exam-cap-driver"
RUN_DB="exam_550_e2e"

log() { printf '[s1-run] %s\n' "$*"; }
die() { printf '[s1-run] FATAL: %s\n' "$*" >&2; exit 1; }

RUN_ID="" ARM="" MODE="" N="" BG_N="" RESET=1 PAIR=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --run-id=*) RUN_ID="${1#--run-id=}" ;;
    --arm=*) ARM="${1#--arm=}" ;;
    --mode=*) MODE="${1#--mode=}" ;;
    --n=*) N="${1#--n=}" ;;
    --bg-n=*) BG_N="${1#--bg-n=}" ;;
    --reset=*) RESET="${1#--reset=}" ;;
    --pair=*) PAIR="${1#--pair=}" ;;
    *) die "unknown arg: $1" ;;
  esac
  shift
done
[[ -n "$RUN_ID" && -n "$ARM" && -n "$MODE" && -n "$N" ]] || die "--run-id/--arm/--mode/--n required"
[[ "$ARM" == same || "$ARM" == cross ]] || die "arm must be same|cross"
[[ "$MODE" == pure || "$MODE" == overlay ]] || die "mode must be pure|overlay"
[[ "$RESET" == 0 || "$RESET" == 1 ]] || die "reset must be 0|1"
BG_N="${BG_N:-20}"

OUT_DIR="$S1_DIR/$RUN_ID"
mkdir -p "$OUT_DIR"
if [[ -f "$OUT_DIR/driver.json" && -f "$OUT_DIR/oracle.json" && ! -f "$OUT_DIR/FAILED.md" ]]; then
  log "skip: $OUT_DIR already complete"
  exit 0
fi

RC=0
mark_failed() {
  printf 'FAILED: %s\nrun dir kept per protocol R2\n' "$1" > "$OUT_DIR/FAILED.md"
}

if [[ "$RESET" == "1" ]]; then
  log "1/8 full R1 reset (topology.sh reset)"
  if ! bash "$HARNESS/topology.sh" reset >>"$OUT_DIR/topology-reset.log" 2>&1; then
    tail -20 "$OUT_DIR/topology-reset.log" >&2 || true
    mark_failed "topology reset failed"
    die "topology reset failed"
  fi
else
  curl -fsS -o /dev/null http://127.0.0.1:8080/api/health || { mark_failed "nginx unhealthy"; die "nginx ingress unhealthy"; }
  curl -fsS -o /dev/null http://127.0.0.1:3300/api/health || { mark_failed "api unhealthy"; die "API direct unhealthy"; }
fi

# 源 IP 池：submitter .10+k、bg .210+j、proctor .230/.231（s1-driver.mjs:73-75
# IP 规划）。sources.sh 只保证 .10..(.10+199)；bg/proctor 段在此幂等补齐。
docker inspect "$CONTAINER" >/dev/null 2>&1 || { mark_failed "driver container missing"; die "driver container missing (sources.sh up)"; }
log "2/8 source IP pool (submitters $N + bg $BG_N + proctors 2)"
for j in $(seq 0 $((BG_N - 1))); do
  docker run --rm --net "container:$CONTAINER" --cap-add NET_ADMIN alpine:3 \
    ip addr add "172.28.10.$((210 + j))/24" dev eth0 2>/dev/null || true
done
for p in 230 231; do
  docker run --rm --net "container:$CONTAINER" --cap-add NET_ADMIN alpine:3 \
    ip addr add "172.28.10.$p/24" dev eth0 2>/dev/null || true
done
IP_CNT="$(docker run --rm --net "container:$CONTAINER" alpine:3 ip -4 addr show dev eth0 2>/dev/null | grep -c 'inet ' || true)"
NEED=$((N + BG_N + 2 + 1))
[[ "$IP_CNT" -ge "$NEED" ]] || { mark_failed "source IP pool $IP_CNT < $NEED"; die "source IP pool too small"; }

API_PID="$(cat "$HARNESS/logs/api.pid")"
log "3/8 clock offset + samplers (API pid=$API_PID)"
HOST_MS="$(date +%s%3N)"
CONTAINER_MS="$(docker exec "$CONTAINER" node -e 'process.stdout.write(String(Date.now()))')"
printf 'host_ms=%s\ncontainer_ms=%s\n' "$HOST_MS" "$CONTAINER_MS" > "$OUT_DIR/clock-offset.txt"

READY_FILE="$OUT_DIR/.sampler-ready"
STOP_FILE="$OUT_DIR/.sampler-stop"
PG_READY="$OUT_DIR/.pg-ready"
PG_STOP="$OUT_DIR/.pg-stop"
rm -f "$READY_FILE" "$STOP_FILE" "$PG_READY" "$PG_STOP" \
      "$OUT_DIR/api-sampler.jsonl" "$OUT_DIR/api-summary.json" "$OUT_DIR/api-research-snapshots.jsonl" \
      "$OUT_DIR/pg-activity.jsonl" "$OUT_DIR/pg-sampler-summary.json"
MAX_SECONDS=900
nohup pnpm -C "$WORKTREE" --filter @exam/db exec tsx "$HARNESS/l1-api-sampler.ts" \
    --pid="$API_PID" --out-dir="$OUT_DIR" --ready-file="$READY_FILE" --stop-file="$STOP_FILE" \
    --interval-ms=250 --snapshot-every=4 --max-seconds="$MAX_SECONDS" \
    >>"$OUT_DIR/api-sampler.log" 2>&1 < /dev/null &
disown
nohup pnpm -C "$WORKTREE" --filter @exam/db exec tsx "$S1_DIR/s1-pg-sampler.ts" \
    --out-dir="$OUT_DIR" --ready-file="$PG_READY" --stop-file="$PG_STOP" \
    --interval-ms=250 --max-seconds="$MAX_SECONDS" \
    >>"$OUT_DIR/pg-sampler.log" 2>&1 < /dev/null &
disown
for _ in $(seq 1 90); do [[ -f "$READY_FILE" && -f "$PG_READY" ]] && break; sleep 0.5; done
[[ -f "$READY_FILE" && -f "$PG_READY" ]] || { mark_failed "samplers not ready"; die "samplers not ready in 45s"; }

log "4/8 candidates.json (arm=$ARM mode=$MODE n=$N bg=$BG_N)"
python3 - "$MANIFEST" "$RUN_DB" "$OUT_DIR" "$ARM" "$MODE" "$N" "$BG_N" <<'PYEOF'
import json, subprocess, sys
manifest, db, out, arm, mode, n, bg_n = (
    sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], int(sys.argv[6]), int(sys.argv[7]))
m = json.load(open(manifest))
ab, cross = m["abField"], m["crossField"]
exam_ids_cross = [e["examId"] for e in cross]
# arm=same：显式 B 场 200 人；arm=cross：10 场 × 20（idx→exam 按 20 人分块）
if arm == "same":
    ids = ab["examB"]["candidateIds"][:n]
    users = ab["examB"]["candidates"][:n]
    submitters = [{"idx": i, "username": users[i], "candidateId": ids[i],
                   "examId": ab["examB"]["examId"]} for i in range(n)]
else:
    per = 20
    flat = []
    for k, e in enumerate(cross):
        for j in range(per):
            flat.append({"idx": k * per + j, "username": e["candidates"][j],
                         "candidateId": e["candidateIds"][j], "examId": e["examId"]})
    submitters = flat[:n]
    if len(submitters) < n:
        sys.exit(f"FATAL: cross arm has only {len(submitters)} candidates < n={n}")
# 背景 cohort = 显式 A 场（两臂与交卷者永不同场；pilot-lock.md 口径的 678 执行选择）
bg = [{"idx": j, "username": ab["examA"]["candidates"][j], "candidateId": ab["examA"]["candidateIds"][j],
       "examId": ab["examA"]["examId"]} for j in range(bg_n)]
# proctor 用户名从研究库直查（口令经 env 注入，不落任何文件）
q = "SELECT username FROM users WHERE role = 'Proctor' ORDER BY created_at LIMIT 2;"
r = subprocess.run(["docker", "exec", "exam-dev-db-1", "psql", "-U", "exam", "-d", db, "-tAc", q],
                   capture_output=True, text=True, check=True)
procs = [x.strip() for x in r.stdout.splitlines() if x.strip()]
if len(procs) < 2:
    sys.exit(f"FATAL: only {len(procs)} proctors in research DB")
payload = {
    "arm": arm, "mode": mode,
    "examIdSame": ab["examB"]["examId"],
    "examIdsCross": exam_ids_cross,
    "submitters": submitters, "background": bg,
    "proctorA": {"username": procs[0], "pollExamId": ab["examB"]["examId"]},
    "proctorB": {"username": procs[1], "pollExamId": ab["examA"]["examId"]},
}
open(f"{out}/candidates.json", "w").write(json.dumps(payload, indent=1) + "\n")
print(f"[s1-run] candidates: submitters={len(submitters)} bg={len(bg)} "
      f"proctors={procs[0]}(→B)/{procs[1]}(→A)")
PYEOF

if [[ -z "${CANDIDATE_PASSWORD:-}" ]]; then
  CANDIDATE_PASSWORD="$(sed -n 's/.*CANDIDATE_PASSWORD = "\([^"]*\)".*/\1/p' "$CONFIG_TS" | head -1)"
fi
[[ -n "$CANDIDATE_PASSWORD" ]] || die "CANDIDATE_PASSWORD not resolvable"
if [[ "$MODE" == overlay && -z "${S1_PROCTOR_PASSWORD:-}" ]]; then
  S1_PROCTOR_PASSWORD="$(sed -n 's/.*PROCTOR_PASSWORD = "\([^"]*\)".*/\1/p' "$CONFIG_TS" | head -1)"
fi
if [[ "$MODE" == overlay ]]; then
  [[ -n "$S1_PROCTOR_PASSWORD" ]] || die "S1_PROCTOR_PASSWORD not resolvable"
fi

ARRIVAL="$S1_DIR/arrival-p3-$N.json"
[[ -f "$ARRIVAL" ]] || { mark_failed "arrival table missing for n=$N"; die "no arrival-p3-$N.json"; }

log "5/8 driver (arrival $(basename "$ARRIVAL"))"
docker exec -e CANDIDATE_PASSWORD="$CANDIDATE_PASSWORD" -e S1_PROCTOR_PASSWORD="${S1_PROCTOR_PASSWORD:-}" \
  "$CONTAINER" \
  node /evidence/S1-SUBMIT/s1-driver.mjs --run-id="$RUN_ID" --arm="$ARM" --mode="$MODE" \
    --n="$N" --bg-n="$BG_N" --candidates="/evidence/S1-SUBMIT/$RUN_ID/candidates.json" \
    --arrival="/evidence/S1-SUBMIT/$(basename "$ARRIVAL")" \
  2>&1 | tee "$OUT_DIR/driver-stdout.log" || { mark_failed "s1-driver failed (see driver-stdout.log)"; RC=1; }

docker cp "$CONTAINER:/tmp/run/$RUN_ID/." "$OUT_DIR/" >/dev/null
docker exec "$CONTAINER" rm -rf "/tmp/run/$RUN_ID"
[[ -f "$OUT_DIR/driver.json" ]] || { mark_failed "driver.json missing after run"; die "driver artifacts missing"; }

LOG_T1="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
LOG_T0="$(python3 -c "import json,sys; d=json.load(open('$OUT_DIR/driver.json')); import datetime; print(datetime.datetime.utcfromtimestamp(d['timeline']['t0Epoch']/1000).strftime('%Y-%m-%dT%H:%M:%SZ'))" 2>/dev/null || date -u -d '-20 minutes' +%Y-%m-%dT%H:%M:%SZ)"
timeout 30 docker logs --since "$LOG_T0" --until "$LOG_T1" exam-cap-nginx > "$OUT_DIR/nginx-access.log" 2>&1 || true

log "6/8 stop samplers"
touch "$STOP_FILE" "$PG_STOP"
for _ in $(seq 1 80); do
  [[ -f "$OUT_DIR/api-summary.json" && -f "$OUT_DIR/pg-sampler-summary.json" ]] && break
  sleep 0.5
done
[[ -f "$OUT_DIR/api-summary.json" ]] || log "WARN: api-summary.json missing"
[[ -f "$OUT_DIR/pg-sampler-summary.json" ]] || log "WARN: pg-sampler-summary.json missing"

log "7/8 db-oracle + s1-oracle"
docker exec exam-dev-db-1 psql -U exam -d "$RUN_DB" -tAc "
  SELECT json_build_object(
    'attemptsByStatus', (SELECT json_object_agg(status, n) FROM (SELECT status::text, count(*) n FROM exam_attempts GROUP BY 1) x),
    'inProgressAttempts', (SELECT count(*) FROM exam_attempts WHERE status='in_progress'),
    'receiptsTotal', (SELECT count(*) FROM exam_answer_save_receipts),
    'submitAudits', (SELECT count(*) FROM audit_logs WHERE action='attempt.submit'),
    'loginSuccess', (SELECT count(*) FROM audit_logs WHERE action='login.success'),
    'loginFailure', (SELECT count(*) FROM audit_logs WHERE action='login.failure'),
    'gradingEntriesTotal', (SELECT count(*) FROM attempt_grading_entries)
  );" | python3 -c "import sys,json; print(json.dumps(json.loads(sys.stdin.read().strip()), indent=2))" > "$OUT_DIR/db-oracle.json" \
  || { log "WARN: db-oracle psql failed"; RC=1; }
pnpm -C "$WORKTREE" --filter @exam/db exec tsx "$S1_DIR/s1-oracle.ts" --run="$RUN_ID" \
  >>"$OUT_DIR/oracle.log" 2>&1 || { log "WARN: s1-oracle.ts non-zero (kept)"; RC=${RC:-1}; }

log "8/8 run-meta + cmd.sh"
GIT_SHA="$(git -C "$WORKTREE" rev-parse HEAD)"
python3 - "$OUT_DIR" "$RUN_ID" "$ARM" "$MODE" "$N" "$BG_N" "$RESET" "$PAIR" "$GIT_SHA" "$API_PID" "$(basename "$ARRIVAL")" <<'PYEOF'
import json, sys
(out, run_id, arm, mode, n, bg_n, reset, pair, sha, pid, arrival) = sys.argv[1:12]
json.dump({
  "runId": run_id, "experiment": "S1-SUBMIT-678", "arm": arm, "mode": mode,
  "n": int(n), "bgN": int(bg_n), "reset": int(reset),
  "pairIndex": int(pair) if pair else None,
  "headSha": sha, "db": "exam_550_e2e", "apiPid": int(pid),
  "arrivalFile": arrival,
  "candidatesFile": "candidates.json",
  "topologyChain": "driver-container --(unique src IPs .10+k|bg .210+j|proctors .230/.231)--> nginx 172.28.10.2:80 --> host API :3300 --> PG exam_550_e2e",
  "orchestration": "s1-run-678.sh (#678 rebuild of unarchived #900 s1-run.sh)",
}, open(f"{out}/s1-run-meta.json", "w"), indent=2)
PYEOF
cat > "$OUT_DIR/cmd.sh" <<EOF
#!/usr/bin/env bash
# 678 C2 复跑命令（绝对路径，cwd 任意；等价 PROTOCOL §13 cmd.sh 契约）
bash /home/hoo/Source/exam-worktrees/exam-678-capacity/docs/research/exam-cdp-watt-runtime-capacity/evidence/S1-SUBMIT/s1-run-678.sh --run-id=$RUN_ID --arm=$ARM --mode=$MODE --n=$N --bg-n=$BG_N --reset=$RESET ${PAIR:+--pair=$PAIR}
EOF

if [[ "$RC" != "0" ]]; then
  log "run complete WITH FAILURES (rc=$RC): $OUT_DIR"
else
  log "run complete: $OUT_DIR"
fi
exit "$RC"
