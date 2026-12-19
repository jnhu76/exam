# W5 容量基线 · 预注册登记（#678，G0 范式）

状态：**PREREGISTERED（实验前登记）**。登记时刻：2026-11-24。登记先于任何正式容量采样落盘；
本登记之后新增的正式 run 均按本文件口径执行与对账。范式：`evidence/env-freeze.md`（环境冻结）+
`../PROTOCOL.md`（G0 预注册与口径）。Pilot（校准轮）先于本登记定稿完成，属 PROTOCOL §9.1 允许的
pilot 先行，记录见 [`L2-ARRIVAL/pilot-lock-678.md`](L2-ARRIVAL/pilot-lock-678.md)，不入正式统计。

## 0. 冻结基线与「为什么基线是 master 775a8c67」

- 基线 SHA：`775a8c67f15f5867c8b0706685d295ca4d6f883a`（master，主工作树同点 clean）。
- 容量分支：`research/678-capacity-baseline`，独立 worktree `/home/hoo/Source/exam-worktrees/exam-678-capacity`
  （R4 运行位置纪律；主工作树与施工 worktree `exam-678` 全程不落本战役产物）。
- **基线选 master 而非任务分支 `feat/678-capability-composition` 的理由（预注册声明）**：该分支的
  W1–W3 改动不触及 admission/save/submit/评分热路径——W1 只加测试与 lint 规则；W2 门禁位于题目写入/
  导入/发布命令；W3 preflight 在启动期。C1（入口→领卷）与 C2（交卷+保存叠加）的被测路径在该分支与
  master 等价，故容量基线直接从 master 构建；若后续 W 包实质改动上述热路径，基线等价性声明失效，
  需另行重测并在登记追加修订条目。
- harness 修复提交：`cc3cd308`（config.ts 重建 + topology.sh worktree 自定位 + seed proctor 口令恢复）、
  `2be87f7c`（topology.sh 增加 dev PG healthy 就绪门，r1 失败轮实证）。

## 1. 环境冻结（2026-11-24 实测，命令附后）

| 项 | 值 | 采集 |
| --- | --- | --- |
| OS / 内核 | Ubuntu 26.04.1 LTS / `6.18.58.1-microsoft-standard-WSL2`（`uname -r`） | 与 #900 env-freeze.md:19 同串 → 同一 WuJie WSL2 宿主 |
| CPU | 20 vCPU（`nproc`），`12th Gen Intel(R) Core(TM) i7-12700H`（/proc/cpuinfo） | 同 env-freeze.md:23 |
| cgroup 配额 | `cpu.max = max 100000`、`memory.max = max`、`nr_throttled 0`（无配额） | 同 env-freeze.md:24-30 |
| 内存 | MemTotal 16,244,564 kB（15GiB），available ≈ 11Gi，swap 4Gi | `free -h` |
| Node / pnpm | v24.15.0 / 11.1.2 | `node --version; pnpm --version` |
| 依赖安装 | `pnpm install --frozen-lockfile`（锁文件同 775a8c67）；`pnpm build` 产出 `apps/api/dist` + `apps/web/dist`（turbo 全绿） | 本 worktree 实测 |
| argon2 / 池 / libuv | argon2id m=65536,t=3,p=4 库默认、PG 池 max=10 不动、`UV_THREADPOOL_SIZE` 未设（默认 4） | 沿用 env-freeze.md §libuv/§池 口径；本包未改任何产品配置 |
| PostgreSQL | 18.4 容器（dev compose `exam-dev-db-1`，`pnpm db:up` 所有）；研究库 `exam_550_e2e`（name-guard `exam_550` 前缀，每 run R1 loud DROP/CREATE+migrate+seed） | `SELECT version()` 实测 |
| nginx | `nginx:1.30.5-trixie` 容器（exam-cap-net 172.28.10.2，发布 127.0.0.1:8080），conf 为 `deploy/nginx/web.conf` 派生 | topology.sh up 实测 |

## 2. 网络拓扑（G1.3 口径）

```
[driver 容器 exam-cap-driver (node:24.22.3, exam-cap-net .3)]
  每考生独一辅助源 IP 172.28.10.10+k（≤200，sources.sh --sources N，N≤200 硬上限）
  → [nginx 容器 172.28.10.2:80]（唯一公网入口，XFF=$remote_addr，无 nginx 层 limit_req）
  → [host-native API :3300]（APP_MODE=production、limiter ON 全局 100/min/IP + 登录 10/min/IP、
     池 10、REDIS_MODE=optional + Redis 可达、CAPACITY_RESEARCH=1、每 run 随机 JWT、
     TRUSTED_PROXY_CIDRS=172.28.10.0/24,127.0.0.1）
  → [exam-dev PG 容器] 上的研究库 exam_550_e2e
```

