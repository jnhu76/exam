# W5 C2 基线 · 对账文件（S1-SUBMIT-678，2026-11-24）

登记：[`../W5-registration.md`](../W5-registration.md)（§9/§10）。口径：PROTOCOL §5/§6、
PROTOCOL-ADDENDUM §2.1（5 轮固定矩阵，Owner 缩减指令 2026-11-20 的沿用执行）。
被测 HEAD：`research/678-capacity-baseline` = master `775a8c67`（基线等价性声明见登记 §0）。

## 1. 台账与处置（每轮均有）

| run | 臂/形态 | 规模 | 处置 |
| --- | --- | --- | --- |
| S1-PILOT-678-same-pure-S20 | same/pure pilot | 20 | PASS（不入统计；PROTOCOL §9.1） |
| S1-PILOT-678-cross-overlay-S20 | cross/overlay pilot | 20+20bg+2proc | PASS（不入统计；验证 A/B 显式两场 + steady 节拍） |
| S1-SUBMIT-cross-pure-r1 | cross/pure ① | 200 | PASS |
| S1-SUBMIT-same-pure-r1 | same/pure ② | 200 | PASS |
| S1-SUBMIT-same-pure-r2 | same/pure ③（A/A 参照） | 200 | PASS |
| S1-SUBMIT-same-overlay-r1 | same/overlay ④ | 200+20bg+2proc | PASS |
| S1-SUBMIT-cross-overlay-r1 | cross/overlay ⑤ | 200+20bg+2proc | PASS |
| AUX-DEADLINE-678-S30 | aux：截止收卷（截止收卷新口径首次实跑） | 30 | **FAILED（harness 缺陷）**：aux 考试未 publish（draft）→ 30×start 全 409，0 attempts；FAILED.md 保留；补 publish 后重跑 r2 |
| AUX-DEADLINE-678-S30-r2 | aux：截止收卷 | 30（PREP） | PASS（S30 一次性探索观测，非矩阵成员；登记 §5.5 终点的采样实现） |

矩阵规模 200+20 按登记执行，**未降档**（pilot 校准 + #900 同机先例均支持 200 可行）。

## 2. 四级计数对账（计划/实发/确认/失败/超时/未决；重试单列）

BURST submit（offered=N 恒定；driver 无任何重试路径——每计划到达恰发射一次）：

| run | 计划 offered | 实发 sent | 确认 verified | 失败 | 超时 | 未决 | driver 丢样 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cross-pure-r1 | 200 | 200 | 200 | 0 | 0 | 0 | 0 |
| same-pure-r1 | 200 | 200 | 200 | 0 | 0 | 0 | 0 |
| same-pure-r2 | 200 | 200 | 200 | 0 | 0 | 0 | 0 |
| same-overlay-r1 | 200 | 200 | 200 | 0 | 0 | 0 | 0 |
| cross-overlay-r1 | 200 | 200 | 200 | 0 | 0 | 0 | 0 |
| pilots（S20×2） | 20+20 | 40 | 40 | 0 | 0 | 0 | 0 |
| AUX r2（deadline，30 PREP 后由 scanner 收卷） | 30 | 30（PREP） | 30（terminal，DB oracle） | 0 | 0 | 0 | — |

- **重试单列：0**（全部 run 无 driver 层重试；无放大量）。
- 状态码分布：BURST 全 200（`driver.json.statusTally`）；拒绝分类 429/401/503/网络失败/超时全 0。
- PREP 相位（窗口外夹具准备，闭式并发 10；失败即 run 失败）：矩阵轮 1000–1102 ops 全成功、0 失败
  （明细：login p99 235–315ms、start p99 228–290ms、take p99 120–156ms、save p99 127–277ms；
  各 run `samples.jsonl` phase=prep）。
- 背景/监考 ops（overlay 轮 steady 相位）：same 367 save + 127 hb + 61 proctor、cross 370 save + 126 hb +
  61 proctor，**全部 verified，0 冲突/0 拒绝/0 超时**（`samples.jsonl` phase=steady 原始行计数）。
- AUX r2：30 PREP（login/start/take/save:1 全 200）+ 90 心跳保活；截止后 scanner 收卷 30/30。

## 3. 分场统计（登记 §5 观察终点）

### 3.1 入口到领卷（含 /me 预检与 429 单列）

- **C2 编排边界（如实说明）**：S1 形态的被测窗口是交卷风暴；登录/开考/领卷全部在窗口外 PREP 完成，
  **编排不含 /me 预检**（s1-driver.mjs 契约：login→start→take→save），故 /me 列=0 次发射、429 列=0
  ——不是测量结果为零，而是该形态无此动作；「入口到领卷含预检和 429」的完整漏斗属 C1（L2 链）。
