# W5 C1 基线 · 对账文件（L2-ARRIVAL-678，2026-11-24）

登记：[`../W5-registration.md`](../W5-registration.md)（§9「L2-ARRIVAL-678 可达子集」、§10 修订段、
§3 题量偏差、§7 未覆盖）。口径：PROTOCOL §5（四级计数/拒绝分类）、§6（L2 核心读数）、§8 T6。
被测 HEAD：`research/678-capacity-baseline` = master `775a8c67`（基线等价性声明登记 §0）。

## 0. 规模声明（A6 如实标注）

- **本批为登记规模的可达子集**：P1/P2 × {S20, S200} × T-DIRECT 每点 2 run（+ W5Setup 阶段 P2×S20
  pilot 1 run，不入统计）+ T-SHARED P2×S100 代表点 1 run = 9 run。登记 §9 原文「每形态每点 ≥5 独立
  run」未达到；按登记同条「预算受限时按实际 run 数如实报告并降置信度表述，不放宽 T6」执行——
  因此本批全部数值为**每点 n=2 的小样本观测**，不能支撑配对推断（P1 vs P2、跨台阶比较均
  INCONCLUSIVE/仅观测），也不得当作容量结论。
- **万人（C1 整条款）：未覆盖**（发射能力/源 IP 池 200 上限/单宿主硬件，登记 §7）。
- **「五题」题量：未覆盖**——现档 blueprint 为 12 题 true_false/90min（登记 §3 偏差已预注册）。
- **P3 同刻突发：未跑**（#900 已证 P3 大 N 发射滞后 p99 525–757ms 违反 T6，按协议作废；
  本机不重跑不可信形态）。
- **S50/S100 T-DIRECT 中间台阶、S130 边界点：未跑**（本批只取登记台阶的端点）。

## 1. 台账与处置

| run | 形态 | 处置 |
| --- | --- | --- |
| L2-ARRIVAL-678-P1-S20-r1/r2 | P1×S20×T-DIRECT | PASS |
| L2-ARRIVAL-678-P1-S200-r1/r2 | P1×S200×T-DIRECT | PASS |
| L2-ARRIVAL-678-P2-S20-r1/r2 | P2×S20×T-DIRECT | PASS |
| L2-ARRIVAL-678-P2-S200-r1/r2 | P2×S200×T-DIRECT | PASS |
| L2-SHARED-678-P2-S100-r1 | P2×S100×T-SHARED（代表点，单列不并入容量） | PASS（T6 口径；429 为合法测量结果） |
| （不入统计）L2-PILOT-P2-S20-678-r3 | P2×S20 pilot（W5Setup 发射校准） | PASS，校准记录 pilot-lock-678.md |

无失败轮（R2 未触发）；每轮 R1 完整重置 + fresh JWT；T-DIRECT 每考生独一源 IP（172.28.10.10+k）。

## 2. 四级计数对账（计划/实发/确认/失败/超时/未决；重试单列）

| run | 计划 offered | 实发 sent | 取得响应 got | 确认（login 会话有效） | 失败 | 超时 | 未决 | 依赖取消 | driver 丢样 | 重试 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| P1×S20-r1 | 328 | 328 | 328 | 20/20 | 0 | 0 | 0 | 0 | 0 | 0 |
| P1×S20-r2 | 328 | 328 | 328 | 20/20 | 0 | 0 | 0 | 0 | 0 | 0 |
| P1×S200-r1 | 3236 | 3236 | 3236 | 200/200 | 0 | 0 | 0 | 0 | 0 | 0 |
| P1×S200-r2 | 3236 | 3236 | 3236 | 200/200 | 0 | 0 | 0 | 0 | 0 | 0 |
| P2×S20-r1 | 326 | 326 | 326 | 20/20 | 0 | 0 | 0 | 0 | 0 | 0 |
| P2×S20-r2 | 326 | 326 | 326 | 20/20 | 0 | 0 | 0 | 0 | 0 | 0 |
| P2×S200-r1 | 3258 | 3258 | 3258 | 200/200 | 0 | 0 | 0 | 0 | 0 | 0 |
| P2×S200-r2 | 3258 | 3258 | 3258 | 200/200 | 0 | 0 | 0 | 0 | 0 | 0 |
| T-SHARED P2×S100-r1 | 1622 | 626 | 626 | **34/100** | 0 发送失败 | 0 | 0 | **996**（依赖失败取消，不发送） | 0 | 0 |

- T-DIRECT 八轮 planned=sent=gotResponse 逐 run 全等，429/401/503/网络失败/超时全 0；重试单列 = 0
  （driver 无重试路径）。
- T-SHARED：429 拒绝分类 **207**（branding 69、login 66、exam-detail 13、start 13、unread 10、exams 9、
  client-events 12、answers 6、heartbeat 6、take 2、submit 1）+ **/me 预检实际 429 = 69**（单独分类，
  不计入 207）——两者不重不漏合计 276 个 429 响应（`me-funnel.json` 按 status 逐行分类）；996 个计划
  op 因依赖（login）失败被 driver 取消不发送（#900 同口径）。独立成功 **34/100**，与 #900 归档两轮
  完全一致（同到达表 seed=9001021 + 同共享出口限流形态，确定性复现）。

## 3. 入口到领卷漏斗（含 /me 预检与 429 单列）