- **canonical law 不放宽项（PROTOCOL §1/§0）**：登录限流 10/60s·IP、全局 100/60s·IP、池 10、Argon2 参数、
  `CAPACITY_RESEARCH=1` 才插桩、每批实验前 `capacityResearch.neutrality` 测试必须绿——全部原样保持；
  429 是合法测量结果，保留并分类，不重跑掩盖。
- 2026-11-24 门禁实况：`pnpm --filter @exam/api exec vitest run src/lib/capacityResearch.neutrality.test.ts`
  → **4/4 passed**（3.75s）；topology up 健康检查 API direct / nginx /healthz / nginx→API / SPA index 全 OK；
  sources up 201 地址（1 主 + 200 辅助）。
- T-SHARED 对照拓扑（整批共享出口 IP）仅在代表性点单列，结论不并入 T-DIRECT 容量（PROTOCOL §2.2）。

## 3. 题量与 fixture（如实边界）

- 现档 fixture（`evidence/fixtures/seed-manifest.json`，本轮重新生成的 678 基线世代）：**400 合成考生 =
  同场 1 场×200 + 跨场 10 场×20；每场 12 题 true_false、90min、每题 10 分、总分 120、maxAttempts=1、
  timed_window；2 proctor + 1 admin（canonical seed）**。
- **与 C1 条款「万人五题客观竞赛」的偏差（如实标注）**：① 题量为 12 题蓝图，非「五题」——五题代表性
  fixture 未建；② cohort 台阶预注册沿用 PROTOCOL §2.1 S_N ∈ {20,50,100,200}（并发台阶，不是支持人数
  承诺），seed 上限 400 人。万人、五题、代表性到达分布均**未覆盖**（§6）。
- 到达与提交窗口：P1（240s 均匀）/ P2（240s 窗、≥80% 压缩末 30s）/ P3（同刻突发），到达表文件预生成
  随 run 归档，配对回放同一到达表（PROTOCOL §3，SYNTHETIC 标注继续适用）；交卷侧同义（P3 同刻集中交卷 +
  叠加固定速率保存 5s±2 / 心跳 15s±5 / 监考读 ~3s，节拍照 §2.3）。S1 形态的 C2 run 沿用在档
  `arrival-p3-200.json`（与 `arrival-p3-20.json` 逐字节相同）。

## 4. 合成凭据与归档口径差异（本包新增口径声明）

- `harness/lib/config.ts` 为 678 基线**重建**（原 #900 文件未归档，README.md:35-37 ②）：
  `CANDIDATE_PASSWORD`（默认 `cap678-candidate`）与 `PROCTOR_PASSWORD`（默认 `cap678-proctor`）为
  **env 可覆盖的合成常量**（`process.env.X ?? 字面量` 模式，参照 `evidence/S2-TIMING/s2-live.mjs:42-44`）；
  `ADMIN` 复用仓库公开的 canonical seed 凭据（`packages/db/src/seed.ts:44`，admin/admin123）。
  全部仅存在于可重置 name-guard 研究库，属合成测试凭据，非生产凭证；仍不归档明文到任何报告。
- `seed-capacity.ts:144` 归档脱敏占位 `<redacted-for-archive>` 恢复为 `PROCTOR_PASSWORD` 常量。
- **与归档 manifest 的口径差异**：#900 归档 `seed-manifest.json` 的 `candidateCredentials.passwordConstant`
  只记指针（"CANDIDATE_PASSWORD in harness/lib/config.ts"）；本战役 manifest 沿用同一指针字段与哈希参数段
  （argon2id m=65536,t=3,p=4），口令字面量在容量分支的 `config.ts` 内（明文不入报告/manifest）；extractor
  契约（driver/run.sh sed 与 s2-live.mjs regex）在 env 未提供时从 config.ts 提取默认字面量——该提取行为
  为 #900 原有语义，本轮经 sed/regex 双通道实测提取 16 字符一致。
- `seed-manifest.json` 本轮重新生成（新 examId/username 世代，totals 不变：400/11 场/12 题/2 proctor），
  归档版本保留于 git 历史；pilot manifest 覆盖新版字节。

## 5. 观察终点（A10/A11 对账口径）

每 run 必采（沿用 PROTOCOL §5/§6 + #900 分析器）：

