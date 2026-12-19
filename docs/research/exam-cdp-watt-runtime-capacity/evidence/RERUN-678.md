# W5 容量基线 · 参数化复跑方法（#678，PROTOCOL §13 cmd.sh 范式）

容量 worktree：`/home/hoo/Source/exam-worktrees/exam-678-capacity`（分支
`research/678-capacity-baseline`，基线 master `775a8c67`；登记
[`W5-registration.md`](W5-registration.md) §0）。所有命令绝对路径、cwd 任意
（#900 原范式写的是 `cwd=/home/hoo/Source/exam` + `.wt-capacity` 路径——该
worktree 已清空，本文件按新容量 worktree 重写，语义等价）。

下文 `$R` = `/home/hoo/Source/exam-worktrees/exam-678-capacity/docs/research/exam-cdp-watt-runtime-capacity`。

## 0. 前置（每批实验一次）

```bash
# 0.1 neutrality 门禁（协议 §1；每批实验前必须绿）
pnpm -C /home/hoo/Source/exam-worktrees/exam-678-capacity --filter @exam/api exec vitest \
  run src/lib/capacityResearch.neutrality.test.ts

# 0.2 研究拓扑（PG 健康门内置）：loud DROP/CREATE exam_550_e2e（name-guard）→
#     migrate → canonical seed（620 合成考生/13 场）→ fresh API（production、
#     limiter ON、池 10、CAPACITY_RESEARCH=1、随机 JWT）→ nginx → health
bash $R/harness/topology.sh up        # down=停 API+nginx；reset=down+up

# 0.3 driver 容器 + 200 辅助源 IP（C2 的 bg/proctor IP 由 s1-run-678.sh 幂等补齐）
bash $R/evidence/driver/sources.sh up --sources 200
bash $R/evidence/driver/sources.sh status

# 0.4 状态检查（只读）
bash $R/harness/topology.sh status
```

约束：采样窗口内本机不共跑其他测试/负载/构建（SUT 独占）；run 写入期间不得
git add 该 run 产物；凭据只经 env 注入（`CANDIDATE_PASSWORD`/`S1_PROCTOR_PASSWORD`，
env 未设时由 harness 从 `harness/lib/config.ts` 字面量提取），不落任何输出文件；
失败轮保留 FAILED.md 重跑（R2），不吞错。

## 1. C1 · L2 入场链（参数面：--profile/--n/--topology/--scenario/--reset/--pair）

```bash
# 每 run 一条链：R1 重置 → 采样器 → driver（240s 窗）→ oracle → 归档 + l2-metrics + cmd.sh
bash $R/evidence/L2-ARRIVAL/l2-run.sh --run-id=<ID> --profile=<p1|p2|p3> \
  --n=<20|50|100|200> --topology=<direct|shared> --scenario=<full|login-only> \
  --reset=1 --pair=<N>
# 到达表固定 seed=9001021 / flow=mix / b-share=0.1（l2-run.sh 内置）
# 入场漏斗 /me 分类（对账口径；读原始 status，不信 verifyKind）
python3 $R/evidence/L2-ARRIVAL/me-funnel-678.py $R/evidence/L2-ARRIVAL/<ID>
# 跨 run 汇总（#900 分析器）
python3 $R/evidence/L2-ARRIVAL/l2-analyze.py
```

## 2. C2 · S1 交卷链（参数面：--arm/--mode/--n/--bg-n/--reset/--pair）

```bash
bash $R/evidence/S1-SUBMIT/s1-run-678.sh --run-id=<ID> --arm=<same|cross> \
  --mode=<pure|overlay> --n=<20|200> --bg-n=20 --reset=1 --pair=<N>
# n=20 用 arrival-p3-20.json、n=200 用 arrival-p3-200.json（脚本按 n 选择）
# oracle：run 内自动执行；单独重跑：
pnpm -C /home/hoo/Source/exam-worktrees/exam-678-capacity --filter @exam/db exec tsx \
  $R/evidence/S1-SUBMIT/s1-oracle.ts --run=<ID>
# 矩阵差分/T7（run ID 需与 ADDENDUM §2.1 同名前缀 S1-SUBMIT-*）
python3 $R/evidence/S1-SUBMIT/s1-analyze.py \
  S1-SUBMIT-cross-pure-r1 S1-SUBMIT-same-pure-r1 S1-SUBMIT-same-pure-r2 \
  S1-SUBMIT-same-overlay-r1 S1-SUBMIT-cross-overlay-r1
```

## 3. 截止收卷 aux（登记 §5.5/§10.4 口径）

```bash
RUN_DIR=$R/evidence/S1-SUBMIT/AUX-DEADLINE-<TAG>
pnpm -C /home/hoo/Source/exam-worktrees/exam-678-capacity --filter @exam/db exec tsx \
  $R/evidence/S1-SUBMIT/aux-678-deadline/aux-setup.mjs \
  --run-dir=$RUN_DIR --n=30 --close-offset-ms=150000     # 建 published 考试 + enroll 30
# 并行：容器内 PREP+心跳保活（deadline 前后各覆盖）与宿主 DB 轮询（5s → deadline-drain.jsonl）
EXAM=$(python3 -c "import json;print(json.load(open('$RUN_DIR/aux-exam.json'))['examId'])")
DEADLINE=$(python3 -c "import json;print(json.load(open('$RUN_DIR/aux-exam.json'))['closeAtEpochMs'])")
docker exec -e CANDIDATE_PASSWORD=<…> exam-cap-driver \
  node /evidence/S1-SUBMIT/aux-678-deadline/aux-prep.mjs \
  --candidates=/evidence/S1-SUBMIT/<TAG>/candidates.json \
  --exam-id=$EXAM --deadline-epoch=$DEADLINE --out-dir=/tmp/run/<TAG>
# 终态 oracle：psql 查 byStatus/reasons/submittedAt min=max/gradingEntries/audit（见对账 §3.4）
```