分类实现：`me-funnel-678.py` 读 samples.jsonl 原始 status（**不采信 verifyKind**——driver
`me-401-expected` 不校验状态码的缺口已在 pilot-lock-678.md §4 记录；本批 T-SHARED 的 69 个 /me 429
若按旧口径会被误标，实测被正确分类）。每 run 产物 `me-funnel.json`。

- **T-DIRECT 八轮**：/me = N×401（flow-B 设计内未登录预检）+ 少量 200（flow-a 登录后重复预检的合法
  响应：S20 轮 3–4 个、S200 轮 18–29 个）；branding/me/login/unread/exams/exam-detail/start/take
  八个入场动作 verified 全成功、429=0、otherFail=0。领卷（take）：S20 ok=43–44、S200 ok=418–429
  （含 in-progress 考生窗口内重复 take，设计内）。
- **T-SHARED**：入场漏斗从第一步就被限流——branding 69×429、/me 69×429（另 40×401 设计内 + 2×200）、
  login 66×429（→独立成功 34/100）；下游 exams/exam-detail/start 各 9–13×429、unread 10×429、
  take 2×429。**入场可用性限制先于任何容量机制，结论与 #900 §2.3 一致**：该拓扑数字单列，不并入
  T-DIRECT 容量结论；生产若存在大规格 NAT 需单独部署策略（#1035 方法结论引用，见登记 §7 边界）。

## 4. 登录/领卷时延与进行中考生存活（每点 n=2，小样本纪律：p99 同报 max）

| 点 | login p50/p99（max）两轮 | start p99 | take p99 | save p99（n） | hb p99（n） | submit p99 | 最后 login | 最后 submit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| P1×S20 | 59/98·72（98·72） | 34·84 | 45·53 | 41·63（36·36） | 21·19（16·16） | 58·59 | 230.8s | 274.6s |
| P1×S200 | 56/91·88（100·107） | 56·73 | 61·60 | 67·75（382·382） | 44·46（182·182） | 102·78 | 239.8s | 283.6s |
| P2×S20 | 61/100·77（100·77） | 75·51 | 40·39 | 38·39（37·37） | 46·36（17·17） | 64·63 | 236.8s | 280.6s |
| P2×S200 | 57/98·101（99·104） | 81·80 | 59·81 | 75·73（371·371） | 54·63（171·171） | 86·216 | 240.0s | 283.6s |
| T-SHARED P2×S100 | 60/98（98） | 56 | 62 | 68（27） | 48（12） | 54 | 221.1s | 202.7s |

- P2×S200 login p99 98/101ms vs #900 归档批次 135 [122,143]、复核复跑 114ms——**单批次观测，不跨批
  横比**（登记 §5/RESULTS §1.4）；本批方向上低于 #900 批次，仅记录不作结论。
- P1 vs P2 差异（S200：91/88 vs 98/101）方向与 #900（P2 更慢）一致但每点 n=2，无法排除噪声 →
  **INCONCLUSIVE，不作配对结论**。
- T6（driver 余量）：九轮全 PASS，发射滞后 p99 1–10ms（阈 <50ms）、丢样 0、driver CPU max 单核
  个位数百分比。

## 5. oracle（答案冻结 + 评分工作集唯一性）

- T-DIRECT 八轮（`db-oracle.json` + driver oracle.ts）：distinct login candidates = N、loginFailure=0、
  attempts 全 `graded`（20/20、200/200）、in_progress=0——入口→领卷→作答→交卷全链终态完整。
- T-SHARED：34 独立登录成功者中 14 graded + 7 in_progress（下游 stage 被 429 阻断的 13 人无 attempt），
  与漏斗分类一致。
- 「HTTP 成功≠正确性」：正确性以 DB oracle 判定（登录取 `login.success` audit distinct candidates +
  会话受保护调用验证双证），非 200 计数。

## 6. 观察终点覆盖情况（登记 §5 五项）

| 终点 | 本批状态 |
| --- | --- |
| 入口到领卷（含预检和 429） | **已覆盖**（§3；/me 429 单列分类实现并经 T-SHARED 真实 429 验证） |
| 保存 ACK p99 | **已覆盖**（§4；含 n，T-DIRECT 38–75ms） |
| 末位交卷确认 | **已覆盖**（§4 最后 submit；S200 ≈283.6s、S20 ≈274.6–280.6s，窗口设计内） |
| 截止至应收卷集合清空 | **C1 链不含截止场景**——已由 C2 的 AUX-DEADLINE-678-S30-r2 单独覆盖（对账见 S1-SUBMIT-678-accounting.md §3.4） |
| oracle 终态唯一性 | **已覆盖**（§5） |

## 7. 证据与复跑

- 每 run：`samples.jsonl`、`driver.json`、`l2-metrics.json`、`me-funnel.json`、`schedule.jsonl`、
  `db-oracle.json`、`oracle.log`、`api-sampler.jsonl`、`api-summary.json`、`api-research-snapshots.jsonl`、
  `nginx-access.log`、`l2-run-meta.json`、`cmd.sh`。
- 复跑命令：[`../RERUN-678.md`](../RERUN-678.md) §4.3（cmd.sh 范式，逐 run 完整命令）。
- manifest：本批 `manifest-l2-678-sha256.txt`（含漏斗脚本与本文档）。