- PREP 链分场统计（同场臂 vs 跨场臂，5 轮聚合趋势）：login p50 102–130ms / p99 235–315ms；
  start p50 128–151 / p99 228–290ms；take（领卷）p50 58–67 / p99 120–156ms——均在 PREP 闭式并发 10 的
  夹具语义下，不作容量结论。

### 3.2 保存 ACK p99（含分母与冲突/超时）

overlay 两轮（bg cohort=20 人，save 节拍 5s±2）：

| run | 基线窗 [T0−60s,T0) save | T7 窗（首提交→末确认+10s）save | 分母（T7 窗 n） | 冲突/拒绝 | 超时 |
| --- | --- | --- | --- | --- | --- |
| same-overlay-r1 | n=233，p50/p99/max = 26/46/59ms | p50 28ms / **p99=max 1453ms**（31.6×） | 51 | **0** | **0** |
| cross-overlay-r1 | n=239，p50/p99/max = 26/78/104ms | p50 28ms / **p99=max 1050ms**（13.5×） | 47 | **0** | **0** |

heartbeat（hb 节拍 15s±5，T7 窗样本小——p99=max 已同报 max 与 n）：same pre 26ms（n=284）→T7 1763ms
（n=15）；cross pre 69ms（n=281）→T7 27ms（n=14，该轮 T7 窗 hb 样本恰好避开饱和窗——#900 §2.6 同款
低样本反例，不采用单一 p99 判据）。监考读：same pre 41ms（n=40）→T7 1505ms（n=8）、cross pre 24ms→
1472ms（n=8）。

### 3.3 末位交卷确认耗时

`lastConfirmEpoch − T0`（driver 侧全部 submit 取得响应的最大时刻）：

| 臂 | pure | overlay | #900 归档对照（单批次，不跨批横比） |
| --- | --- | --- | --- |
| cross | 2128ms | 1928ms | 2274ms |
| same-r1 | 2166ms | 1948ms | 2414ms |
| same-r2 (A/A) | 2078ms | — | 2316ms |

drain（首→末 submit 响应）同量级：2079–2166ms（pure）/1928–1948ms（overlay）。

### 3.4 截止至应收卷集合清空（#1071 后新口径，登记 §5.5 定义）

AUX-DEADLINE-678-S30-r2（S30 一次性探索观测；**无并发负载叠加**）：

- 夹具：新考 published、timed_window、closeAt=T+150s；30 名 cap678b 考生 PREP（30/30 start 成功）
  + 40s 周期心跳保活至截止（90 次心跳全 200）。
- **DB 轮询（5s 分辨率）时间线**：截止前最后采样 terminal=0 → **截止后 +14.9s 首次采样即 30/30 terminal**
  ——收卷在 ≤1 个 scanner 周期（30s 间隔）内完成；drain 上界 ≈14.9s（轮询分辨率限制，未观测到
  多周期重试/skip-retry 拖延）。
- oracle：30/30 `graded`、`submission_reason` 全 `deadline`、**submittedAt min=max=closeAt 精确时刻**
  （21:47:40.455+08，S2 ②-b 语义在 current HEAD 复现）、评分 entry 360=30×12、每冻结题恰一条。
- **边界**：本轮无并发负载；「截止收卷与交卷风暴/池饱和叠加」未测；scanner 有界等待的 skip-retry
  行为在本观测中未触发可见拖延（#1071 语义：跳过-下轮重试）。口径已按登记定义实现
  （`deadline-drain.jsonl` 时序 + 终态 oracle）。

### 3.5 oracle（答案冻结 + 评分工作集唯一性）

全部 7 个负载轮（矩阵 5 + pilot 2）+ AUX r2（`oracle.json`/`aux-final.json` 亲读）：

- submitter：唯一 attempt、唯一终态 graded、reason=manual、submittedAt 非空、**12/12 评分 entry**、
  receipts 链 [1,2]（矩阵轮 400/轮）、`attempt.submit` 审计恰 1/考生、**answers 与 driver 最后 accepted
  一致（mismatch=0）**；
- overlay 背景：20/20 保持 in_progress（未交卷）、receipts ≥2（406/407/410）；
- AUX：reason=deadline（scanner 收卷）、submittedAt=closeAt 精确、12/12 entry；
- 全局不变量：**dupActive=0、dupTerminal=0**（全部轮）；AUX 另有 auditTotal 校验（scanner 收卷 0 手动审计）。
- 「HTTP 成功≠正确性」：正确性以上述 DB oracle 为准，非 200 计数。