## 4. 已跑基线的完整复跑命令（实测批次 2026-11-24）

### 4.1 发射校准 pilot（W5Setup，不入统计）

```bash
bash $R/evidence/L2-ARRIVAL/l2-run.sh --run-id=L2-PILOT-P2-S20-678-r1 --profile=p2 --n=20 --topology=direct --scenario=full --reset=1 --pair=1   # FAILED：PG 启动竞态（修复 commit 2be87f7c）
bash $R/evidence/L2-ARRIVAL/l2-run.sh --run-id=L2-PILOT-P2-S20-678-r2 --profile=p2 --n=20 --topology=direct --scenario=full --reset=1 --pair=1   # FAILED：driver 容器被外部重启
bash $R/evidence/L2-ARRIVAL/l2-run.sh --run-id=L2-PILOT-P2-S20-678-r3 --profile=p2 --n=20 --topology=direct --scenario=full --reset=1 --pair=1   # PASS：T6 全绿
```

### 4.2 C2 矩阵（200+20；详见 S1-SUBMIT-678-accounting.md §7）

```bash
# pilots（不入统计）
bash $R/evidence/S1-SUBMIT/s1-run-678.sh --run-id=S1-PILOT-678-same-pure-S20    --arm=same  --mode=pure    --n=20 --reset=1
bash $R/evidence/S1-SUBMIT/s1-run-678.sh --run-id=S1-PILOT-678-cross-overlay-S20 --arm=cross --mode=overlay --n=20 --bg-n=20 --reset=1
# 五轮固定矩阵（ADDENDUM §2.1 同名 run ID）
bash $R/evidence/S1-SUBMIT/s1-run-678.sh --run-id=S1-SUBMIT-cross-pure-r1   --arm=cross --mode=pure    --n=200 --reset=1 --pair=1
bash $R/evidence/S1-SUBMIT/s1-run-678.sh --run-id=S1-SUBMIT-same-pure-r1    --arm=same  --mode=pure    --n=200 --reset=1 --pair=2
bash $R/evidence/S1-SUBMIT/s1-run-678.sh --run-id=S1-SUBMIT-same-pure-r2    --arm=same  --mode=pure    --n=200 --reset=1 --pair=3
bash $R/evidence/S1-SUBMIT/s1-run-678.sh --run-id=S1-SUBMIT-same-overlay-r1 --arm=same  --mode=overlay --n=200 --bg-n=20 --reset=1 --pair=4
bash $R/evidence/S1-SUBMIT/s1-run-678.sh --run-id=S1-SUBMIT-cross-overlay-r1 --arm=cross --mode=overlay --n=200 --bg-n=20 --reset=1 --pair=5
```

### 4.3 C1 入场矩阵（本批；详见 L2-ARRIVAL-678-accounting.md）

```bash
bash $R/evidence/L2-ARRIVAL/l2-run.sh --run-id=L2-ARRIVAL-678-P1-S20-r1  --profile=p1 --n=20  --topology=direct --scenario=full --reset=1 --pair=1
bash $R/evidence/L2-ARRIVAL/l2-run.sh --run-id=L2-ARRIVAL-678-P1-S20-r2  --profile=p1 --n=20  --topology=direct --scenario=full --reset=1 --pair=2
bash $R/evidence/L2-ARRIVAL/l2-run.sh --run-id=L2-ARRIVAL-678-P1-S200-r1 --profile=p1 --n=200 --topology=direct --scenario=full --reset=1 --pair=3
bash $R/evidence/L2-ARRIVAL/l2-run.sh --run-id=L2-ARRIVAL-678-P1-S200-r2 --profile=p1 --n=200 --topology=direct --scenario=full --reset=1 --pair=4
bash $R/evidence/L2-ARRIVAL/l2-run.sh --run-id=L2-ARRIVAL-678-P2-S20-r1  --profile=p2 --n=20  --topology=direct --scenario=full --reset=1 --pair=5
bash $R/evidence/L2-ARRIVAL/l2-run.sh --run-id=L2-ARRIVAL-678-P2-S20-r2  --profile=p2 --n=20  --topology=direct --scenario=full --reset=1 --pair=6
bash $R/evidence/L2-ARRIVAL/l2-run.sh --run-id=L2-ARRIVAL-678-P2-S200-r1 --profile=p2 --n=200 --topology=direct --scenario=full --reset=1 --pair=7
bash $R/evidence/L2-ARRIVAL/l2-run.sh --run-id=L2-ARRIVAL-678-P2-S200-r2 --profile=p2 --n=200 --topology=direct --scenario=full --reset=1 --pair=8
bash $R/evidence/L2-ARRIVAL/l2-run.sh --run-id=L2-SHARED-678-P2-S100-r1  --profile=p2 --n=100 --topology=shared --scenario=full --reset=1 --pair=9
python3 $R/evidence/L2-ARRIVAL/me-funnel-678.py $R/evidence/L2-ARRIVAL/L2-ARRIVAL-678-* $R/evidence/L2-ARRIVAL/L2-SHARED-678-*
```

## 5. 证据归档

- 每 run 目录自带 run-meta/cmd.sh + 产物（§13 约定）；每批归档后生成 SHA256
  manifest（`manifest-<batch>-sha256.txt`，仓库相对路径，`cd <worktree> &&
  sha256sum -c` 校验）。
- 已有 manifest：`manifest-pilot-678-sha256.txt`（发射校准）、
  `manifest-s1-678-sha256.txt`（C2）。
- run 写入期间不 commit；批结束（run 全部落盘）后才 add/commit。