1. **四级计数**：计划到达 / 实际发出 / 取得响应 / 取得正确会话或终态；丢样不从 offered 扣除；重试单列实发
   （§5.1 C 臂口径）。
2. **入口到领卷（含预检和 429）**：login p50/p95/p99（同报 max 与 N）、start/take p99、独立成功人数
   （DB oracle：login.success distinct candidates + 会话受保护调用验证）、**`/me` 预检与 429 单列分类**——
   已知缺口：driver.mjs:416/739 对 `/me` 不校验状态码（T-SHARED 69 个误标教训）；正式 run 一律从
   `samples.jsonl` 原始 status 二次分类，不采信 verifyKind。
3. **保存 ACK p99**（save1/save2 分列，同报 max/N 与失败数）与心跳 p99（低样本时 p99=max，必须与 N 同读）。
4. **末位交卷确认**：最后 submit verified 时刻（L2）/ 末位权威确认（S1 oracle 终态+评分 entry 完成时刻）。
5. **截止至应收卷集合清空**：新增观察终点。#1071 后 deadline scanner 为有界等待（跳过-下轮重试，
   `deadlineScanner.ts:403` lockTimeoutMs），无现成采样口径——C2 阶段以 scanner 收卷进度时序（attempt
   terminal 时间序列 vs 截止时刻）建采样实现；若该口径未能在 C2 前建成，如实标注「未采样」，不以近似值充数。
6. **DB oracle 正确性（A11）**：唯一终态 + 每冻结题恰一条 grading entry + receipts/answers 与 driver 期望
   逐条比对 + dupActive/dupTerminal=0 + 审计次数符合预期；「HTTP 成功≠正确性」（reproof-1 `03-workload-matrix.md:58`）。
7. **答案冻结**：attempt 冻结快照题集与提交侧 frozenQuestions 一致（oracle 覆盖）。

## 6. 成功目标、时延上限与「仓库无产品阈值」声明（A8）

- **仓库无客户 SLA、无产品容量阈值**（PROTOCOL §7、RESULTS §4.2）：本战役全部数值为**观测报告**；
  T1–T8 仅为 #900 预注册的**研究性阈值**，继续作为判废/判作废口径（尤其 T6 driver 余量：CPU<宿主 30%、
  无单核 >90%、发射滞后 p99<50ms、丢样=0，违反即该轮作废 LOAD_GENERATOR_BLOCKED），**不得把任何实测值
  事后当作产品通过线**。
- 时延上限：不设产品上限；仅设发射有效性操作上限（=T6）与 driver 计时口径（窗口起点 = 首个计划到达
  +2500ms WARMUP）。
- 对账纪律：结果按 计划/实发/确认/失败/超时/未决 对账并区分重试；失败轮 FAILED 保留（R2），不作静默删除。

## 7. 未覆盖范围（如实标注，A5/A6）

| 目标 | 状态 | 原因 |
| --- | --- | --- |
| 万人（C1 整条款） | **未覆盖** | 发射能力不足（#900 P3×S200 已因发射滞后作废，RESULTS §2.2）；源 IP 池硬上限 200（sources.sh:41）；单宿主 WSL2 硬件（RESULTS §1.4 不跨硬件外推）；万人需多机 driver（RESULTS §5.7-7），完全不存在 |
| 五题代表性题量 | **未覆盖** | 现档 fixture 为 12 题蓝图（§3）；扩展 fixture 参数属后续工作 |
| 代表性到达分布 / 身份核验方式 | **未覆盖** | P1/P2/P3 为合成负载；身份核验形态（#645）未进入产品 |
| S130 边界点 | 按需 | 仅当 S100→S200 出现拐点补测（PROTOCOL §2.1） |
| P3 严格同刻 | 按轮判定 | 每轮 T6 实测，滞后超标即作废（pilot-lock-678.md §校准结论 2） |

## 8. 执行边界与资源纪律

- R0 四步前置每批实验首次触库前执行：生命周期所有者=研究 harness；实际连接库=`SELECT current_database()`
  核对；name-guard `exam_550` 前缀不符即拒绝；仅证明为研究库后 DROP/CREATE。
- R1 每 run 完整重置；R3 每 run fresh JWT；R4 全部 runner 从容量 worktree 路径执行，主树保持 clean。
- 采样窗口独占 SUT：窗口内不共跑其他测试/负载/构建；run 写入期间不 git add 该 run 产物（#550 lint-staged
  教训）；每 run 归档后附 SHA256 manifest。
- 禁改项：不放宽 limiter/池/Argon2/timeout，不改部署拓扑与生产并发策略（A12：并行度限制、分进程、
  PgBouncer、去锁均待独立对照，候选对照须与基线可比且另行采纳依据）。