## 4. T7 判定与矩阵差分（s1-analysis.json，逐项复算）

- **T7(a) 触发（5/5 轮）**：借连接等待 p99 分位数残差估计 1807–1963ms（阈 100ms）∧ pg_stat_activity
  池满载 pollsAtMax10 = 2–6 > 0（maxBusySessions=10/10）。
- **T7(b) 触发（两 overlay 轮）**：save 13.5×/31.6×（≥2× 且 ≥50ms）；proctor 读 61.3×/36.7×；
  hb 同轮 0.39×/67.8×（satisfied 由 save∨hb 判定）。
- **同场 vs 跨场：INCONCLUSIVE（与 #900 同结论）**：pure +1.9%、overlay +0.2%，均低于 A/A 噪声地板
  （submit p99 |r2−r1|/r1 = **3.9%**、drain 4.0%、末位确认 4.1%）的 2×。
- **叠加外溢观测（假设标注，非结论）**：overlay 轮 submit p99 反而低于 pure 轮（−10.3%/−8.8%，超出
  2×A/A 地板）——与 #900（overlay 略慢）方向相反；假设：overlay 的 T0 在 PREP 后 +75s（pure 仅 +40s）
  且持续背景负载使 JIT/连接/池全热。作为观测记录，不作为因果结论；待复测。
- **HEAD 漂移对照（单批次观测纪律）**：本批次 submit p99 1920–2145ms vs #900 批次 2263–2389ms——
  绝对值跨批次不可比（登记 §5「单批次观测」），仅记录。
- **对 #678 r4 的含义**：交卷并行度限制等候选（S3 形态）的触发条件 T7 在 current HEAD 依旧成立；
  候选对照属后续独立工作（登记 §8 禁改边界）。

## 5. 与 ADDENDUM §2.1 矩阵的偏差声明（如实）

1. **结构保留**：5 轮（cross-pure / same-pure / same-pure-r2 / same-overlay / cross-overlay）、200 交卷 +
   20 背景 + 2 监考、同到达表（arrival-p3-200.json，mulberry32(9001021)）、同相位时序
   （PREP 并发 10 / steady lead 75s / quiet 40s / HB 波 [T0−25s,T0−8s] / SETTLE +15s）、每轮 R1 完整重置 +
   fresh JWT——全部一致。
2. **678 执行选择（登记 §10 修订段）**：same 臂 submitter 用**显式 B 场**（cap678b）；背景 cohort 两臂
   统一用**显式 A 场**（cap678a，与交卷者永不同场——#900 same 臂背景取 crossField[0]、cross 臂取
   sameField 前 20）；proctorA→B 场、proctorB→A 场（#900：proctorA→same 场、proctorB→cross01）。
   差异来自「seed 扩展为显式 A/B 两场」的任务要求；#900 的 same/cross 对照语义（同场 200 vs 跨场 10×20）
   不变。
3. AUX 截止收卷观测不在 ADDENDUM 矩阵内，是登记 §5.5 新观察终点的采样实现（S30 一次性探索）。

## 6. 证据清单

- 每 run 目录：`samples.jsonl`、`driver.json`、`driver-metrics.jsonl`、`schedule.jsonl`、`run-meta.json`、
  `candidates.json`、`s1-run-meta.json`、`s1-metrics.json`、`api-sampler.jsonl`、`api-summary.json`、
  `api-research-snapshots.jsonl`、`pg-activity.jsonl`、`pg-sampler-summary.json`、`oracle.json`、
  `oracle.log`、`db-oracle.json`、`clock-offset.txt`、`nginx-access.log`、`topology-reset.log`、`cmd.sh`
  （完整复跑命令，绝对路径）。
- 跨 run：`s1-analysis.json`、`manifest-s1-678-sha256.txt`、本文件。
- 失败轮：`AUX-DEADLINE-678-S30/FAILED.md` + `deadline-drain.jsonl`（0 attempts 全程记录）。
- 凭据纪律：全部 run 目录 grep `cap678-candidate|cap678-proctor|auth-token=` 0 命中
  （凭据只经 docker exec env 注入）。

## 7. 复跑命令

见各 run 目录 `cmd.sh`（绝对路径，cwd 任意）；矩阵分析：
`python3 <research>/evidence/S1-SUBMIT/s1-analyze.py S1-SUBMIT-cross-pure-r1 S1-SUBMIT-same-pure-r1 S1-SUBMIT-same-pure-r2 S1-SUBMIT-same-overlay-r1 S1-SUBMIT-cross-overlay-r1`。
