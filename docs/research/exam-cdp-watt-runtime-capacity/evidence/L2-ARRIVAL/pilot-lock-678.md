# W5 容量基线 · P2×S20 pilot 发射校准记录（#678）

状态：**PILOT（校准轮，不入正式统计；PROTOCOL §9.1）**。战役：#678 容量基线（master `775a8c67`）。
登记文件：[`../W5-registration.md`](../W5-registration.md)（先登记口径、后正式实验；本文件只记 pilot 事实）。

## 执行台账

| run | 结果 | 原因（R2 保留） |
| --- | --- | --- |
| L2-PILOT-P2-S20-678-r1 | FAILED | topology reset 内 seed `--phase=db` 连库时 PG 仍处启动恢复期（57P03 the database system is starting up）；dev compose 容器在 21:07–21:12 (CST) 间被外部重启，`pnpm db:up` 返回时容器 Starting 未 healthy。已修复：topology.sh 增加 `wait_db_ready` 门（commit `2be87f7c`），等待 compose 自身 pg_isready healthcheck 转 healthy |
| L2-PILOT-P2-S20-678-r2 | FAILED | source IP pool too small——同一次外部 Docker 事件把 `exam-cap-driver` 容器杀掉（Exited 255，辅助 IP 随 netns 消失）。`sources.sh down && up --sources 200` 重建（201 地址）后恢复 |
| L2-PILOT-P2-S20-678-r3 | **PASS** | 本记录对象 |

失败轮 r1/r2 目录按 R2 原样保留（FAILED.md + topology-reset.log），不删除、不吞错。

## r3 配置（canonical run law，与 #900 L2 pilot 同形）

- 命令：`l2-run.sh --run-id=L2-PILOT-P2-S20-678-r3 --profile=p2 --n=20 --topology=direct --scenario=full --reset=1 --pair=1`（run 目录 `cmd.sh` 为复跑命令；工作树为 `/home/hoo/Source/exam-worktrees/exam-678-capacity`）
- R1 完整重置：loud DROP/CREATE `exam_550_e2e`（name-guard 内）→ migrate → canonical seed → 400 合成考生/11 场/12 题/2 proctor → fresh API（APP_MODE=production、limiter ON、池 10、REDIS_MODE=optional、CAPACITY_RESEARCH=1、随机 JWT、TRUSTED_PROXY_CIDRS=172.28.10.0/24+127.0.0.1）→ nginx:1.30.5-trixie (127.0.0.1:8080)
- 到达表：seed=9001021，flow=mix，b-share=0.1，P2 尾部集中（240s 窗，≥80% 压缩末 30s），from=0；T-DIRECT 每考生独一源 IP（172.28.10.10+k）
- headSha：`2be87f7cf8d7147b36b7e59a53b5e1a58d822a39`（容量分支）

## r3 结果（l2-metrics.json / driver.json / db-oracle.json，逐项亲读）

**四级计数（PROTOCOL §5.1）**：planned=326 = actuallySent=326 = gotResponse=326；login 会话 20、受保护调用验证有效 20；丢样（driverDropped）=0。

**登录**：20/20 独立成功（DB oracle：login.success distinct candidates=20、distinct IPs=20、loginFailure=0）；p50/p95/p99/max = 55/65/65/65 ms；窗口内最后 login 完成 236.781s（P2 到达表设计内）。拒绝分类：429/401/503/网络层失败/超时 全 0。

**业务 oracle**：attempts 20 全 `graded`；in_progress=0；auditTotal=103。

**进行中考生存活**（37 save + 17 hb + 20 start + 43 take + 20 submit 全部 0 失败）：save p99 56ms、heartbeat p99 27ms、submit p99 81ms（n=20，同报 max=81ms）。

**T6 driver 余量（l2-metrics.py:254-278 实现，判据与 PROTOCOL §8 一致）**：

| 判据 | 阈值 | 实测 | 判定 |
| --- | --- | --- | --- |
| driver 丢样 | =0 | 0 | PASS |
| driver CPU | <宿主 30%（20 核 → 单核刻度 <600%） | max 3（1-core 刻度） | PASS |
| 单核占用 | 无单核 >90% | max 3% 单核 | PASS |
| 发射滞后 p99 | <50ms | 2ms（max 3ms，over50=0） | PASS |
| **verdict** | | | **PASS** |

**API 侧**：进程 CPU 窗口 7850ms（wall 282.1s）、CPU/成功 392.5ms（S20 规模下固定后台循环开销摊薄基数小，仅观测，不与 S200 批次横比）、VmHWM 321MB、busy threads max 5（非主 4）、宿主 CPU 窗口合计 5,645s/20 核（≈稳态本底）。

## 校准结论

1. **发射链路在 P2×S20 校准点 T6 全绿**：四级计数全等、丢样 0、滞后 p99 2ms、driver CPU 余量极大。修复后的 harness（config 重建 + worktree 自定位 + PG 健康门）在 name-guard 研究库上端到端可运行。
2. **先前作废先例的边界**：#900 P3×S200 因 vpnkit 发射滞后 p99 525–757ms 作废（RESULTS §2.2）。本 pilot 是 P2（尾部集中，非同刻），不能据此推断 P3 大 N 可过 T6；S50 以上台阶的 T6 复核在正式 run 逐轮执行。
3. **参数锁定（沿用，未引入新候选）**：到达 seed=9001021 / flow=mix / b-share=0.1 / window 240s / tail 30s / from=0 / T-DIRECT 源 IP .10 起——全部为 l2-run.sh 冻结默认，与 PROTOCOL §4「pilot 只允许锁定参数空间内早已列出的候选」一致。
4. **driver `/me` 预检状态码缺口（盘点 §7 遗留，本轮核实仍在）**：`driver.mjs:416` 对 `/me` 用 `verify: () => true`、`:739` 统一标 `me-401-expected` 不校验实际状态码。T-DIRECT 本轮 0×429 无影响；正式 C1 引入「入口含预检和 429」分场统计时，必须在分析层从 `samples.jsonl` 的原始 status 分类（T-SHARED 69 个 `/me` 429 误标教训，RESULTS §2.3），或先修 driver 校验。