- 共享 dev compose（exam-dev-db-1/redis-1）非本战役资产：只经 `pnpm db:up` 幂等确保，禁 down/reset/volume
  操作；2026-11-24 21:12 (CST) 观察到一次外部容器重启事件（pilot r1/r2 失败根因），已加 PG 健康门抵御，
  若正式 run 期间再现同类事件，按 R2 记 FAILED 并重跑。

## 9. 本次登记覆盖的实验范围（后续 W5 步骤）

| 实验 | 内容 | 规模 |
| --- | --- | --- |
| L2-ARRIVAL-678（C1 可达子集） | 入口→领卷分场统计（P1/P2 × S20–S200 × T-DIRECT，T-SHARED 代表点单列） | 每形态每点 ≥5 独立 run（预算受限时按实际 run 数如实报告并降置信度表述，不放宽 T6） |
| S1-SUBMIT-678 重建（C2） | B 场集中交卷叠加 A 场活跃保存（s1-driver 相位编排重建，显式 A/B 两场 fixture），交卷 p50/p99、末位权威确认、save/hb 尾延迟、oracle、截止收卷观察终点 | 对齐 ADDENDUM §2.1 的 5 轮固定矩阵形态（same/cross × pure/overlay + A/A），规模 200+20 |
| pilot（已完成） | L2-PILOT-P2-S20-678-r3 T6 PASS | 不入正式统计 |

登记修订规则：预注册条目不得事后为通过而修改（PROTOCOL 修订规则）；如需修订另立修订段并留痕，
已采样数据不得用新口径重判。

## 10. 执行期修订与补充定义（2026-11-24，C2 开跑前落盘；不改任何阈值与观察终点定义）

以下为 §9 范围内实验的执行选择，依登记修订规则显式留痕：

1. **显式 A/B 两场 seed 扩展（已实现，`evidence/fixtures/seed-capacity.ts`）**：新增 `abField` 组——
   A 场（cap678 A-field savers，20 名 `cap678a-*` 考生）与 B 场（cap678 B-field submitters，200 名
   `cap678b-*` 考生），同 `ab` 蓝图（同 course、同 12 题 true_false、同评分配比）；全局 proctor 复用
   2 名（B 场配 same 名、A 场配 cross 名）。totals 更新：620 合成考生、13 场考试、3 蓝图 course。
   原 sameField/crossField 组不动（L2 driver 依赖 sameField 不变）。
2. **S1-678 臂映射**：arm=same 的 submitter = B 场 200 人；arm=cross = crossField 10×20（idx→exam 按
   20 人分块）；overlay 背景 cohort 两臂统一 = A 场前 20 人（与交卷者永不同场）；proctorA 轮询 B 场、
   proctorB 轮询 A 场。与 #900 原编排（same 臂背景取 crossField[0]、cross 臂取 sameField 前 20；
   proctorA→same、proctorB→cross01）的差异由 A/B 显式化而来，对照结构（同场 200 vs 跨场 10×20）不变。
3. **C2 的 /me 预检口径**：S1 形态被测窗口是交卷风暴，编排无 /me 预检动作（s1-driver.mjs 契约）；
   「入口到领卷含预检和 429」完整漏斗由 C1（L2 链）覆盖；C2 对账单列此边界，不把"0"冒充测量值。
4. **截止至应收卷集合清空——采样实现定义（§5.5 的落地）**：aux 场景 = 新建 published timed_window 考试
   （closeAt=T+150s），N 名合成考生 PREP 后心跳保活至截止；宿主侧每 5s 轮询研究库
   （terminal/inProgress 时序 → `deadline-drain.jsonl`），终点 = 应收卷（该场全部 in_progress attempts）
   全部到达终态的时刻 vs closeAt；终态 oracle 核对 reason=deadline、submittedAt=closeAt 精确性、
   12/12 评分 entry、审计副作用（scanner 收卷为 0 手动审计）。#1071 后 scanner 有界等待的
   skip-retry 表现为「多周期拖延与否」的直接读数。首轮 S30 为探索观测（无并发叠加）。
5. **矩阵规模确认**：pilot 校准 + #900 同机先例支持 200+20，**未降档**（§6 计划 4 的"若校准判据指示
   降档"未触发）。
6. pilot 与 AUX 失败轮处置：`S1-PILOT-678-*` 两轮 PASS 不入统计；`AUX-DEADLINE-678-S30`（draft 未发布
   缺陷）FAILED 保留后以 `-r2` 重跑，两轮产物均归档。
