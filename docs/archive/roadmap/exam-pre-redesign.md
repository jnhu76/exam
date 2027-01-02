# Exam 2.0 前的规划与未实施草案

> 仅供追溯。以下为 62fd35c9 的历史材料。任务顺序、产品承诺和实施状态均回到[现行文档入口](../../README.md)核对。

## 原 SPEC 的自适应降级草案

### 5.3 自适应降级（历史设计草案——未实现）

> **非当前行为**：本节是早期设计草案。系统中不存在自适应降级机制、
> 三档切换或对应阈值配置；答案保存始终遵循统一的版本化 / 幂等 / 冲突检测
> 协议（ADR-008）。保留原文仅作为设计历史。

原草案（未实现）：系统持续自检（CPU / 内存 / DB 响应时间），三档自动切换：

| 档位 | 触发条件 | 行为 |
|------|----------|------|
| **正常** | 资源充裕 | 答案即时持久化、统计即时算 |
| **省电** | CPU>70% 或 内存>80% 或 DB>500ms | 答案批量写入、心跳间隔拉长(30s→60s) |
| **极限** | CPU>90% 或 内存>95% 或 DB>2s | 仅核心考试 API、答案攒批(最多延迟10s)、非考试请求限流 |

关键原则：

- 降级不丢数据——答案仍然保证持久化，只是攒批写入
- 回弹要缓——必须先经过省电模式稳定一段时间
- 考生端无感——答题界面不受影响
- 三档通过 `.env` 配置阈值

**实时通信策略**：

- Phase 1：轮询优先（答案保存走 HTTP API，不依赖 WebSocket）
- Phase 2：WebSocket 增强（监考面板、实时状态推送）

## ADR review and optimization order

Review order is a **maintenance strategy**, not authority precedence. Prefer
low-coupling decisions first so difficult correctness work is not mixed with
basic documentation cleanup.

```text
1. README / global governance map
2. ADR-001..004 foundation subset                 <- first convergence group
3. ADR-007 and other remaining foundation details
4. Authorization / operations + client/content groups
5. Recovery / incident / proctoring group
6. Exam execution & correctness core (005/006/008) <- intentionally later
7. Reconcile relationships within each group
8. Reconcile cross-group dependency/conflict graph
9. Only then consider splitting, merging, or adding new root ADRs
```

The first foundation subset (ADR-001..004) is tracked by issue #471. ADR-007 is
in the same architectural group but is **not** implied to be reviewed merely
because 001..004 are converged.

## Historical closeout and future gate

```text
#516 Generic Runtime                  COMPLETE
   ↓
#552 Generic Production Hardening     COMPLETE
   ↓
#584 Post-#550 decision campaign     CLOSED — BOUNDED DISPOSITIONS
   ├─ #585 HTTP nginx ingress        SUPPORTED; TLS NOT ACTIVE
   ├─ #586 DB pool decision          KEEP_POOL_10; #668 deferred
   └─ #587 login CPU decision        CLOSED_WITH_DEFERRED_EVIDENCE

Separate future High-Assurance lane (NOT automatically authorized):
#315 device/session binding
   ↓
#316 secondary identity verification
   ↓
#317 continuous monitoring
   ↓
#293 final Controlled / Strict composition
```

[#584](https://github.com/jnhu76/exam/issues/584) is **closed historical
decision evidence**, not current execution authority. Its final record
distinguishes supported HTTP ingress and the KEEP_POOL_10 decision from
unproven production-hardware, multi-instance, >S200, and windowed-login
capacity. [#587](https://github.com/jnhu76/exam/issues/587) does **not**
certify a sustainable login arrival rate or mixed-workload QoS. If a concrete
deployment needs that assurance, open a dedicated measured-evidence task.
Account/admission session continuity is separately designed in
[#645](https://github.com/jnhu76/exam/issues/645).

[#293](https://github.com/jnhu76/exam/issues/293) remains OPEN as the
High-Assurance readiness umbrella, **NOT STARTED**. Execution ordering and
profile commitments still require an explicit human decision plus evidence
for #315–#317 (or a reviewed reduction of promised features).
Independent programs such as [#678](https://github.com/jnhu76/exam/issues/678)
own their own scope; none silently succeeds #584 globally.


## Post-MVP Work Index

> Coarse navigation only. GitHub owns live Issue state; each specifically
> authorized **OPEN** Issue owns its own execution scope and ordering.
> Closed [#584](https://github.com/jnhu76/exam/issues/584) is historical
> evidence, NOT current execution authority.

## Program / convergence

- #584 Post-#550 deployment/performance decision campaign — **CLOSED with documented NOT_PROVEN residuals** (#585 HTTP nginx, #586 KEEP_POOL_10, #587 deferred capacity proof).
- #552 Generic Production Hardening roadmap — completed historical execution authority (closed after the #550 capacity re-proof).
- #516 Generic Runtime Completion — completed historical phase boundary.
- #320 Dedicated email-worker process boundary — bounded KEEP vs CONVERGE decision (CONVERGED; delivery moved in-process, ADR-011 §23).

## Generic product completion

- #297 Staff invitation + Email password reset + account lifecycle.
- #298 Permission registry + permission audit + audit-log search/export UI.
- #301 Rich-text / WYSIWYG V1.
- #291 Additional exam timing modes — generic Phase A plus later high-assurance portion.
- #294 Question / option randomization.

Teacher→Course (#286) and Grader→Exam (#296) are completed scoped-role slices
and are intentionally not listed as future work. The former final-answer submit
barrier tracker #302 is closed and likewise not part of the executable queue.

## Stabilization / product quality

- #341 Deterministic Simulation Testing experiment for attempt lifecycle races.

The UI design-system migration (#305), responsive closeout (#306),
accessibility closeout (#307), and long-text/metadata components (#308) are
**CLOSED** — they are listed for navigation only, not as open work. Current
UI visual-system authority lives in [`docs/standards/ui-system.md`](../../standards/ui-system.md)
and [`docs/ui/visual-foundation.md`](../../ui/visual-foundation.md).

## High-Assurance exam capabilities

High-Assurance is a **future capability lane requiring explicit adoption**.
Closure of #584 is not proof that Controlled/Strict is implemented or an
automatic start signal. Remaining runtime requirements are:

- #315 Device/session binding runtime.
- #316 Secondary identity verification.
- #317 Continuous monitoring policy/runtime.
- #293 Controlled / Strict high-assurance readiness umbrella and final composition.

Completed generic-runtime foundations such as #292 (durable operational
admission), #303 (Proctor Recovery Center), and #304 (System-generated
incidents) are historical prerequisites, not remaining High-Assurance work.
#294 randomization is independent capability evidence and is not a substitute
for #315/#316/#317.

## ToB integration / platformization

Scheduled only after the generic edition is completed and stabilized:

- #309 Pass-to-proceed API + service tokens / API keys.
- #310 Signed, retryable, audited webhooks.
- #312 External log shipping.
- #313 Custom roles from the capability catalog.
- #311 Multi-tenant platformization and isolation model.

## Decision-gated work

- #295 Managed desktop / lockdown runtime adoption.
- #311 Multi-tenant adoption requires its scale/isolation decision before implementation.
- #313 Custom-role generalization remains evidence-gated even though it is scheduled future work.

Redis responsibilities beyond the accepted shared baseline remain subject to the
relevant ADR decision gates. A roadmap summary never turns a decision-gated
idea into implementation authority.

## Usage rule

When selecting work:

1. select a specifically authorized OPEN Issue; a closed roadmap such as
   #584 cannot supply active global ordering;
2. use that Issue's body, checkpoints, and any explicitly approved parent
   ordering as the execution contract;
3. reconcile that contract with current master before editing;
4. update the Issue when scope, root cause, contract, or disposition changes;
5. use this file only to navigate the portfolio, never to infer live Issue
   state.
