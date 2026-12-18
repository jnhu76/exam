# ADR-030 — Candidate Identity, Admission Binding and Answer-Lease Device Takeover

## Status

**ACCEPTED (2026-11-26).** Owner 已对全部待裁决项（Q1–Q12、Q5.1/Q5.2、
C1–C4 与部署预设遗留项）逐项裁决并写回（裁决原文：
`/home/hoo/Source/exam-worktrees/task-645/Owner-裁决-2026-11-26.md`；
写回提交 `943ac3aa`），转 ACCEPTED 前文本缺陷（B1 审计动作、B2 导出口径）
已在同轮修复，独立复核（1 轮，零阻塞）通过后本 ADR 转为 ACCEPTED。裁决
语义以 Open questions 表"Owner 裁决"列与 D 条款落点为准；字母与行为描述
不一致处以行为描述为准。获准后义务仍然有效：首个切片按验收条款与 Owner
续跑顺序（先修文本 → 独立复核 → W2 验证通知推论 → W4 完整考试验收）
实施；EXSEM-019 纪律不变——能力登记（`admission.roster`、
`attempt.single_device` 进入 catalog/preset/漂移 oracle）完成前，不得声称
上述能力"已支持"。

2026-12-10 架构收敛修订（PR `#1089` / `#1091` 合并前架构重构依据）：
本修订不改变 D1/D2/D4/D5/D7 的既有语义裁决——同一 `candidate_profiles`
档案模型、同一 attempt/评分引擎、`candidate:<candidateId>` 审计主体、以及
部署级 `PRODUCT_CAPABILITIES_APPEND` 对 `admission.roster` +
`attempt.single_device` 的成对声明继续有效；仅对实现层的主体建模、会话
连续性、双主体互斥、考务读模型与执行守卫做架构收敛：

1. **修订 D3 主体建模。** 废除"将全局 `RequestContext` 扩展为
   `user | candidate_session` 联合类型并保留 `actorId: ""`"的实现要求；
   准入会话在认证边界直接解析为 `CandidateActor`，只对显式声明
   `candidate_runtime` 的路由开放。模块边界、`CandidateActor` 形状与
   `RequestContext` 净化见新增 **D9**。
2. **修正 D3 会话自然过期与 Cookie 策略。** `admissionSession.ts`
   （自然到期不踢出）与 `plugins/auth.ts`（到期硬 401）的实现冲突由
   单一策略权威 `ExamSessionPolicy` 收口：未绑定 attempt 的会话按兑换期
   限制新入场；已绑定未终态 attempt 的会话不因 `expiresAt` 到达而被 401
   踢出。
3. **补齐 D3 单浏览器双主体互斥与登出契约。** 废除 `#1091` 中"账号登出
   保留名册会话"的非对称行为；`redeem` / `recovery-claim` 遇有效
   `auth-token` fail-closed，账号登录清除残留名册 Cookie；`/auth/logout`
   对 `auth-token` 与 `admission-session` 执行服务端吊销，并清除全部相关
   Cookie；`attempt-lease` 仅 clear-only，不推进服务端代际（2026-12-11
   Owner 裁决）。
4. **补齐 D6/D8 考务读模型与执行守卫契约。** D6 增加
   `CandidateDisplayProjection` 与 exam-scoped `AdmissionConsole` 只读
   查询面（含 `lease_generation`）；D8 要求受保护 attempt 入口收敛为单一
   `AttemptExecutionGate`，策略关闭时零额外 DB 读，并消除 `heartbeat` 的
   租约 SQL 双权威。

本修订是 `#1089` / `#1091` 合并前重构与验收的权威依据；当前分支的
as-built 仍未满足 D9 与 D6/D8 的新增收敛条款，合并前必须完成重构并通过
Acceptance 13–17。

2026-12-11 Owner 拍板与合并前微调（对 2026-12-10 修订的收敛，不改变
D1/D2/D4/D5/D7）：

- **Cookie `Max-Age`**：`admission-session` 与 `attempt-lease` 均不设
  `Max-Age`（会话 Cookie）。
- **账号登录残留名册会话**：clear-only；登录只清 Cookie，不做服务端撤销。
- **登出 `attempt-lease`**：clear-only；只清 Cookie，不推进服务端租约代际。
- **技术修正**：D9.2 增加 `onAttemptCreated` 事务内钩子，承接 start 的
  `bound_attempt_id` 原子回填；D9.3 拆出 `authenticateAccount`、
  `authenticateCandidateRuntime` 与独立双主体会话端点；D3 的
  `ADMISSION_SESSION_ENDED` 改为按请求 Cookie 二分，消除存在性 oracle。

2026-12-12 修订（PR `#1095` 审查提出；Owner 已确认，见 [PR `#1096` 确认评论](https://github.com/jnhu76/exam/pull/1096#issuecomment-7653167815)）：明确 D7 回退条款
"**保留**已签发的租约行（不删除）"与运行期租约卫生行清理的关系。本修订只改动
**四处**：本 Status 段、Metadata 的 Date 行、D7 在 R1/R2 保留条款之后新增的
「租约卫生行的清理边界」段、Independent boundaries 第 2、3 项的承接方括注；
其余条款不变，不新增迁移。

2026-12-18 修订（#1097 Owner 裁决，见 Issue
[#1097](https://github.com/jnhu76/exam/issues/1097) 的裁决评论）：定界 Mode A
通用账号会话的在途连续性并同步登录清退边界。账号 JWT 保持固定 24h、不引入
滑动刷新 / refresh token / 考中续期；令牌在等待/作答中途自然到期时不作废
在途 `exam_attempts` 与已保存答案，受保护请求返回 `401 AUTH_REQUIRED`，重新
登录后恢复同一未交卷 attempt 继续作答（受考试截止时间与既有交卷规则约束）。
`POST /api/auth/login` 的 clear-only 清退补充：有效角色集合仅含 Candidate 的
纯 Candidate 账号登录（请求未携带 `admission-session` Cookie）保留
`attempt-lease` Cookie，使单端/租约考试的同浏览器重登仍持有同一 attempt 的
租约证明；其余登录（非纯 Candidate，含多角色账号，或携带 `admission-session`）
继续清除残留 `attempt-lease` Cookie，且登录路径仍不写租约表、不推进代际。本
修订只改 Status 段、上方 as-built 第 5 条、D3 登录清退段、范围声明与 Metadata
的 Date 行；其余条款不变。

以下为 PROPOSED 期间的历史记录（保留原文；其停止条款随本 ADR 的采纳
已满足，"不得据此实现"的限制由上文获准后义务取代）：

2026-11-23（PROPOSED 起）：本 ADR 为评审草案，不具约束力。在 Owner 显式
采纳（转 ACCEPTED）之前：

- 不得据此实现任何数据模型、Schema 变更、名册、准考凭证、作答租约或换机功能；
- 不得将本文件中的任何"获准后义务"引用为已支持能力（EXSEM-019 纪律）；
- 各待裁决项（§Open questions）须由 Owner 逐项裁决；裁决结果以 ACCEPTED 修订
  形式落回本文件后才成为权威。

2026-11-24 增量修订（均为 as-built 精确化与裁决面扩展，不改变任何决定方向，
状态保持 PROPOSED）：as-built 第 9 条按代码实查补全考生侧归属核对点全景
（save / take / heartbeat 三处事务内核对——其中 heartbeat 的"事务内"定性已被
2026-11-25 修订修正为事务外投影读 + 状态条件写；start 引擎入口 candidateId
绑定；restore 独立双路径——路由事务外投影读 + 事务内恢复命令，签名无
candidateId）；
D8 受保护入口表补 `client-events` advisory 行（归属链核验主体为 user）并新增
待裁决项 Q11；D6 读面清单补管理端候选搜索的 `users` EXISTS 第 6 处耦合，并将
"实现时全库重扫"义务化。同日评审退修：初版修订误将 restore 写为
`startOrRestoreAttempt` 同一入口，已按实查改为双路径事实（grep 全库证实该
命令唯一生产调用点为 start 路由 `attempts.candidate.ts:709`；restore 路由
`attempts.candidate.ts:1373` 直调 `restoreInterruptedAttempt`）。

2026-11-25 增量修订（独立语义/权限评审与四路代码追踪核证后的退修；仍为
as-built 精确化、关系声明修正与可实施性补全，不改变 D1 路径方向，状态保持
PROPOSED）：按代码实查修正 as-built——附件只经 `LoadAttemptResponse` 家族
（`GET /attempts/:id`、start、submit、restore）下发，take 快照结构上不含附件
且 SPA 无消费者；heartbeat **无事务**（事务外投影读 + 状态条件写，WHERE 不含
`candidate_id`）；restore 的 capability 不携带候选身份、事务内无 candidateId
复核，归属由事务外两次读与 attempt 行不可变身份建立；start 的 `in_progress`
resume 分支直接返回完整题面与已确认答案，且 start 是 READ COMMITTED。D6 的
"5 处 innerJoin" 数量成立，但耦合面还包含恢复面 `leftJoin` + fail-closed
503、own-scope 归属判据、`userId` 非空 wire 契约与写侧 `recipient_user_id
NOT NULL` 通知依赖。据此：关系声明改为 `amends ADR-010`（凭证会话考生主体）
与 `amends ADR-012`（具名的租约定性范围）；D3 增加 pre-attempt "准入会话"
权威记录与五场景 × 四阶段矩阵；D8 补齐换机新租约交付协议、受保护入口的精确
插入点与逐入口线协议、终态只读豁免、takeover 的截止对账/锁序/零补偿交互与
线性化契约；D2/D6 重扫义务改为按"引用 `candidateProfiles.userId`"分类；
Q4 增加"首轮限定无附件试卷"选项；Q11 修正"遥测归属不随绑定变化"的错误
表述；新增 Q12（换机授权默认范围）。

2026-11-25 第二轮退修（阻塞项复核；状态保持 PROPOSED）：把 save/submit 的
代际校验改为唯一可执行阶段——save 在 `saveAnswer` 的持久化分支注入
`assertWriteAuthorized()`（`prepareReconciledAttemptMutation` 的 reconciliation
写显式豁免），submit 区分 `graded` 纯幂等返回与 `submitted` crash-recovery
评分写（后者不得豁免）；定义 `session.reissue` 的新端 `recovery-request/claim`
交付，操作员控制台不可见明文令牌；把 disrupted 换机的 0 补偿改为在换机事务内
以 `compensation: "none"` 完成生命周期恢复（新端走 in_progress 幂等重建，
不撞"已有 outcome"fail-closed）；补充 `Scope.Candidate` runtime resolver 与
audit writer `resolveAuditActor(ctx)` 投影的实现义务。

2026-11-26 增量修订（Owner 裁决写回；随后转 ACCEPTED）：Owner 已对
Q1–Q12、Q5.1/Q5.2、C1–C4 与部署预设遗留项逐项下达裁决，全部裁决已落回
Open questions 表（新增"Owner 裁决"列，含决定内容与用户可见判据）与 D 条款
相应位置；选项字母与行为描述不一致处一律以**行为描述**为准（Q5.1=解绑为
获准能力而非推荐 i；Q11=c 而非推荐 b；C3=监考联系有权限 Admin 办理、执行
主体唯一为 scoped Admin；Q4-d 校验对象扩展为实际用于考试的冻结题卷并覆盖
两种启用顺序）。同轮修复转 ACCEPTED 前文本缺陷：D3/D4 补
`admission.roster.revoke`（名册行生命周期 register/update/revocation 闭环）
与 `candidate.binding.unbind` 审计动作（B1）；D1/D6 分开写候选档案导出与
成绩交付导出的对象与权限（B2）。独立复核通过后本 ADR 已于同日转 ACCEPTED
（见上）；D5 的 EXSEM §6 具名说明（B3）已随 ACCEPTED 文本落地。

2026-11-26 增量（能力组合缺口 2 选型写回）：W2 规划步把三个可表达性缺口
呈报 Owner（缺口报告：`/home/hoo/Source/exam-worktrees/task-645/W2/plan.md`
§7——缺口一 Standard preset `enabled` 整表引用、缺口二「明确启用名册的
部署」无配置形态、缺口三 per-exam 名册标记不存在）。Owner 裁决缺口 2 =
**（b）启动期静态追加清单**，保留 `standard` 与 `minimal` 两个预设（裁决
原文与续跑指令：
`/home/hoo/Source/exam-worktrees/task-645/Owner-裁决-缺口2-续跑指令-2026-11-26.md`）：
部署可在任一预设上以启动期静态清单显式追加 `admission.roster` 与
`attempt.single_device`，首轮仅开放这一对且必须同时声明两项；组合根负责
读取输入，领域 resolver 统一校验最终组合，配置重启后生效，无任何运行时
写入通道。缺口一（Standard `enabled` 从整表引用改为显式清单）随能力登记
先行落地——必须先于目录扩展交付，并以独立期望值回归证明：未配置追加项时
Standard/Minimal 各自的有效能力与 Web 投影与升级前完全一致，使普通
Standard 部署升级不会自动启用试点。入口语义见 D7 部署预设条款。

## Metadata

| Field | Value |
| --- | --- |
| Date | 2026-11-23（proposed；2026-11-24、2026-11-25、2026-11-26 增量修订、2026-12-10 架构收敛修订、2026-12-11 Owner 拍板、2026-12-12 租约卫生行修订、2026-12-18 #1097 连续性修订见 Status） |
| Decision owners | jnhu76 |
| Tracking | [#645](https://github.com/jnhu76/exam/issues/645)（产品问题）、[#678](https://github.com/jnhu76/exam/issues/678)（能力组合载体。本草案引用的设计素材原文出自其正文折叠的**工程演进基线 r3**（2026-11-20）§7.1/§7.2/§8；r4（2026-11-23）将该基线保留为历史依据，其现行验收口径是正文无编号的"#645 身份与换机"段，两者语义一致。下文引作"#678 r3 基线 §x.y"） |
| Related | #587（账号登录 Argon2 包络，正交）、#316（受控/严格入场的二次身份核验，`related`，不吸收其 scope） |

## Relationships

按 [`docs/adr/README.md`](README.md) 关系词表显式声明：

- **amends [ADR-010](ADR-010-scoped-rbac-architecture.md)**（具名范围：考生请求
  主体）— ADR-010 的 Actor 模型是 User 与 System Actor，授权是 capability ×
  resource。本 ADR 在**名册/凭证路径**上新增一个 org-anchored 的**考生凭证
  会话主体**（D3）：它不是 `users` 行、不是系统身份、不来自
  `user_role_assignments`，能力与归属由凭证 scope 限定在单场考试。ADR-010
  的 capability × resource、own-scope、反枚举 404 与资源隐藏对其余主体及该
  主体的非凭证范围继续有效。
- **depends on [ADR-010]（上述具名范围之外）** — 能力 × 资源关系的授权权威
  不变。本 ADR 不新增通用授权系统，不把名册凭证或租约变成影子 RBAC；租约是
  **作答会话持有证明**，不是权限来源，永不进入 `ctx.capabilities`。
- **amends [ADR-012](ADR-012-candidate-recovery-contract.md)**（具名范围：
  single-writer 的定性）— ADR-012「Concurrent-Client Semantics」把服务端
  active session/lease 列为协作式 UX 适配器，并冻结 "Single-writer control is
  a cooperative UX mechanism, NOT a security boundary"。本 ADR 在**受保护
  入口的持有证明**这一范围内把它升级为 post-auth 的 deny-only 会话持有因子：
  只拒绝、不授予，不替代版本权威，也不改变 ADR-012 的完整性结论。
- **depends on [ADR-012]（其余条款）** — 其 `Idempotent replay`、`Submission
  must be idempotent`、"Device takeover must invalidate or supersede the
  previous active writer"、"High-risk supervised device takeover may require
  operator approval" 与换机遥测事件词汇仍是本 ADR 租约与换机协议的上游决策。
  **D8 明确：租约/代际校验不得先于已确认回执的幂等 replay 与已交卷的幂等
  返回**，因此上述两条不变量不被修改。
- **specializes [ADR-021](ADR-021-exam-semantic-authority-adoption.md)**（即
  EXSEM 语料）— 本 ADR **依赖并细化 EXSEM-015**：`(organizationId,
  candidateId)` 仍是 attempt 的稳定历史归属权威（见 D1）。本 ADR 不 supersede
  任何 EXSEM 条款；`REPORTING_IDENTITY_POLICY` 与
  `AUDIT_GRADE_IDENTITY_POLICY` 保持原语义。Q6/Q10-a 已由 Owner 裁决采纳
  （2026-11-26）为冻结的准入证据（冻结范围=解释此次准入所需的最少名册字段），
  本 ADR 已按
  [`exam-semantic-boundaries.md`](../architecture/exam-semantic-boundaries.md)
  §6 记录具名、范围受限的说明（见 D5；只解释准入证据边界，不改变
  EXSEM-015 的归属句，也不产生报表身份重放）。路径②未被采纳（Q1 裁决①）；
  若 Owner 未来改选路径②（见 Q1），必须按同一 §6 程序走显式 superseding
  decision，不得以本 ADR 的修订悄悄替代。
- **related [ADR-022](ADR-022-product-capability-composition.md)** — 入场机制
  与 Deployment Product Profile 是正交轴：任何获准的入场机制都不得被固定为
  Minimal/Standard 的判别条件。但"正交"不等于"无需产品能力登记"：名册入场与
  单端作答成为受支持能力时，必须新增 `admission.roster` 与
  `attempt.single_device` 能力 id，并同步更新 catalog、preset 与漂移 oracle
  （见 D3/D7）。

## Context

### 产品问题（#645）

当前考生流是账号中心的：认证账号 → Candidate 档案 → enrollment → attempt。
真实部署还需要名册入场（考场/机房，考生已知但未必有账号）、临时参与与外部
系统联邦启动。#645 要求统一入场模型服务**同一条作答路径**，且明确禁止：

- 伪造成长期 `users` 行来冒充无账号考生；
- `candidateId = NULL` 扩散出的隐藏双语义；
- 用 `PERMANENT / ROSTER / EPHEMERAL` 之类单一枚举同时控制档案生命周期、考试
  报名与本次身份证明来源三件事；
- 学号/座位/URL 参数被当作秘密或持有证明。

#678 的工程演进基线（r3 §7.1/§7.2，被 r4 保留为历史依据；r4 现行"#645 身份与
换机"段同义保留）进一步把"身份归属路径选择"与"换机的提交顺序"定为本 ADR
必须裁决的两大决策面，并给出了建议默认值。本 ADR 将其成文化为可评审的决策
与待裁决项。

### As-built 硬约束（裁决输入；全部经当前 master 侧工作树代码核实）

以下事实构成本 ADR 的起点，任何裁决都必须解释如何对待它们：

1. **档案与账号强耦合。** `candidate_profiles.user_id` 为
   `NOT NULL REFERENCES users(id)`，并有 `(organization_id, user_id)` 唯一索引
   （`packages/db/src/schema/pg.ts`，`candidateProfiles` 表定义）。管理端
   `POST /candidates` 在同一事务内创建 User 行与档案行（`apps/api/src/routes/candidate.ts`
   的路由文档注释与其事务实现）。**当前不存在没有账号的档案。**
2. **成绩导出与管理读面经账号二次内联。** `listGradedByExam` 以
   `examAttempts → candidateProfiles → users` 双 `innerJoin` 组装考生展示字段
   （`packages/db/src/repository/attemptRepo.ts:758-770`）。一旦出现无账号档案，
   **无账号考生会在导出与成绩列表中结构性缺席**，而其 attempt、评分与终态投影
   完整存在；同一读面的 `total` 与 `stats` 走不 JOIN 的 `countGradedByExam` /
   `getGradedStats`，仍会把他计入，导致统计与列表自相矛盾（尾页可能为空）。
   该缺席今天是**不可达**的：`candidate_profiles.user_id` 是
   `NOT NULL REFERENCES users(id)`，只有 Q5 落地后才成为可达状态。同类问题还
   包括**写侧**：结果发布与报名在事务内写 `notifications.recipient_user_id
   NOT NULL REFERENCES users(id)`（`packages/db/src/schema/pg.ts:1439-1441`），
   无账号考生会使整场发布/报名回滚，而不只是"导出少人"（见 D2/D6）。
3. **审计 actor 无 FK，命令回执 actor 有复合 FK。** `audit_logs.actor_id` 是
   **无外键的非空 `text`**（表约束仅一个索引）。`attempt_command_receipts.actor_id`
   虽也是非空 `text`，但受**复合外键 `(organization_id, actor_id) →
   users(organization_id, id)`** 的数据库强制（`attempt_command_receipts_actor_fk`，
   已落迁移 `0028_attempt_command_receipts.sql`），且该表 `command_type` 被
   CHECK 限定为 `('force_submit', 'misconduct_mark')`——它今天是**工作人员
   命令**的回执表，身份图（跨机构 actor 不可入账）由 DB 强制。带可空
   `REFERENCES users(id)` 的 actor 仅存在于 `attempt_time_adjustments` 与
   `attempt_interruption_events`（记录工作人员动作）。因此"非 users 的审计
   主体"在 `audit_logs` **零迁移即可表示**；命令回执侧若要承载考生主体，必须
   放宽/改造该复合 FK 或另建结构化存储——且考生侧命令今天并不落此表——这是
   须呈报 Owner 的显式取舍（见 D4、Q3），不是零迁移。
4. **附件无服务端通道，且考生 UI 不消费附件。** `Attachment { url, type, name }`
   的 `url` 在契约里只是 `z.string()`（无 `.url()`、无 scheme/host 校验，
   `packages/contracts/src/question.ts:36-40`）；发布快照与 attempt 快照只复制
   **URL 字符串**，不冻结字节、无内容哈希（`examCommands.ts:105`）。附件随
   `toCandidateAttemptResponse` 出现在 `GET /attempts/:id`、`start`、`submit`、
   `restore` 的 `LoadAttemptResponse` 家族（`attempts.shared.ts:118`），但
   **考生实际消费的 take 快照结构上不含附件**（`attempts.shared.ts:210-262`），
   SPA 也不渲染（`TakeExamPage.tsx:1856` 硬编码 `attachments: []`）。API 层无
   任何上传/下载/代理/签名端点，附件字节从不经过本系统；原 URL 由出题人自由
   填写、指向外部宿主。因此换机后**已下发的 URL 无法由服务端收回**。
   `GET /attempts/:id` 与 start 响应也没有 `Cache-Control: no-store`（只有
   take 设置，`attempts.candidate.ts:940`）。
5. **账号会话无考试连续性特化（2026-12-18 #1097 定界）。** 登录签发 HS256 JWT、
   固定 24h 有效期，载荷含 `authEpoch` 吊销代际
   （`packages/auth/src/session.ts`）；无滑动刷新 / refresh token / 考中续期。
   通用账号令牌在等待/作答中途自然到期时不作废在途 attempt 与已保存答案；受
   保护请求返回 `401 AUTH_REQUIRED`；重新登录后恢复同一未交卷 attempt 继续
   作答（受考试截止时间与既有交卷规则约束）。
6. **单次身份令牌已有范式。** 员工邀请与邮件重置令牌：256-bit CSPRNG、仅存
   SHA-256 摘要、单语句 CAS 消费（`packages/auth/src/tokens.ts`），且其注释
   已论证高熵令牌用 SHA-256 而非 Argon2 是正确的。**这是准考凭证的现成机制
   范式**，但当前不存在任何考试凭证实体。
7. **准入事实已有载体。** `exam_admissions` 承载"该考生是否被允许 START"
   （唯一活跃成员 partial unique index；`docs/architecture/exam-runtime.md`
   §3.1.1，#292）。准入只管 START，不管重入。名册凭证必须与它收敛，不得成为
   第二套准入权威。
8. **合成审计主体已有先例。** 后台扫描器使用闭集合成 id（`system:deadline-scanner`
   等）+ 专用 Role + 编译期/运行期越界即抛（`packages/authz/src/systemActor.ts`）。
   这是"非 users 审计主体"的仓库内既有模式。
9. **考生入口的归属核对点已定位，但强度与事务边界不一。** save 与 take 在
   事务内、A 行锁之后核对 `currentAttempt.candidateId !== candidateProfile.id`
   （save 在 `prepareReconciledAttemptMutation`（含截止对账）之后、
   `saveAnswer` 之前，`attempts.candidate.ts:1073`；take 在截止对账**之后**，
   同文件 `:905`）。heartbeat **没有事务**：事务外
   `getOwnedAttempt` 投影读 + 单条状态条件写 `refreshLastActivityIfInProgress`
   （同文件 `:1266`、`:1271`），其 WHERE 只有 org / id / `status='in_progress'`，
   **不含 `candidate_id`，也没有任何代际谓词**（`packages/db/src/repository/attemptRepo.ts:490-496`）。
   start 的 candidateId 由事务外 `ctx.actorId` 派生后作为参数进入
   `startOrRestoreAttempt`，在 **READ COMMITTED** 事务内以 Enrollment 锁绑定；
   其 `in_progress` 分支**直接返回**活跃 attempt（含 `questionSnapshot`、
   `answers` 与附件 URL），不查准入（`packages/exam-engine/src/attemptCommands.ts:321-323`）；
   `disrupted` 分支转入恢复命令。restore 是独立双路径：`POST
   /attempts/:attemptId/restore` 先 preHandler `requireOwnAttempt`、再事务外
   `getOwnedAttempt`（`attempts.candidate.ts:1327`），事务内
   `lockEnrollmentAndAttempt`（`:1350`）后调用 `restoreInterruptedAttempt`
   （`:1373`）。该命令**签名无 candidateId/代际**，capability 只含
   `enrollmentId`/`attemptId` 与仓库亲和性（`packages/exam-engine/src/lockSeam.ts:37-45`），
   **不携带候选身份**，所以事务内没有 candidateId 复核；归属由 attempt 行的
   不可变身份反查 enrollment 加上事务外两次读建立。恢复有两条调用路径
   （restore 直连与 start 的 disrupted 分支），任何代际条件必须显式进入该
   命令并落在 A 锁之后、状态变更之前。
10. **"无账号档案"的耦合面不是单一 JOIN 缺席。** 除 D6 列出的 5 处
    `candidateProfiles.userId → users` innerJoin（`attemptRepo.ts:701,769`、
    `attemptGradingEntryRepo.ts:323,379`、`gradingQueueRepo.ts:49`）与 1 处
    `users` EXISTS 搜索过滤外，至少还有三类：①`recoveryRepo.ts` 三处
    `leftJoin(users)` 后对 `displayName === null` 直接抛
    `AuthzUnavailableError`（503 fail-closed，`:967-971`、`:1486-1490`、
    `:2464-2468`）；②管理端候选列表/PATCH 逐行 `findById` 失败即 503
    （按分页页失效），且 `ownAttemptCapability` / `examEligibilityCapability` /
    `scoreCapability` / `examEligibilityResolver` 的
    `ownerUserId === ctx.actorId` 判据会把无账号档案判为"非本人"（404/403）；
    ③wire 契约把 `userId` 声明为非空 UUID，且结果发布/报名通知在事务内写
    `recipient_user_id NOT NULL`（见第 2 条）。只按 innerJoin/EXISTS 重扫会
    漏掉 ①②③（D2/D6 据此改写义务）。
11. **租约/代际没有任何现存载体或并发机制可复用。** `exam_attempts` 列集合
    无 lease/generation 字段；attempt 没有"每 enrollment 至多一个活跃"的
    partial unique 约束（单活跃只由 Enrollment 行锁 + 同事务读保证，另有
    `(organization_id, enrollment_id, attempt_no)` 唯一兜底）；heartbeat 无
    事务；`attempt_command_receipts.command_type` 的 CHECK 只允许
    `force_submit`/`misconduct_mark`，其复合 FK 要求 actor 是 `users` 行。
    因此"加一个代际条件"实际需要新增列/表、条件写或锁内比较，并为换机命令
    选定回执与授权入口（D8）。

### 为什么现在决策

#645 的 21 条验收全部未勾选，其第 21 条明确要求：**设计经独立语义/安全评审前
不得实现**。#678 r3 基线 §7.1 建议优先评审路径①，r4 现行"#645 身份与换机"段
同义保留（"先评审身份 ADR：优先考虑稳定 `(organizationId, candidateId)`"）。
本 ADR 把路径①成文为决策，供 Owner 评审；同时保留路径②为显式 fallback 及其
supersession 程序。（2026-11-26：Owner 已采纳路径①，本 ADR 转 ACCEPTED。）

## Decision（ACCEPTED，2026-11-26）

### D1 — 稳定作答归属保持 `(organizationId, candidateId)`（路径①）

`candidateId` 继续作为 attempt 的稳定历史主体（EXSEM-015、
`CANDIDATE_IDENTITY_AUTHORITY = STABLE_ORGANIZATION_SCOPED_CANDIDATE_ID` 不变）。
本 ADR 对 EXSEM-015 **归属语义**的唯一细化是：

> **candidateId 的授予不再以先存在 `users` 行为前提。** 名册核验可以在不存在
> （或不使用）长期账号的情况下创建考生档案；"档案必有账号"从产品不变量降级
> 为一种可选绑定状态（D2）。

请求主体是另一个决策面（D3 的考生凭证会话），不在 EXSEM-015 的归属语义内，
也不能用"归属不变"推出"主体可省略"。

由此：

- attempt、答案、评分、回执的归属字段全部不变；
- 已有账号考生的历史数据零迁移；
- "临时身份不得污染机构级档案"通过**来源维度 + 授权入口**保证：无账号档案
  只能由获授权的名册/考务入口创建，其字段语义与账号档案一致（同一
  `candidate_profiles` 行类型，不建第二套"考生"表），但必须带来源标记
  （`account` / `roster`），管理端**候选档案**列表与候选档案导出默认只列
  `account` 来源，名册来源仅在按考试/名册视图下可见——该口径只约束机构
  候选档案总表，**不约束**成绩交付导出（后者必须包含无账号考生；两类导出
  的对象与权限分离见 D6，C4 裁决）；名册档案可经 D2 的认领流程绑定账号，
  绑定后来源标记保留（历史不重写）；两类档案的保留期一致（随考试与机构
  清理规则），不因"临时"而单独缩短或延长。

**不采纳**在本 ADR 中引入考试范围持久参与者并把 candidateId 降为映射（路径②）。
路径②保留为 fallback：若产品要求临时记录完全独立于机构档案（#678 r3 基线 §7.1 的
触发条件），则按 EXSEM §6 程序走显式 superseding decision（Q1）。

### D2 — 账号关联改为可选绑定，绑定单调

目标形状（获准后实现）：

```text
档案绑定状态：UNBOUND ──bind(proof)──▶ BOUND(account)   （单调性只约束普通考生路径）
特权更正：BOUND(A) → BOUND(B) 仅经显式授权命令 + 审计证据 + 二次复核
解绑（Q5.1 裁决）：授权人员核验后办理 BOUND → UNBOUND，特权命令，纪律同特权更正
认领（claim）已有档案：必须先通过归属验证，成功后也是一次 bind 事件
```

- 绑定是**显式状态转换**，不是隐式登录副作用；每次 bind/unbind/更正都是可审计
  事件（操作者、依据、前后指向）。
- 普通考生路径禁止 `BOUND(A) → BOUND(B)`；两个历史档案的归并走明确的归并决策
  （保留原记录 + 授权人员裁决），不做自动合并。
- 绑定不重写历史归属：`BOUND(A)` 期间产生的 attempt 永久归属该 candidateId，
  账号变化不追溯（D5）。
- **访问随当前绑定迁移（显式风险接受）。** 现有 own-scope 授权读的是**当前**
  `candidate_profiles.user_id`，因此一次 bind/认领之后，新账号会获得该档案
  名下全部历史 attempt（答案、成绩、client-events 引用）的 own-scope 访问权。
  这是本 ADR 的明示取舍，不是副作用：普通 bind（未绑定 → 绑定）不构成转权，
  因为原状态没有可被剥夺的账号读者；**特权更正（BOUND(A)→BOUND(B)）是高影响
  授予**，必须同时满足：显式授权命令、D5 的绑定事件证据、操作者与复核者分离，
  且审计记录前后指向；首个切片不开放自助认领，只做获授权人员核验（Q5 裁决 a）。
  2026-11-26 裁决把该取舍的两个边界写死：**C1=否**——特权更正后，新绑定账号
  按**原有成绩可见规则**访问历史答卷，不引入"逐次考务复核"门槛；**Q5.1=
  解绑是获准能力**——授权人员核验后可办理 BOUND → UNBOUND，解绑后**原账号
  失去**经该绑定查看该档案历史答卷（含成绩）的权限，档案回到"无可剥夺账号
  读者"状态；解绑与更正同样记录操作者、理由与前后指向（D5 账本）。
- **唯一索引与冲突解决。** `candidate_profiles_org_user_unique` 在
  `(organization_id, user_id)` 上；一旦目标用户已有本机构档案 P2，把 P1 绑到
  该用户会违反唯一索引。裁决：**拒绝**（`CANDIDATE_IDENTITY_CONFLICT`），不做
  自动解绑/归并；只有显式归并决定（保留原记录 + 授权裁决）才能消除冲突。
  `user_id` 可空后 PostgreSQL 唯一索引对 `(org, NULL)` 不生效，因此未绑定档案
  的去重**不能依赖该索引**：由名册行的注册键承担（`exam_roster_entries`
  的 `(organization_id, exam_id, registration_key)` 唯一；D3），同一名册行
  至多物化一个 `candidate_profiles` 行。
- **存量绑定回填（Q5.2 裁决）。** 迁移只放宽 `user_id` 约束：存量行保持原
  `user_id`，语义等价 BOUND，不回填 NULL、不要求重新认领；如需为存量生成
  绑定基线记录（D5 账本的起点），必须注明来源并只记录能从存量数据证明的
  事实，不得虚构绑定事件历史。
- **获准后的实现义务（数据模型决策见 Q5）**：解除
  `candidate_profiles.user_id NOT NULL`（或将绑定移入独立表），并核对**所有
  引用 `candidateProfiles.userId` / `candidate_profiles.user_id` 的位置**，
  而不是只按 innerJoin 模式重扫。至少四类必须逐点处置：
  1. **JOIN 缺席**：D6 列的 5 处 innerJoin（成绩/导出、监考两用、阅卷列表与
     计数、阅卷详情解析）；
  2. **leftJoin + fail-closed**：`recoveryRepo` 三处事故/恢复读面在
     `displayName === null` 时 503，以及管理端候选列表/PATCH 的逐行 503
     ——它们不是"缺席"，改造时必须定义无账号档案的期望投影（占位/可空），
     不得把 503 当作正常缺席；
  3. **归属判据**：`ownAttemptCapability`、`examEligibilityCapability`、
     `scoreCapability` 与 `examEligibilityResolver` 的
     `ownerUserId === ctx.actorId` 比较；无账号/凭证会话必须改为按
     `candidateId` + 会话 scope 判定，否则拿到租约也进不了任何入口；
  4. **wire 契约与写侧依赖**：候选 API 的 `userId: z.string().uuid()` 非空
     声明必须允许 `null`（或改用来源视图），且结果发布/报名通知在事务内写
     `notifications.recipient_user_id NOT NULL` —— 无账号考生会让整场发布/
     报名回滚，必须先定义"无账号跳过收件人写入或改写为无收件人事实"的语义，
     不得用吞错掩盖。

在本 ADR 的实现切片落地前，现有 `POST /candidates` 行为不变（获准后首个
切片按 D7 迁移顺序改造）。

### D3 — 名册入场、单场准考凭证与准入会话

名册入场是第二条入场机制（首个新能力切片：一场考试、一个考点、一个名册）。
它表示"某次考试接受了谁参加"；学号、座位等可预测值只用于**定位**名册记录，
不是秘密，也不是持有证明（#645：identity ≠ proof）。学号/座位/注册键是
**admission selector**；**admission proof** 只能是一次性高熵凭证。

**名册实体（获准后新增，Q10-a 的冻结载体）：**

```text
exam_roster_entries: organization_id + exam_id + registration_key（规范化后的
  学号/外部注册键）唯一；冻结的登记快照字段（登记时值，write-once）；
  candidate_profile_id（物化后回填）；status（registered/claimed/revoked）
admission_credentials: org + exam + roster_entry_id、token_digest（SHA-256，
  不存明文）、issued_at/expires_at、consumed_at、revoked_at、issued_by、
  operation_id；单语句 CAS 消费
```

**档案物化：** 名册登记（或首次兑换，取更早者）在**同一事务**内按 roster row
幂等创建 `candidate_profiles`（`user_id = NULL`、来源 `roster`），并把
`candidate_profile_id` 回填 roster 行；冻结登记快照只写在 roster 行，不改写
`candidate_profiles.fields` 的 live 语义。不得在每次请求时懒创建，也不得为
同一 roster row 物化第二份档案（roster 注册键唯一 + 回填 CAS）。

**凭证范围与机制范式（Q2 裁决 a）：**

```text
凭证范围 = organization + exam + 名册记录（roster entry/admission）+ 操作范围
不授予跨考试历史读取；不兑换成绩；不签发第二份活跃会话/租约
机制 = 高熵随机码 + SHA-256 摘要存储 + 单语句 CAS 消费（tokens.ts 范式）
不使用 Argon2：凭证是高熵能力令牌，不是低熵口令；#587 的口令包络不适用
```

**准入会话（pre-attempt 权威记录，获准后新增）：** 凭证首次兑换时，在**同一
事务**内 CAS 消费凭证并创建 `admission_sessions` 行：`organization_id`、
`exam_id`、`roster_entry_id`、`candidate_profile_id`、`token_digest`、
`issued_at/expires_at/revoked_at`、`bound_attempt_id`（start 时原子回填）、
`created_by_credential_id`。它是"已兑换、尚未创建 attempt"期间**唯一**承接
授权的记录，消除"开始后才绑定 attempt"与"首次兑换即签发租约"之间的空档
（租约是 attempt 级对象，会话是 attempt 之前的主体）。

**有效期与连续性的单一策略权威（`ExamSessionPolicy`，2026-12-10 修订）。**
`admissionSession.ts` 的默认到期计算与 `plugins/auth.ts` 的认证判定必须
共用同一 `ExamSessionPolicy`，禁止任一入口自行解释 `expiresAt`。策略明确
区分两个窗口：

- **兑换/新入场窗口：** 尚未绑定 attempt 的会话，以 `expiresAt` 限制新
  入场。默认值为 `closeAt + 30min`（迟到入场缓冲）；考试没有 `closeAt`
  时由策略常量决定。窗口结束后该会话不再允许新的 start/queue，并按结束
  态处理（受保护入口返回 `ADMISSION_SESSION_ENDED`）；已绑定的会话不再
  用于新入场，已绑定终态 attempt 的会话按结束态处理。
- **在考连续性：** 已绑定 attempt 且 attempt 处于未终态（`in_progress` /
  `disrupted`）的会话，只要 attempt 本身未过期（按服务器时间与冻结截止
  规则判定；无截止的 attempt 以非终态为准）且会话未被显式 `revoked_at`，
  candidate-runtime 认证边界（以及 `/auth/me` 的会话生命周期解析）
  **不得**仅因兑换期 `expiresAt` 到达而返回 401 把考生踢出。该规则覆盖
  考务临时延长 `closeAt` 的场景：会话的 `expiresAt` 可能早于延长后的窗口，
  此时 attempt 的截止时间是连续性权威，而不是发放时计算的会话到期时间。

自然到期只影响新兑换/新入场；显式撤销（凭证/名册/会话/租约）立即生效。
认证失败的错误码按**请求是否携带 admission-session Cookie** 二分，而不是
按数据库是否存在该会话二分：请求没有 `auth-token` 且携带
`admission-session` Cookie 时，无论会话未知、过期还是已吊销，认证失败一律
返回 `401 ADMISSION_SESSION_ENDED`；只有完全没有 `admission-session`
Cookie 时才返回通用 `AUTH_REQUIRED`。该二分不查询"该令牌是否对应一行"来
选择错误码，因此不构成存在性 oracle；新标签页在无 `sessionStorage` 时也能
100% 准确落到 `/admission/ended`。

**Cookie 持久化契约（2026-12-10 修订；2026-12-11 Owner 裁决）。** 会话
令牌在兑换响应中以 HttpOnly + SameSite=Strict cookie 下发（受限 kiosk
可用显式 header），**禁止放入 URL/query/body**；写请求另行要求同源校验
（`Sec-Fetch-Site` 等价断言）。`admission-session` 与 `attempt-lease`
均为**不设 `Max-Age` 的会话 Cookie**（浏览器进程退出即丢失）。这不是
缺陷，而是与 D8"拿不出当前租约须经考务重新核验"一致的有意契约：浏览器
进程退出后必须走考务恢复/授权换机，不得由客户端自行重建持有证明；公用
机房关闭浏览器后，下一人也不能直接接管上一个会话。

**会话重建（`session.reissue`）的交付——操作员不可见明文令牌：** 重建是考务
授权命令，但新会话令牌必须只落在新端设备，不能落在操作员控制台：
1. 新端在本地恢复页调用 `POST /admission-sessions/recovery-request`
   （未认证，仅提交 org/exam/registration selector）：服务器在**该浏览器**
   设置短期 HttpOnly `recovery-device` cookie，并返回 request id（不含权限；
   对不存在/已消费的名册行也返回同形响应，避免枚举）。
2. 考务在控制台核验名册后批准该 request id（`session.reissue`，审计旧会话
   撤销与新会话待交付）；服务器把待交付会话绑定到 request id + 设备 cookie，
   **控制台响应、审计 payload 与日志均不返回任何 token**。
3. 新端用 `recovery-device` cookie 调用
   `POST /admission-sessions/recovery-claim`：服务器设置新的
   `admission-session` HttpOnly cookie 并清除恢复 cookie。kiosk/header 模式
   允许在同一 claim 响应中**一次性**返回令牌给持有恢复设备 cookie 的该设备，
   不进入控制台。
禁止在操作员控制台执行会 Set-Cookie 的 reissue（令牌会落在控制台）；禁止
把会话令牌显示为可复制文本、URL 或日志。

**考生会话主体（amends ADR-010 的具名范围；2026-12-10 修订）：** 准入会话
是一个 org-anchored、考试范围的请求主体，**不是 `users` 行**。
candidate-runtime 认证边界在验证会话后直接构造 `CandidateActor`（D9），
而**不再**把
`RequestContext` 扩展为 `user | candidate_session` 联合类型，也**不再**保留
`actorId: ""` 语义。`CandidateActor` 只对显式声明 `candidate_runtime` 的
路由开放；账号专属路由、管理端路由与账号 Repo 继续使用强类型
`AccountRequestContext`（`actorId` 永不为空）。凭证主体不查 `users`、不查
`user_role_assignments`；其能力集固定为该考试范围内的 Candidate own-scope
子集（`ExamTake`、`AttemptViewOwn`、`AttemptStart`、`AttemptAnswerSave`、
`AttemptSubmit`、`AttemptRestore`、`AttemptHeartbeatSend`），定义在
`@exam/authz` 的单一常量中，并与凭证 scope 取交集。`/auth/me` 与
`/auth/logout` 是独立的双主体会话端点，不强制构造 `CandidateActor`；
其名册分支仍复用同一 `ExamSessionPolicy`（D9.3）。

- 所有 candidate 读入口（考试列表/详情、attempt 读面、结果面）对凭证主体
  只能返回本会话 `examId` 的资源；同一考生的其他考试、同场他人、其他机构
  一律不可达（`GET /candidate/exams` 只列该场，而不是该 candidate 的全部
  enrollment）；
- 归属比较统一使用 `attempt.candidateId === actor.candidateId` 且
  `examScopeAllows(actor.examScope, attempt.examId)`，不再要求
  `ownerUserId === actorId`，也不在下游读取 principal 的会话内部字段；
- 审计 actor 使用 `CandidateActor.auditActorId`（账号会话为 `users.id`，
  名册会话为 D4 的 `candidate:<candidateId>` 命名空间）；审计写入器不再从
  空的 `ctx.actorId` 推导主体。D4 的命名空间、actor/target 区分与
  `resolveAuditActor` 的"不得写空 actor_id"语义不变，只是输入收敛为
  `auditActorId`。

**单浏览器双主体互斥与登出契约（2026-12-10 新增；`#1091` 的非对称登出
行为在此废止）。**

- **禁止静默双主体共存。** `POST /api/admission-sessions/redeem` 与
  `POST /api/admission-sessions/recovery-claim` 在请求携带**有效**
  `auth-token`（可通过现有账号认证链：签名、未过期、用户可用、
  `authEpoch` 当前）时 fail-closed 返回 `409`，错误码为
  `ACCOUNT_SESSION_ACTIVE`，提示先退出当前账号，防止考务在同一浏览器
  误覆盖或混用身份。无效/过期 token 不构成双主体，按缺失处理；不得因
  残留的失效 Cookie 阻塞名册入场。
- **单浏览器单活跃名册会话（2026-12-11 显式化）。** 浏览器只持有一个
  `admission-session` Cookie。`redeem` / `recovery-claim` 在请求呈现
  **有效** `admission-session` 时 fail-closed 返回 `409
  ADMISSION_SESSION_ACTIVE`，不消费凭证、不覆盖旧会话；无效/结束/吊销
  Cookie 按缺失处理。进行中的考试因此不会被第二场兑换驱逐；切换名册
  考试必须先 `POST /api/auth/logout` 结束当前会话。不得提供无需求支撑的
  多会话切换器（YAGNI）。
- **账号登录清退名册残留（2026-12-11 Owner 裁决；2026-12-18 #1097 补充）。**
  `POST /api/auth/login`
  成功后，服务端主动清除可能残留的 `admission-session` Cookie；这是
  **clear-only**，不在登录路径服务端撤销名册会话，避免给登录引入名册表
  依赖和额外 fail-closed 故障面。浏览器不能在同一标签页静默回落到上一个
  名册考生。`attempt-lease` Cookie 的清退按登录主体区分：非纯 Candidate 登录
  （含多角色账号）或请求携带 `admission-session` Cookie 时继续清除请求呈现的
  `attempt-lease` Cookie；有效角色集合仅含 Candidate 的纯 Candidate 账号登录
  （无 `admission-session`）保留 `attempt-lease` Cookie，使单端/租约考试的同
  浏览器重登保留同一 attempt 的租约持有证明（#1097 Mode A 连续性；ADR-030 D8
  「账号 JWT 到期重登不改变持有证明」）。登录路径始终不写租约表、不推进租约
  代际。同一浏览器中前一位纯 Candidate 未登出、后一位纯 Candidate 直接登录
  时，前者的 `attempt-lease.<attemptId>`（及旧版裸 `attempt-lease`）不会被清除；
  服务端仍按 attempt 归属与租约证明校验持有者，不能借此越权作答，属于保留同
  浏览器重登连续性的可接受权衡。
- **登出清退（2026-12-11 Owner 裁决）。** 无论当前生效主体是账号还是
  名册会话，`POST /api/auth/logout` 对 `auth-token` 与 `admission-session`
  执行服务端吊销：`auth-token` 的 `authEpoch` CAS 与 `admission-session`
  的 `revoked_at` CAS 都在各自的所有权与幂等规则下执行；任一吊销无法
  持久化即 fail-closed 返回 `503`，且不得清除任何 Cookie（重试可幂等
  重放）。`attempt-lease` 为 **clear-only**：只清除浏览器 Cookie，不
  `revoked_at`、不推进租约代际。理由是：`auth-token` 或
  `admission-session` 一旦失效，孤立租约令牌本就无法通过认证；在
  `/auth/logout` 推进租约代际会把 account-session 反向耦合进
  attempt-lease 写事务，并让账号考生在同一设备"退出重登"后被迫找考务
  换机。成功后清除 `auth-token`、`admission-session`、`attempt-lease`
  全部 Cookie。禁止出现"退出账号后浏览器自动回落为上一个名册考生"的
  残留态。登出不是交卷：attempt 保持 `in_progress`、已确认答案与原截止
  时间不变；继续作答必须重新入场或走考务恢复/授权换机。登出路径的
  租约 clear-only 不是 D8 的考务 `revoke` 命令；后者仍是 Admin-only 且
  用于撤销他人的作答授权。
- **可判别的会话结束。** 请求没有 `auth-token` 且携带
  `admission-session` Cookie 时，受保护入口的认证失败（未知、过期或
  已吊销）一律返回 `401` + `ADMISSION_SESSION_ENDED`，供前端统一落到
  `/admission/ended`；只有完全没有 `admission-session` Cookie 时才返回
  通用 `AUTH_REQUIRED`。该二分按**请求携带的 Cookie** 而非数据库记录
  是否存在，因此不构成存在性 oracle；前端不得再依赖单标签页
  `sessionStorage` 猜测主体类型。

`ACCOUNT_SESSION_ACTIVE`、`ADMISSION_SESSION_ACTIVE` 与
`ADMISSION_SESSION_ENDED` 必须登记到错误码/OpenAPI 与前端分支；未登记即
视为未实现。

**凭证生命周期：** 核验发放（`issued`）→ 首次兑换（`consumed`，同事务创建
准入会话）→ 已消费凭证不兑换成绩、不签发第二份会话/租约 → 撤销（`revoked`）
后该凭证不可再被兑换。凭证有 TTL（`credentialTtlSeconds`，服务器时间权威）；
**自然到期只影响新兑换**（Q2 裁决）——已合法入场的考生可以继续等待和作答，
不受凭证 TTL 影响；显式撤销按 C2 的二分处理（见下）。过期或撤销后由获授权
人员**重发**新凭证（新 operationId、审计前后指向），重发
不是"复活"旧凭证。**"兑换成功但 start 失败"不是死胡同**：凭证已消费后，
授权由准入会话承接，start 可重试；只有会话被显式撤销或过期才需要重发。
准入会话的撤销/重建是独立命令（`session.revoke` / `session.reissue`），重建
同时撤销旧会话并写审计；不得通过重扫静态码隐式重建。重建令牌的交付见下节
（必须经新端 `recovery-request/claim`，不得落在操作员控制台）。
学号重号、复用、已有档案冲突由获授权人员处理；认领已有档案走 D2 的归属验证。

**撤销的二分（C2 裁决，2026-11-26）。** 名册路径上的"撤销"是两类命令：
撤销**未兑换凭证**只阻止新兑换，对已兑换产生的准入会话、admission 行与
租约零影响；撤销**当前作答授权**（S1/S2 的 `session.revoke`、S3 的租约撤销
（D8 `revoke` 模式））立即阻止旧授权继续受保护访问，但**不是交卷**：attempt
保持 `in_progress`、已确认答案与原截止时间不变。需要继续考试时，由 Admin
核验后**恢复授权**（S1/S2 经 `session.reissue` 重建准入会话；S3 重新办理
授权换机，见 D8）；需要提前结束考试时，走既有强制交卷流程
（`attempt.force_submit`）；到期仍按原截止规则收卷（系统身份收卷不受考生
授权状态影响）。

**授权入口（ADR-010 capability × resource × audit；不得只写"获授权"）：**

| 命令 | Permission / scope | 审计 action |
| --- | --- | --- |
| 名册登记/更正/撤销 | `ExamRosterManage`（`exam.roster.manage`），scope = `Scope.Exam` | `admission.roster.register` / `admission.roster.update` / `admission.roster.revoke`（B1：名册行 register/update/revocation 逐命令审计闭环） |
| 凭证发放/重发/撤销 | `ExamAdmissionCredentialIssue` / `ExamAdmissionCredentialRevoke`（`exam.admission.credential.issue` / `.revoke`），scope = `Scope.Exam` | `admission.credential.issue` / `admission.credential.revoke` |
| 准入会话撤销/重建 | `ExamAdmissionSessionRevoke` / `ExamAdmissionSessionReissue`（`exam.admission.session.revoke` / `.reissue`），scope = `Scope.Exam` | `admission.session.revoke` / `admission.session.reissue`（重建同时撤销旧会话并审计） |
| 档案绑定/认领 | `CandidateBindingBind`（`candidate.binding.bind`），scope = `Scope.Candidate` | `candidate.binding.bind` / `candidate.binding.claim` |
| 解绑（Q5.1 裁决） | `CandidateBindingUnbind`（`candidate.binding.unbind`），scope = `Scope.Candidate` | `candidate.binding.unbind` |
| 特权更正 | `CandidateBindingRebind`（`candidate.binding.rebind`），scope = `Scope.Candidate` | `candidate.binding.rebind` |

首个切片的默认授予是 **Admin-only**；Teacher 的 `ExamEnrollmentManage` 仍只
覆盖已有账号档案的 enrollment，不自动获得名册/凭证/绑定命令。**不得复用
`CandidateCreate`**（它在同一事务创建 `users` 行，与无账号档案冲突），也不得
把上述命令挂到 `attempt.force_submit` 等语义不符的能力上。Teacher/Proctor 的
scoped 授予是独立激活决定。所有新命令必须逐条登记 route registry 与
auditPolicy。

**`Scope.Candidate` 的运行时可执行性（实现义务）：** 现有 `ResolverKey`
声明了 `candidate`（`packages/authz/src/resolver.ts:61-78`），但
`ResolverRegistry` 未注册 candidate（`apps/api/src/plugins/authz.ts:66-76`
只注册 attempt/exam/course/question/incident）。因此绑定/认领/更正的
`Scope.Candidate` 授权今天**不可执行**。获准实现必须新增
`createCandidateResolver`（candidate_profile → org 链、resource id 解析、
404/403/503 映射，照现有 resolver 的拒绝语义）并在 registry 注册，route
registry 明确 `resolver: "candidate"`；否则这些命令只能退化为未登记的
ad-hoc 检查，等同于第二套授权入口。

**准入会话与 `exam_admissions` 的关系：** 准入会话是"持有证明 + 考试范围
授权"；`exam_admissions` 仍是"是否允许 START"的唯一准入权威。start 事务内
（Enrollment 锁之后）消费 admission 并与 attempt 创建原子提交；准入会话在
同一事务回填 `bound_attempt_id` 并铸造租约（D8）。两者不得合并，也不得互相
推导。

**等待期行为矩阵（五场景 × 四阶段；服务器时间为权威）：**

| 场景 | S0 兑换前（凭证已发放） | S1 已兑换未排队（会话存在） | S2 排队中（admission 行存在） | S3 attempt 已创建（租约存在） |
| --- | --- | --- | --- | --- |
| 凭证自然到期 | 凭证过期即不可兑换；考务重发（审计 + operationId） | 凭证已消费，到期不再影响；连续性由会话承接，**不踢出** | 同 S1；admission 行不受影响 | 不适用（凭证已退出） |
| 断线重连 | 重新出示未消费凭证 | 用会话 token 重连，仅刷新 lastSeen（绝对上限内，不重发凭证） | 同 S1；queue/status 用会话 | 持有租约者沿用原租约；无租约走"清 Cookie 重扫" |
| 主动撤销 | 撤销凭证，下次兑换被拒 | 撤销会话（必要时同时取消 admission 行）；下一个受保护操作被拒；审计 | 同 S1，且 admission 行进入取消/终止路径 | 撤销租约并推进代际（D8 `revoke` 模式）；旧端全部受保护入口失效；撤销 ≠ 交卷：attempt 保持 in_progress、已确认答案与原截止不变；继续考试由 Admin 核验后恢复授权（重新办理授权换机），提前结束走既有 `force_submit`，到期照常收卷（C2） |
| 清 Cookie 重扫 | 未消费，重扫可兑换 | 凭证已消费：静态码重扫**不得**铸造第二份会话；须考务核验后经 `recovery-request/claim` 重建会话（`session.reissue`，同时撤销旧会话） | 同 S1 | 账号路径由新端登录；名册路径先由考务经 `recovery-request/claim` 重建会话，再由新端发起 `takeover-request`；随后 D8 授权换机 |
| 授权换机 | 无 attempt 可换：命令返回 `no_active_attempt`，不推进代际 | 同 S0；改走 `session.reissue`（`recovery-request/claim`） | 同 S0 | D8 换机事务 |

**静态准考码与凭证的分层：** 可打印 QR/学号/座位只承载 selector（定位名册
行），本身不是秘密；高熵凭证单独交付（打印件上的独立码、考务终端展示，或
一次性链接转成手动输入），一次性兑换。拍照/复制得到的是已消费凭证，不能
重建授权。禁止把 selector 本身当 proof，也禁止把凭证放进 URL 查询参数。

**与产品能力的关系：** 名册入场登记为 `admission.roster`，与
`admission.account` 并列，不是 Minimal/Standard 的判别条件；是否在某个部署
默认启用由 ADR-022 的 resolved configuration 决定（D7）。

### D4 — 无账号考生的审计主体

考生侧命令回执与审计必须能把"经名册核验的考生"表示为一等主体，且：

- **禁止伪造成工作人员**（不写 `users.role` 行、不借用任何 staff actor id）——
  #678 r3 基线 §8 明令；
- **禁止把 candidateId 写入 `users` 外键**；
- 系统动作（截止收卷等）继续走 `systemActor` 闭集。

表示机制（Q3 裁决 a）：在 `audit_logs.actor_id`——无 FK 的非空 `text`
（as-built 第 3 条）——使用 `candidate:<candidateId>` 命名空间（与
`system:<scanner>` 同构）。但"同构"必须落实为**机制**，不是字符串约定：

- 新增 `candidateActorId` 模块：品牌类型、唯一构造器与解析器；运行时断言
  前缀匹配、后缀是 UUID、且 `candidate_profiles.organization_id` 等于审计行
  的 `organization_id`；越界即抛（照 `systemActor` 的模式）。
- **区分 actor 与 target**：`actor_id` 是动作执行者。工作人员对考生执行的
  动作必须 `actor = staff`、`targetType = 'candidate'` / `metadata` 指向考生；
  只有考生本人确实是执行者时（如 save 被接受、凭证兑换）才写
  `candidate:<id>`。不得把 staff 动作伪装成考生自述。
- **读侧与展示**：审计读模型以 `leftJoin(users)` 取 `actorName`，
  `candidate:<id>` 会得到 null；必须定义候选命名空间的展示规则（从
  `candidate_profiles`/`users` 解析可读名称，或显式渲染为"名册考生"），并且
  不得因 actorName 为空而丢行。
- **审计写入投影（不可绕过）**：现有 `requestEvent` 直接写
  `truncate(ctx.actorId)`（`apps/api/src/audit/auditWriter.ts:75-108`），
  `systemEvent` 亦然（`:137`）。`candidate_session` 下 `ctx.actorId` 为空，
  按现状会写出空 `actor_id`。必须在 audit writer 边界引入单一
  `resolveAuditActor(ctx)`：`user` → `ctx.actorId`；`candidate_session` →
  `candidate:<candidateId>`；system → 现有合成身份；并让 `recordAudit` /
  `recordAtomicHttpAudit` / 请求日志的 `actorId` 投影全部使用它（或日志显式
  记录 principal kind）。不得由各路由自行拼字符串，也不得在
  `candidate_session` 下继续读空的 `ctx.actorId`。
- **显式契约修订**：`docs/contracts/observability.md` 把 `actorId` 定义为
  "user id" / `system`/`deadline_scanner`，`security-model` 把
  `userId = ctx.actorId` 作为权威事实。D4 是对这两份文件的**具名修订**：新增
  `candidate:<candidateId>` 命名空间、运行时校验与读侧投影；修订随本 ADR 的
  ACCEPTED 文本一起生效，不得由实现静默扩展。
- **回执表分名**：`exam_answer_save_receipts` 是考生 save 的 replay 元数据
  （append-only、随 attempt 级联删除），不是本节的"命令回执"；
  `attempt_command_receipts` 是工作人员命令的 audit-grade 回执（复合 FK +
  `command_type` CHECK）。考生侧命令今天不落后者；若未来需要考生侧命令回执，
  按 Q3 在"放宽/改造复合 FK"与"另建结构化存储/列"之间显式取舍。不得把
  `candidate:<id>` 静默写入现有复合 FK 列——INSERT 会被数据库拒绝。
- 新增审计 action 必须登记到 `packages/authz/src/auditActions.ts` 闭集与
  auditPolicy（至少：`admission.roster.register`、`admission.roster.update`、
  `admission.roster.revoke`（B1：名册行撤销与登记/更正同列，生命周期闭环）、
  `admission.credential.issue`、`admission.credential.revoke`、
  `admission.session.revoke`、`admission.session.reissue`、
  `candidate.binding.bind`、`candidate.binding.claim`、
  `candidate.binding.unbind`（Q5.1 裁决）、`candidate.binding.rebind`、
  `attempt.lease.takeover`、`attempt.lease.revoke`）。
  既有 `AUDIT_GRADE_IDENTITY_POLICY = NOT_CURRENTLY_SUPPORTED` 不变（D5）。

时间调整与中断事件的 `actorId`（可空 FK users）语义不变——它们仍只记录工作
人员动作。本条款**不引入**"审计级历史身份重放"能力；边界见 D5。

### D5 — 历史归属与不可变身份证据

- **归属永不重写**：绑定、认领、特权更正、归并都不修改既有 attempt 的
  `candidateId` 或任何已冻结事实。
- **不可变身份证据（最小充分集，Q6 裁决采纳三件套）**：
  1. 名册行在入场时登记的标识字段（机构确认的参与者记录，write-once）；
  2. 凭证发放、兑换、撤销、准入会话与换机交接的审计记录（append-only）；
  3. 绑定/认领/更正事件账本（操作者、依据、前后指向）。账本默认由
     `audit_logs` 承载（action + metadata 记录前后指向）；若 Q5 选择独立
     绑定表，则由该表成为账本，不保留双写。
- **边界：这是准入/授权证据，不是报表身份重放。** 上述证据回答"谁在何时被
  授权进入这场考试、以什么身份被核验"，由审计与名册读写面使用；它**不**冻结
  `candidate_profiles.fields` 的字段定义，也**不**提供"按考试当时字段定义
  渲染姓名/资料"的读面，更不得导出为考生/报表身份投影。普通展示与报表仍读
  **当前**身份资料与字段定义（EXSEM-015 后半句、`REPORTING_IDENTITY_POLICY`
  不变）。因此：
  - `REPORTING_IDENTITY_POLICY` 不变；
  - `AUDIT_GRADE_IDENTITY_POLICY = NOT_CURRENTLY_SUPPORTED` 不变：本 ADR 没有
    新增任何"重建考试当时身份制品"的产品读写面；
  - 会把常量翻转的行为是：新增按历史字段定义渲染/导出的 API、报表或审计读
    面，或把名册冻结快照当作通用身份重放源。这些都必须另走显式决策。
- **EXSEM §6 具名、范围受限的说明（Q6/Q10-a 裁决的落地，随 ACCEPTED 生效）。**
  按 [`exam-semantic-boundaries.md`](../architecture/exam-semantic-boundaries.md)
  §6 的程序，本 ADR 对 **EXSEM-015 后半句**（"普通展示和报表读取当前身份
  资料与字段定义，不承诺考试当时身份的可重现性"）记录以下范围受限说明：

  1. **点名受影响条款**：EXSEM-015 后半句的读面边界（归属句——
     `(organizationId, candidateId)` 确定稳定历史归属——不在本说明范围内，
     原样有效）。
  2. **新增的写入侧语义（Q10-a 裁决）**：名册行（`exam_roster_entries`）在
     **入场时**冻结**解释此次准入所需的最少名册字段**（write-once 登记
     快照）；**生效时点 = 入场核验时刻**；**用途 = 解释此次准入与"当时是谁
     在考"的准入证据**，与凭证/换机审计、绑定变更账本（D5 三件套）共同
     构成准入/授权证据。
  3. **不替换的读面语义**：普通档案、展示与报表（成绩单、导出、监考与阅卷
     面的资料展示）**继续读取现行资料与字段定义**；本说明不提供"按考试
     当时字段定义渲染姓名/资料"的读面，也不得把名册冻结快照导出为考生/
     报表身份投影。
  4. **常量不翻转**：`REPORTING_IDENTITY_POLICY =
     LIVE_PROFILE_AND_LIVE_FIELD_DEFINITIONS_AT_READ_OR_EXPORT_TIME` 与
     `AUDIT_GRADE_IDENTITY_POLICY = NOT_CURRENTLY_SUPPORTED` **保持原语义**
     ——审计级身份重放仍不支持；会把 `AUDIT_GRADE_IDENTITY_POLICY` 翻转的
     行为（新增按历史字段定义渲染/导出的 API、报表或审计读面，或把名册
     冻结快照当作通用身份重放源）仍须另走显式决策。
  5. **未点名条款继续有效**：本说明不改变 EXSEM-015 归属句，也不影响其他
     EXSEM 条款。

  上述说明只解释准入证据的写入侧边界，是对 EXSEM-015 的**细化与具名登记**，
  不是 supersession。

### D6 — 结果交付默认值

首个切片的默认交付路径（#678 r3 基线 §7.1 建议值的成文化；r4 现行段同义保留
"首个无账号考生须有获授权的结果交付路径"）：

```text
交卷 → 本次交卷确认（所有考生，含无账号）
成绩定稿 → 发布门（EXSEM-018 权威不变；必须以 resultsPublishedAt 为前置）
无账号考生 → 由获授权机构人员经"面向考生交付"的发布门后导出线下交付
```

- **无账号展示投影单一权威（`CandidateDisplayProjection`，2026-12-10
  新增）。** 导出、成绩列表、阅卷队列、监考面板、候选档案列表/搜索、
  通知收件人展示与审计日志展示**不得**各自维护 `leftJoin(users)` +
  `?? "-"` 或空账号回退逻辑；必须统一调用单一读模型投影
  `CandidateDisplayProjection`。投影优先级固定为：
  1. 已绑定且同机构可解析的账号（`users.name`）；
  2. 无账号（`candidate_profiles.user_id IS NULL`）时读该考生所属名册行的
     **入场冻结快照**（D5/Q10-a）；
  3. 两者都不可得时，输出经 i18n 的显式占位（"名册考生"），不得用
     `"-"` 冒充姓名，也不得因投影为空丢弃整行。
  候选主体包括 `actor_id = candidate:<id>` 与 target 为考生的审计行；
  staff actor 的展示仍走账号资料，不因本条款改变。该投影必须同时服务于
  成绩交付导出（必须包含无账号考生，C4）与考务读面；任何新读面若需要
  考生展示字段，必须复用该投影，不得再写第二套 JOIN/回退。2026-12-10 as-built 的回退点包括
  `apps/api/src/routes/export.ts:162`、`scores.ts:289`、
  `gradingQueue.ts:135,285`、`apps/api/src/lib/proctorMonitoringService.ts:376`、
  `proctorService.ts:56`、`apps/api/src/routes/exam.ts:2183,2339` 与
  `packages/db/src/repository/auditLogRepo.ts` 的 `leftJoin(users)`；它们
  是重构清单的起点，不是第二权威。
- **考务操作读模型（`AdmissionConsole`）前置契约（2026-12-10 新增）。**
  在名册/单端作答试点可用前，必须提供 exam-scoped、Admin-only、只读的
  考务查询面，并逐条登记 `routeRegistry`（scope = `Scope.Exam`，resolver
  = exam；不得复用写命令 handler）：
  1. **名册条目列表**：`rosterEntryId`、规范化 `registrationKey`、入场
     冻结快照、`candidateProfileId`、当前凭证/会话摘要；
  2. **凭证状态列表**：`credentialId`、派生状态
     `issued | consumed | revoked | expired`、`issued_at/expires_at`、
     关联 `rosterEntryId`；**不得返回明文 token、`token_digest` 或可重放
     秘密**；
  3. **准入会话列表**：`sessionId`、`rosterEntryId`、`boundAttemptId`、
     状态、`issued_at/expires_at/revoked_at`；不得返回会话 token/digest；
  4. **活跃租约读面**：`attemptId`、当前 `lease_generation`、
     `holderKind`、`holderSessionId`（或可关联的会话 id）、`expiresAt`、
     是否活跃；不得返回租约 token/digest。
  该读面是考务刷新页面、换人或连续两次授权换机时定位 `sessionId` 与
  `expectedGeneration` 的唯一入口；E2E 与操作台不得依赖内存中上一次响应
  的 id 或隐藏缓存。读面与写命令共用同一 org/exam 授权边界；跨机构、
  跨考试一律 404/403，不泄露存在性。

- **发布门是交付前置，不是仅"成绩定稿"。** 现有管理端成绩导出
  （`GET /exams/:id/scores` 与 `GET /exams/:id/export/scores`）只校验
  exam finished / no unresolved / graded，**不检查 `resultsPublishedAt`**，
  且管理端全量视图按设计绕过 `resultVisibility`。因此不得把该管理端导出
  直接当作考生交付通道。实现义务：面向考生的交付（含线下）必须使用经过
  `resultsPublishedAt` 校验的交付面，或在 staff 交付步骤中显式校验发布
  状态并把该确认写入审计；发布前交付**不设例外**（2026-11-26 Q8/C4 裁决，
  此前"发布前交付例外"遗留项按此关闭）。
- **候选档案导出与成绩交付导出是两类对象，分别定义（B2；C4 裁决
  2026-11-26）。** 两类导出不得共用同一过滤口径：
  - **候选档案导出**：对象是机构候选档案总表（`candidate_profiles` 及其
    管理端列表/搜索/导出）；权限走候选管理能力（`CandidateView` 家族，
    Scope.Organization）；默认只列 `account` 来源，名册来源仅在按考试/
    名册视图下可见——D1 的来源过滤口径**只落在这里**。
  - **成绩交付导出**：对象是**本场考试**的全部应交付考生（账号考生与
    无账号考生，含名册来源）；权限是授权考务人员 + `resultsPublishedAt`
    前置（发布门）；**必须包含无账号考生，不得按来源过滤**。
  验收判据（C4）：同场安排账号考生与名册考生各一，核对成绩交付导出的
  名单与人数——两类考生都在、行数与统计一致。该分离消解 D1"默认只列
  `account` 来源"与验收第 7 条"导出包含无账号者"的口径冲突：前者只约束
  候选档案总表，后者由成绩交付导出承担。
- **获准后的实现义务：无账号考生必须出现在导出与阅卷工作面。** 已知的
  结构性障碍按四类处理（"5 处 innerJoin"的数量正确，但清单只是示例）：
  1. JOIN 缺席：`attemptRepo.ts` 两处（`listGradedByExam` 成绩列表/导出、
     `listByExam` 监考面板全状态列表）、`attemptGradingEntryRepo.ts` 两处
     （阅卷待办列表与计数）、`gradingQueueRepo.ts` 一处（档案+用户解析）。
     改 LEFT JOIN 时机构谓词必须移入 `ON`，否则 `NULL = org` 为 UNKNOWN，
     行仍被过滤（`recoveryRepo` 的 `leftJoin(..., and(join, org))` 是正确
     范式）；`candidateUser.name` 等未防护解引用必须同步处理。
  2. `leftJoin` + fail-closed：`recoveryRepo` 三处事故聚合/恢复上下文/
     事故队列在 `displayName === null` 时 503；管理端候选列表/PATCH 逐行
     失败即 503（按分页页失效）。必须定义无账号档案的期望投影，不得把
     503 当正常缺席。
  3. EXISTS 过滤：管理端候选搜索按 `users.name`/`users.username` 过滤，
     无账号考生结构性不可见；必须决定"名册来源不计入默认搜索/列表"还是
     "按名册字段搜索"。
  4. 归属判据、wire 契约与写侧依赖：own-scope 的
     `ownerUserId === ctx.actorId`、`userId: z.string().uuid()` 非空契约、
     以及结果发布/报名通知的 `recipient_user_id NOT NULL` 事务内写。
  上述清单是起草时点快照；实现时必须以**全库重扫引用
  `candidateProfiles.userId` / `candidate_profiles.user_id` 的位置**作为
  唯一口径（含 innerJoin、leftJoin、EXISTS、`==`/`===` 比较、按 userId 的
  等值查询、wire 契约与事务内通知写入），不得以"改 innerJoin"代替完整
  处置。改造时不得弱化机构隔离与发布可见性语义。
- 已消费的准考凭证不兑换成绩；自助查分默认**不开放**（Q8 裁决 a：首轮仅由
  授权人员在发布门后导出交付；若开放，另行核验并签发只读结果凭证，独立
  定义有效期与撤销）。
- 已有账号考生的查分遵循原有权限与可见性。

### D7 — 迁移顺序、租约上线与两段回退

迁移顺序（每步独立可验证，获准后按切片实施）：

```text
1. 收敛现有账号路径的主体解析与资源授权（不新增表）
2. 补可选绑定表示（来源维度、可空 user_id/独立表），按 D2 的四类清单核对调用者
3. 切换读取（导出、阅卷、监考、恢复、通知写入支持无账号档案）
4. 新增受保护路由与授权词汇（capability/scope/preset/audit action/route registry）
5. 开放名册档案创建、凭证发放与准入会话（仍不启用租约 enforcement）
6. 上线租约/代际：新增表与列（默认空）；在途 attempt 由首次授权请求签发租约，
   或按冻结策略一次性回填；先 shadow（只记录"会拒绝"）、再灰度 enforcement、
   最后全量
7. 最后才启用 requireSingleActiveDevice 的发布校验（draft 可编辑；已发布不可改）
```

**在途 attempt 的上线规则：** 部署时没有租约/代际的 attempt 必须被显式纳入
——要么在首个受保护请求按当前会话签发租约（该请求视为首持有），要么由运维
一次性回填；不得直接开启 enforcement 把在途考生锁在外面。上线前的 attempt
视为"代际 0"，旧端与新端都按代际 0 处理，直到首次换机推进代际。回退时：
R1 可整体关闭 enforcement 并**保留**已签发的租约行（不删除、不复活旧代际）；
R2 必须保留已开考人员的租约/会话校验与作答、恢复路径，只关闭新入场与凭证
发放；不得通过回退让已被换机撤销的旧租约重新可用。

**租约卫生行的清理边界（2026-12-12 修订，PR `#1095` 审查提出；Owner 已确认，见 [PR `#1096` 确认评论](https://github.com/jnhu76/exam/pull/1096#issuecomment-7653167815)）。**
上面的回退条款约束的是**回退动作本身**：R1 / R2 都不以删除租约行为回退手段，
已签发的租约行在回退时全部保留。运行期另有一条清理路径，它不是回退：

- 只删除"自然过期（`expires_at <= now`）且仍 active（`revoked_at`、
  `superseded_at` 均为空）"的行，且只发生在同代际重签发的路径内
  （`packages/db/src/repository/attemptLeaseRepo.ts:152-179` 的
  `revokeExpiredActive`）。唯一生产调用点是 `mint`
  （`apps/api/src/lib/attemptLease.ts:237`），而 `mint` 只在代际为 0 且不存在
  未过期活跃租约时到达（`apps/api/src/lib/attemptLease.ts:264-274`、
  `apps/api/src/lib/attemptLease.ts:297-300`）——被清理的正是"自然过期、等一次
  同代重签"的那一行。
- 必须删除而不是只标记：该行同时占用两个唯一键——
  `attempt_leases_org_attempt_active_unique`（部分唯一，
  `packages/db/src/schema/pg.ts:2308-2311`）与
  `attempt_leases_org_attempt_generation_unique`（非部分唯一，
  `packages/db/src/schema/pg.ts:2312-2318`）。只置 `revoked_at` 释放前者、仍占
  后者，同代重签会撞 (attempt, generation) 唯一键
  （`packages/db/src/repository/attemptLeaseRepo.ts:152-160`）。
- **已撤销行（`revoked_at` 非空）、已接管行（`superseded_at` 非空）与全部审计
  记录永不删除**：`revokeExpiredActive` 的谓词不匹配它们
  （`packages/db/src/repository/attemptLeaseRepo.ts:166-177`）。被清理的行不再
  承载任何持有证明；授权历史仍以 attempt、中断记录与审计为证据。

**两段回退门槛（每段都可独立退回而不破坏已提交事实）：**

- **R1（无账号数据出现前）**：新表示只有读侧扩展时，可整体恢复旧读取路径；
  此时不存在需要保留的新事实。
- **R2（首位无账号考生出现后）**：可以关闭新的无账号入场与凭证发放入口，但
  **必须保留**已开考人员的作答、恢复（restore）、会话/租约校验、阅卷与
  查分/交付路径——关闭入口不是撤销已接受的履约义务（与 ADR-022 D5 的
  downgrade 原则同构）。"恢复"在此同时包括作答 restore 命令与恢复操作所需的
  只读上下文；含无账号考生的机构若这些读面仍因 `users` 依赖 503，R2 不能
  声称成立。

回退不要求删除已提交事实（不可变），只关闭新写入入口。**部署预设已裁决
（2026-11-26，§5 模板外遗留项）**：首轮保留现有 Standard/Minimal 默认体验
（`admission.roster` 与 `attempt.single_device` 均不进入默认 preset，默认
部署体验不变）；名册入场由**明确启用名册的部署**试用；名册考试**同时启用
`admission.roster` 与 `attempt.single_device`**——两者是名册单端作答的组合
前提；沿用 ADR-022 现有**静态**能力配置（resolved configuration），不新增
动态机制。可表达性缺口已呈报并选型（2026-11-26，缺口 2 = **（b）启动期静态
追加清单**，见 Status 增量）：保留两预设，新增**唯一**一个启动期静态追加
清单输入（ADR-022 D4「bounded explicit configuration」分量的落地）——
首轮仅开放 `admission.roster` + `attempt.single_device` 这一对，且必须同时
声明两项；组合根负责读取输入，领域 resolver 统一校验最终组合，单项/未知项/
未开放追加的项/重复项在启动期报出具体原因（fail-closed：哪一项、什么问题）；
配置重启后生效，无任何运行时写入通道；不得绕过 ADR-022 另造第二个语义源。
任何默认启用变更仍必须同时更新 catalog、preset 与 ADR-022 的漂移 oracle。

### D8 — 作答租约（answer lease）与授权换机

**策略载体与适用范围。** "要求单端作答"是 per-exam 策略，必须落在已发布考试
的冻结配置里：新增 `controlFlags.requireSingleActiveDevice`（draft 期可编辑，
发布后随 `controlFlags` 冻结；已发布考试仍只允许改 `openAt`/`closeAt`），并由
发布期校验拒绝运行时无法履行的组合；**Q4 裁决 d（2026-11-26，含行为扩展）**
：首轮名册考试限无题级附件的试卷，校验对象是**实际用于考试的冻结题卷**，
且必须同时覆盖"先选名册再发卷"（校验在发布时）与"对已发布卷启用名册"
（校验落在启用名册/单端作答的命令上，按该考试已冻结的题卷执行）两种
顺序；普通账号考试继续按现行规则使用附件，附件下载撤销单列后续工作。
实现必须同步更新 `ControlFlags` 类型、
`UNSUPPORTED_CONTROL_FLAGS`、发布校验与能力登记。已创建 attempt 只受其创建
时的冻结策略约束，考试进行中修改配置不影响在途 attempt。该能力登记为产品
能力 `attempt.single_device`（D7、ADR-022 登记义务）。

**授权定性。** 租约是 **post-auth 会话持有因子**：只 deny、不 grant，永不进入
`ctx.capabilities`；任何有效租约仍须先通过 authenticate → capability +
ownership。它不替代 EXSEM-007 的版本/幂等/冲突权威，也不替代 EXSEM-008 的
冻结权威；**租约不承担答案完整性**（那是 EXSEM-007/008 的职责），只承担会话
持有，因此 ADR-012 的 "not a security boundary" 在完整性意义上仍然成立；
相对 ADR-012 的具名修改仅限"持有证明可拒绝访问"这一点，见 Relationships。

**租约对象（获准后新增存储）：**

```text
attempt_leases: organization_id + attempt_id（(organization_id, attempt_id)
  复合 FK → exam_attempts）、generation、holder_kind
  （account_session | admission_session）、holder_session_id、
  token_digest（SHA-256，高熵一次性令牌，不存明文）、
  issued_at/expires_at/revoked_at/superseded_at
每个 attempt 至多一个活跃租约（partial unique：revoked_at/superseded_at 为空）
租约的查询与写入一律带 org anchor；token 只在对应 holder 会话中兑换，
  绝不出现在 URL/query
```

**签发与持有：**

```text
签发：attempt 创建事务内铸造（账号路径绑定登录会话；名册路径绑定准入会话）；
  首并发只产生一个活跃租约（partial unique + CAS）
下发：start/claim 的响应以 Set-Cookie（HttpOnly + SameSite=Strict）下发租约
  令牌；响应体、前端存储与日志均不含令牌
有效期：活跃租约随 attempt 存活（终止/撤销/被取代才失效），不得设置短 TTL
  在作答中把持有者踢出；handoff 才是短 TTL 对象
持有：服务端以请求携带的租约令牌识别作答会话；令牌只经 HttpOnly +
  SameSite=Strict cookie（浏览器）或显式 header（受限 kiosk），
  禁止 body/URL/query；写请求另行要求同源校验（Sec-Fetch-Site 等价断言）
请求校验以"租约令牌 + 同一 attempt 归属"为准，不以 holder_session_id 相等
  为条件（账号 JWT 到期重登不改变持有证明）；holder_session_id 只用于
  handoff 目标绑定与审计
持有当前租约时：刷新、重连、扫码重试沿用原授权
拿不出当前租约时（清 Cookie、换浏览器、换机）：即使坐在原机位，
  也须经考务重新核验与授权交接
设备指纹、IP、扫码动作均不能证明持有原租约
静态准考码在有活跃租约时不得兑换出第二份活跃租约
```

```text
attempt_lease_handoffs: organization_id + attempt_id、request_id、generation、
  operation_id、target_session_id、expires_at、consumed_at
  （服务端一次性记录，不向操作员或不安全通道传输任何 bearer secret）
```

**授权换机（authorized takeover）协议：**

```text
1. 新端先用自己的会话发起换机请求（POST /attempts/:attemptId/lease/takeover-request，
   authenticate + 新端账号/准入会话）：服务器返回短时 request id（绑定
   attempt + 新端会话，不授予任何权限）。操作员控制台只看到/输入该 request id，
   不能代替新端持有租约。
2. 考务在目标 attempt 上执行换机命令（operationId + 预期旧代际 + request id +
   授权依据），同一事务内推进代际并创建一次性 handoff 记录：绑定
   org + attempt + 新代际 + operationId + request 对应的新端会话，短 TTL
   （默认 300 秒，服务器时间为权威）。handoff 不返回给操作员、不写入 URL，
   审计只记录 handoff id 与新旧代际。
3. 新端调用 POST /attempts/:attemptId/lease/claim（authenticate，
   Scope.Attempt）：服务端按 attempt + request id + 新端会话匹配未消费且未
   过期的 handoff，CAS 消费；成功后在同一事务内铸造新租约并把旧租约标记
   superseded。handoff 重放/并发兑现至多一次成功；会话不符一律按未持有处理。
4. 交接提交后旧租约立即失效；旧端后续请求按入口线协议被拒。
   handoff 过期未兑现时，attempt 停在"新代际、无持有者"：旧端不可恢复，
   新端只能重新发起 request 并由考务重发 handoff（同一 operationId 幂等
   返回原结果；新 operationId 可以再次推进代际）。不得让过期 handoff 把
   attempt 永久锁死。
```

**换机事务（EXSEM-014 + 规范锁序）：**

```text
Enrollment → Attempt → Exam **FOR UPDATE**（与 restore/scanner 同序）
→ ensureAttemptDeadlineReconciled（先对账；已过期则冻结为 submitted）
→ 终态（submitted/graded/voided）→ 返回 terminal，不推进代际、不生成 handoff
→ 否则核对状态（in_progress|disrupted）与预期旧代际
→ disrupted 情况：先在同一事务内以**显式零补偿**调用
   restoreInterruptedAttempt(..., { compensation: "none" })，期望代际 = 旧代际：
   写 restored outcome（eligibleSeconds = 0、无 adjustment）、不写 deadlineAt，
   完成 disrupted→in_progress；既有"已有 outcome 即 fail closed"保持不变
   （换机是本 episode 的首个 outcome 写入者）
→ 若该恢复的截止对账把 attempt 冻结为终态：提交该终态，**不推进代际、不生成
   handoff**，返回 terminal
→ 写 attempt_command_receipts（扩 command_type='lease_takeover'）仲裁 operationId
→ 推进代际 + 写 handoff 记录 + 审计（操作人、考生、依据、旧/新代际）
→ 刷新 lastActivityAt = greatest(lastActivityAt, now)
```

REPEATABLE READ 下 A 行上的并发修改以 40001 失败并由 `executeInTransaction`
整事务重试；重试后按新快照重新判定状态/代际，`(organization_id, operation_id)`
唯一约束保证同一操作只产生一次交接。两个针对同一旧代际的不同指令至多一个
生效，另一个进入冲突分支。

**零补偿恢复的幂等性：** 换机事务自己完成 `disrupted→in_progress` 并写入
零补偿 `restored` outcome（调用 restore 时传**旧/当前代际**作为期望代际），
因此新端随后的 `restore` / `start` 走既有的 `in_progress` 重建路径
（`reconstructInProgressOutcome`），不会再次进入 disrupted 分支、不会撞上
"已有 outcome"的 fail-closed，也不会触发 `bounded_grace`。若 episode 在换机
前已有 outcome（异常/半恢复状态），换机按既有规则 fail closed 并返回冲突，
不得推进代际。

**授权、审计与回执入口（ADR-010 受保护路由）：**

- 新增 `Permission.AttemptDeviceTakeover`（`attempt.device.takeover`），
  scope = `Scope.Attempt`；route registry 新增
  `POST /attempts/:attemptId/lease/takeover-request`（考生会话侧，仅生成
  request id）、`POST /attempts/:attemptId/lease/takeover`（staff，模式
  `handoff` | `revoke`）与 `POST /attempts/:attemptId/lease/claim`
  （考生会话侧，兑现 handoff）。`takeover-request` / `claim` 使用现有
  own-attempt 归属（账号会话）或凭证会话 scope，不需要 staff 权限；它们
  只产生/消费受限的一次性记录，不授予作答权。
- `revoke` 与 `takeover` 共用同一事务与权限：`revoke` 同样推进代际但不生成
  handoff（安全撤销，区别于交接）；两者都写审计
  `attempt.lease.takeover` / `attempt.lease.revoke`。**撤销当前作答授权的
  去向（C2 裁决 2026-11-26）**：`revoke` 后 attempt 保持 `in_progress`、
  已确认答案与原截止时间不变（不 void、不自动提交，撤销 ≠ 交卷）；需要继续
  考试时由 Admin 核验后**恢复授权**——重新办理授权换机（新端
  takeover-request → Admin 换机 → claim，铸造新租约）；需要提前结束考试时
  走既有强制交卷（`attempt.force_submit`）；到期仍按原截止规则收卷。凭证侧
  的撤销二分（撤销未兑换凭证只阻止新兑换）见 D3。
- `attempt_command_receipts` 复用为唯一 `(org, operation_id)` 仲裁者：迁移扩展
  `command_type` CHECK 到 `('force_submit','misconduct_mark','lease_takeover')`，
  `actor` 是 staff users 行（复合 FK 仍成立），`result_payload` 记录旧/新代际
  与 handoff 标识，`request_payload` 记录 attemptId + 预期代际。
- 首个切片的默认授予是 **Admin-only，且限定为对该机构和该考试有权限的
  Admin（scoped Admin；Q12/C3 裁决 2026-11-26）**；扫码、机位、IP 和现场
  监考身份均**不**自动授予接管权。现场没有 Admin 时，监考人员**联系有权限
  的 Admin** 处理（远程按 request id 批准与到场办理均兼容；执行主体始终是
  Admin，无任何自动授权）。Proctor 若需执行换机，必须经
  `proctorAccess` / preset 的显式授予（与 `attempt.force_submit` /
  `misconduct` 的 admin-only 现状一致），该授予是独立产品决定。

**失效边界 = 交接事务提交时刻。** 此后，该 attempt 的所有受保护入口都必须
校验当前租约。下表给出**精确插入点**，实现不得另择更早/更晚的位置：

| 受保护入口 | 代际/持有校验的插入点与方式 |
| --- | --- |
| 题面 / 状态 / 剩余时间读取（`GET /attempts/:id`） | `getOwnedAttempt` 之后、响应构造之前；代际与 attempt 内容必须来自同一快照语句或同一事务。状态派生面（`GET /candidate/exams`、`GET /candidate/exams/:examId`）对非当前持有者必须隐藏 attempt 状态/动作字段，而不是继续返回 |
| take 快照（`GET /candidate/attempts/:attemptId/take`） | A 行锁内、`ensureAttemptDeadlineReconciled` **之前**（避免非持有者触发对账写）；归属核对保持在现有位置 |
| 保存 | **唯一落点：`saveAnswer` 的持久化分支。** `prepareReconciledAttemptMutation` 的截止对账写**豁免**（它先于 replay 识别，且只执行规范对账，不写答案）；实现形状是 seam 新增可选的 write-authorization witness（路由在调用时注入 `assertWriteAuthorized()`），seam 把它放进 `mutationContext`；`saveAnswer` 在 `processSaveAnswer` 返回 `accepted && newAnswer && newReceipt` 的分支、写 `answers`/receipt 之前调用一次；replay/拒绝不调用。不得放在 seam 之前（会先拒绝 replay）或写之后（已写） |
| 心跳 | 经 `AttemptExecutionGate` 复用 `AttemptLeaseGuard` 的单一持有者判定；条件 UPDATE 只携带已证明的代际（与 org/id/status 同句），不得在 `attemptRepo` 复制租约活跃/令牌匹配的 `EXISTS`；零行时按归属已通过的前提分类 status 终态 vs 代际失效，返回对应线协议 |
| 恢复（restore） | 两条调用路径均须校验，且必须在 `lockEnrollmentAndAttempt` / `findByIdForUpdate` 之后、任何状态变更或补偿之前。期望代际必须是 `restoreInterruptedAttempt` 的显式输入（新参数）；同一签名新增 `compensation: "frozen" \| "none"`（既有两条路径传 `frozen`，行为不变；换机在 disrupted 情况下传 `none`，见换机事务） |
| 提交 | `submitAndGradeAttempt` 的 A 锁内。`graded` 是唯一纯幂等返回（无写），可先返回；`in_progress`/`disrupted` 在 reconciliation/submit 写**之前**校验；`submitted` 是 crash-recovery 评分写（会执行 `finalizeGrading`），必须在任何评分写之前校验——**它不是纯幂等返回，不得被豁免**。不得把代际条件塞进 `submitAttempt`（它无 candidate 参数且被惰性对账与截止扫描器复用） |
| start（新建 / resume / disrupted） | 三个分支都必须校验：新建分支以准入会话/账号会话为持有证明并在创建事务内铸租约；`in_progress` resume 分支在 A 锁内、返回 attempt 之前校验（该分支会返回完整题面、已确认答案与附件 URL）；`disrupted` 分支转入 restore，按 restore 规则校验 |
| 排队（`POST /attempts/:examId/queue`） | 名册路径要求准入会话（S1/S2）；账号路径沿用登录会话。不得用静态码或 candidateId 充当持有证明 |
| 附件读取 | 当前无服务端通道。**已交付的外部 URL 无法由服务端收回**；Q4-a 只能约束"新交付"（发布时导入服务端存储 + 快照改写为 opaque ref + 下载端点经租约/代际校验）。**Q4 裁决 d（2026-11-26）**：首轮名册单端作答限无题级附件试卷，校验对象为实际用于考试的冻结题卷，覆盖"先选名册再发卷"与"对已发布卷启用名册"两种顺序（见策略载体段）；普通账号考试附件规则不变；附件下载撤销单列后续工作。Q4-b/c 下该行不构成可撤销承诺 |
| 终态只读面（已交卷/已评分结果、`GET /scores/attempts/:attemptId` 的已发布结果） | **豁免**租约持有证明，但保留 authenticate + capability + ownership；租约不参与终态读取 |
| 客户端遥测（`POST /client-events`） | advisory 写入口。**Q11 裁决 c（2026-11-26）**：首轮名册客户端**停发**需要账号认证的 `client-events`——服务端对名册/凭证会话主体不开放该入口；现有账号路径维持 advisory 现状。名册路径的发证、兑换、撤销与换机事实由服务端审计承载，不依赖客户端遥测；名册路径无遥测是显式接受的能力缺口（裁决表 §6-C2） |

**受保护入口单一执行守卫（`AttemptExecutionGate`）与零开销短路（2026-12-10
新增）。** 所有受保护 attempt 入口（start / `GET /attempts/:id` / take /
save / heartbeat / restore / submit）必须经由同一个深模块
`AttemptExecutionGate` 接入 `AttemptLeaseGuard`；路由 handler 不得各自手写
租约接线、令牌读取或代际比较。Gate 的职责是：

1. 接收已认证的 `CandidateActor`（D9）、已加载的 `attempt` / `exam`、
   入口种类、presented lease token 与服务器时间；新建 start 分支允许
   `attempt = null`（尚未创建），Gate 不得为此额外预读；
2. 按上表的**入口特定插入点**返回持有者判定/代际 witness（例如 save 只在
   持久化分支调用，submit 的 `graded` 纯幂等返回先于 Gate）；Gate 不得把
   所有入口提前到 preHandler，也不得改变 save replay 与 submit 幂等顺序；
3. 在策略关闭或终态时短路。

**零开销短路（必须可测）。** 当
`requiresSingleDeviceAnswering(exam.controlFlags) === false`，或 attempt
已处于终态时，Gate 必须复用调用方已经加载的 `attempt` / `exam` 直接返回
允许/终态结论：**0 条额外 `exam_attempts` / `exams` / `attempt_leases`
查询，0 个额外事务**。普通账号考试（单端关闭）的 save/submit 不得因为
租约守卫多出任何 DB 往返；当前 `LEASE_POLICY_OFF_GUARD` 的零查询短路
语义保持不变，并由 Acceptance 14 证明。

**单一持有者判定权威。** `heartbeat` 必须复用 `AttemptLeaseGuard` 的持有者
判定（token digest、活跃租约、代际、过期时间的同一份逻辑），禁止在
`attemptRepo` 中以独立 SQL `EXISTS` 复制租约活跃条件。条件 UPDATE 可以
携带 Gate/Guard 已证明的代际谓词来保证并发推进后旧判定无法落笔，但不得
成为第二份持有者判定。`refreshLastActivityIfInProgressAndHolder` 当前的
`attempt_leases` EXISTS 是 as-built 的双权威，重构时必须删除并改由
Gate/Guard 提供判定；Acceptance 15 证明只有一份权威。

**混合场单端传染。** 当一场考试同时允许账号考生与名册考生入场，且
`requireRosterAdmission = true` 时，`requiresSingleDeviceAnswering` 对该场
所有考生为真：单端租约同样约束账号考生，而不只约束名册考生。产品文案、
考务读面与前端状态必须明确告知该场是单端考试；不得把单端提示只挂在名册
入场页。该传染性来自考试级冻结策略，不是按 principal 类型分支。

**检查顺序（不可重排）：** authenticate（401，不泄露）→ capability +
ownership（403/404；所有权失败一律 404）→ 持有证明/代际（旧代际 →
`LEASE_REVOKED`）。未知/不匹配的令牌与旧代际返回同一语义，不构成对他人
attempt 的存在性 oracle。

**分支语义与逐入口线协议：**

- `save`：HTTP 200 + `{accepted:false, reason:"LEASE_REVOKED"}`（扩展
  `SaveAnswerRejectReasonEnum` 与 OpenAPI/契约；前端停止该卷写入与重试）；
- `take` / `restore` / `start`（resume）/ `submit` / `heartbeat`：`409` +
  语义码 `LEASE_REVOKED`；
- **错误映射**：`assertWriteAuthorized` / 代际校验失败抛专用
  `LeaseRevokedError`（领域错误，不是通用 ValidationError）。save 路由捕获它
  并映射为 200 + `{accepted:false, reason:"LEASE_REVOKED"}`（不得冒泡成
  409/500）；其余入口由统一错误映射为 409 + `LEASE_REVOKED`。该错误必须
  登记到错误码/OpenAPI 与前端分支，未登记即视为未实现；
- **幂等返回与代际拒绝的精确顺序**：save 的 known-receipt replay
  （`answerProtocol.ts:202-235`）发生在 `prepareReconciledAttemptMutation`
  之后、持久化分支之前；replay 不调用 `assertWriteAuthorized()`，返回原
  accepted 结果（保持 ADR-012 `Idempotent replay`）。submit 只有 `graded`
  是纯幂等返回（无写），可先于代际比较；`submitted` 会执行
  `finalizeGrading` 写，必须先校验代际——`Submission must be idempotent`
  的含义是"不重复提交、不重建冻结答案"，不是"豁免评分写"。reconciliation
  写的豁免边界见下条；
- **reconciliation 写的豁免边界**：save 的
  `prepareReconciledAttemptMutation` 在 replay 识别之前执行，其截止冻结/
  评分是规范对账（EXSEM-013/014）且**不写答案**，因此 save 的 reconciliation
  写**豁免**持有证明校验——否则无法同时满足 ADR-012 replay 与代际拒绝；
  非持有者最多触发一次本应由扫描器执行的终态化，不能写入答案。submit 的
  reconciliation 不同：`in_progress`/`disrupted` 提交没有 replay 契约，
  代际校验必须在其之前；若对账已冻结则按幂等终态返回；
- **同代际内**，EXSEM-007 的版本/幂等/冲突协议与 `exam_answer_save_receipts`
  的 replay 元数据完全保留；租约只在写入并发边界多核验一个"当前代际"条件，
  不改变保存协议语义。不可变的 **staff 命令回执**仍只属于
  `attempt_command_receipts`，两者不得混称；
- 可验证为**该作答的旧租约** → 撤销分支：前端得到专用冲突响应后停止该卷的
  写入与重试，提示"本次作答已在另一设备继续"，忽略晚到的旧响应；
- 未知凭证或越权资源 → 继续走现有认证、授权与资源隐藏规则（不泄露存在性）；
- 服务端截止收卷以**系统身份**按领域规则执行，不受考生租约影响；提交入口的
  租约条件不得进入 `submitAttempt` 的通用语义（它被系统路径复用）。

**线性化（逐入口类型）：**

- 写入（save / submit / restore / start-resume / heartbeat）：A 行锁内比较，
  或把代际放进同一条条件 UPDATE 的 WHERE。REPEATABLE READ 下快照早于换机
  提交的锁定读以 40001 失败，事务重试后必然读到新代际并拒绝；READ COMMITTED
  的 start 在锁定读上直接看到最新已提交行。
- 只读（GET / take / 状态面）：代际与内容必须在同一语句或同一事务快照中
  读取（take 已持 A 锁；GET 需新增一次带代际的同快照读）。"请求开始"定义
  为该语句开始；在换机提交之后开始的请求一定看不到旧代际。
- 持有者判定只能由 `AttemptExecutionGate` / `AttemptLeaseGuard` 产生；
  入口不得用独立 SQL 复制租约活跃条件。条件写仍必须携带已证明的代际，
  使并发推进后的旧判定无法落笔。

**终态策略：** 终态 attempt 不参与换机（返回 terminal，不推进代际、不生成
handoff）；旧端先提交成功后，新端读取已交卷/已发布结果属终态只读豁免，
不受租约约束；旧端的提交重放返回幂等结果，不产生第二份冻结答案或评分
工作集。

**交错矩阵（每条交错逐格判定，替代"各自收敛"的性质描述）：**

| 交错 | attempt 终态 | 提交事实 | 旧端可观察 | 新端可观察 |
| --- | --- | --- | --- | --- |
| 旧端提交先，换机后 | submitted/graded；换机返回 terminal，不推进代际 | `submissionReason=candidate`，`submittedAt` 为旧端提交时刻 | 重放返回幂等结果 | 终态只读结果（发布门后） |
| 换机先，旧端提交前 | 代际已推进；旧端新写入/提交被拒 | 若对账已冻结则为 `deadline`；否则等待新端提交 | `LEASE_REVOKED` | 持有新租约，可提交 |
| 换机与截止收卷交错 | 先对账：已过期则冻结为 submitted，换机返回 terminal | `submissionReason=deadline` | 提交重放返回 `deadline_frozen` 幂等结果 | 看到终态，不再持有作答权 |
| 换机与手动提交并发 | A 锁串行化，先提交者决定终态 | 先提交者的 reason | 旧端要么幂等结果、要么 `LEASE_REVOKED` | 同左（按代际） |
| 旧端 save 与换机并发 | 提交前已接受的 save 保留为服务器确认答案 | 不产生第二份答案集 | 换机后新 clientSeq 被拒 | 可恢复已确认答案；未确认草稿不恢复 |

**与计时真相的交互（EXSEM-011/012、ADR-013）：** 换机事务刷新
`lastActivityAt`（`greatest`），使交接窗口不被心跳扫描器误判为断开；若换机时
attempt 已 `disrupted`，换机事务以 `compensation: "none"` 完成生命周期恢复
（0 补偿、无 adjustment、`deadlineAt` 不变），新端随后的恢复只重建既有
outcome，不会触发 `bounded_grace`。因此租约不引入新的计时真相；"要求换机
换补时"的激励被显式关闭（ADR-013 的 operator 信任分级在此具体化为零授予）。

**缓存与载体：** 所有返回 attempt/题面/答案/附件的考生响应
（`GET /attempts/:id`、start、take、submit、restore 与状态面投影）必须设置
`Cache-Control: no-store`。租约/准入会话令牌只走 HttpOnly +
SameSite=Strict cookie 或显式 header，禁止 URL/query/body 传递。

**与 ADR-012 的关系**：本条款把其"Device takeover must invalidate or supersede
the previous active writer / High-risk supervised device takeover may require
operator approval"具体化为上述事务、协议与入口清单；具名 amends 的范围见
Relationships。换机的遥测沿用其 `device_takeover_requested/succeeded/failed`
事件词汇与字段白名单；旧端交接后的 `client-events` 见 Q11。

### D9 — 模块边界、四模块分层与 CandidateActor 运行时汇合

本节是 2026-12-10 架构收敛修订的主体，不改变 D1/D2/D4/D5/D7 的语义裁决，
只规定实现层的模块边界与请求主体汇合方式。D3 的考生会话主体条款、D6 的
读模型条款与 D8 的执行守卫条款均以本节为前置。

#### D9.1 核心架构定性

系统不是"两套考试模块"，而是 **"两个平行的身份入口，一个统一的考试
运行时，一个正交的单端租约守卫"**：

| 逻辑模块 | 职责边界 | 输出 / 依赖方向 |
| --- | --- | --- |
| `account-session` | 账号登录、账号登出、密码/个人资料、通知/成绩自助读、`userId → candidateId` 解析 | 输出 `AccountContext`（管理/账号路由）与 `CandidateActor`（考生运行时） |
| `roster-admission` | 名册登记/更正/撤销、凭证签发/撤销/兑换、准入会话撤销/恢复、考务读模型（`AdmissionConsole`）、`rosterEntry → candidateId` 解析 | 输出 `CandidateActor`（考生运行时）；独立承载所有名册专属写命令与考务查询 |
| `candidate-runtime` | 考试列表、排队、开考、取题、保存答案、心跳、恢复、交卷 | **只消费 `CandidateActor`**，严禁感知"账号还是名册" |
| `attempt-lease` | 单端设备策略判定、租约铸造/持有校验、授权换机、`lease_generation` 管理 | 通过 `AttemptExecutionGate` 被 `candidate-runtime` 调用，严禁直接依赖 `roster-admission` |

表中 `AccountContext` 指 D9.3 的 `AccountRequestContext`（账号请求上下文），
不是第二个类型。下文统一用**账号认证（Account Auth）**指 `auth-token`
账号入口，用**凭证认证（Credential / Roster Admission）**指名册凭证/准入
会话入口；两者是平行的身份入口，不是两套考试模块。模块名是逻辑边界，
不是强制目录名。2026-12-10 as-built 的落点分别是：
`account-session` ≈ `apps/api/src/plugins/auth.ts`（账号分支）与
`apps/api/src/routes/auth.ts`；`roster-admission` ≈
`apps/api/src/routes/admissionRoster.ts`、`admissionRedemption.ts`、
`admissionRecovery.ts` 与 `packages/db/src/repository/admission*Repo.ts`、
`examRosterRepo.ts`；`candidate-runtime` ≈
`apps/api/src/routes/attempts.candidate.ts`、`attempts.shared.ts` 与
`apps/api/src/orchestrators/`；`attempt-lease` ≈
`apps/api/src/lib/attemptLease.ts`、`apps/api/src/routes/attemptLease.ts` 与
`packages/db/src/repository/attemptLeaseRepo.ts`。重构后目录可以调整，但
依赖方向必须保持单向：

```text
account-session ──┐
                  ├──▶ candidate-runtime ──▶ attempt-lease
roster-admission ─┘

attempt-lease 禁止依赖 roster-admission 内部实现或名册数据库表
```

#### D9.2 汇合接口 `CandidateActor`（截断差异的唯一边界）

一旦请求通过 `authenticateCandidateRuntime` 认证并生成 `CandidateActor`，
下游所有 `candidate-runtime` 路由、授权守卫与引擎编排**禁止**再出现
`if (ctx.kind === "candidate_session")` 分支：

```ts
export interface CandidateActor {
  readonly organizationId: string;
  readonly candidateId: string;
  readonly examScope:
    | { readonly kind: "all" }
    | { readonly kind: "single"; readonly examId: string };
  readonly eligibilityMode: "enrollment" | "session_scoped";
  readonly sessionRef:
    | { readonly kind: "account_session"; readonly id: string }
    | { readonly kind: "admission_session"; readonly id: string };
  readonly auditActorId: string; // users.id 或 candidate:<candidateId>
  readonly capabilities: readonly PermissionKey[];
  /**
   * Optional transaction-scoped hook supplied by the admission adapter.
   * Account adapter: absent/no-op. Roster adapter: mandatory; atomically
   * backfills admission_sessions.bound_attempt_id.
   * Runtime-only: never serialized, logged, or stored.
   */
  readonly onAttemptCreated?: (
    tx: TransactionDatabase,
    attemptId: string,
  ) => Promise<void>;
}
```

两种身份入口的固定映射：

| 入口 | `examScope` | `eligibilityMode` | `sessionRef` | `auditActorId` |
| --- | --- | --- | --- | --- |
| 账号认证（Account Auth） | `{ kind: "all" }` | `enrollment` | `{ kind: "account_session", id: deriveSessionId(jwt) }` | `users.id` |
| 凭证认证（Credential / Roster Admission） | `{ kind: "single", examId }` | `session_scoped` | `{ kind: "admission_session", id: admission_sessions.id }` | `candidate:<candidateId>` |

- **统一归属判定**：`attempt.candidateId === actor.candidateId &&
  examScopeAllows(actor.examScope, attempt.examId)`。
- `examScopeAllows(scope, examId)` 的语义固定为
  `scope.kind === "all" || scope.examId === examId`；不得由各入口自行实现
  第三种解释。
- **统一资格判定**：`eligibilityMode === "enrollment"` 校验
  `exam_enrollments` 行；`eligibilityMode === "session_scoped"` 校验
  `examScope` 匹配并允许入队时幂等收敛 enrollment，不再在
  `examEligibilityCapability` 中读取 principal 内部字段。该收敛只创建/
  确认 enrollment 行，不替代 `exam_admissions` 的 START 唯一准入权威
  （D3）。
- **能力子集单一权威**：名册凭证主体的固定能力子集定义在 `@exam/authz`
  的单一常量 `CANDIDATE_SESSION_CAPABILITIES` 中，禁止在
  `apps/api/src/plugins/auth.ts` 内联重复声明。账号主体的 `capabilities`
  仍来自 `user_role_assignments` 的 assignment authority，不得把名册固定
  子集用于账号主体。当前 as-built 的 `plugins/auth.ts:82-90` 内联能力
  数组是重构目标。
- `CandidateActor` 是认证边界的每请求产物，不落库、不作为 token claim、
  不由路由 handler 自行构造；含 `onAttemptCreated` 回调时不可序列化、
  不可跨进程传输、不可写入日志。不得把 `candidateId` 伪装成 `users.id`，
  也不得把 `CandidateActor` 降级为可空字段或字符串判别。

**`onAttemptCreated` 事务内钩子（2026-12-11 修正）。** start 路由当前
（`apps/api/src/routes/attempts.candidate.ts:909-915`）在创建 attempt 的
同一事务内调用 `bindAttemptIfAbsent` 回填
`admission_sessions.bound_attempt_id`；这不是认证读取，不能简单"收口到
认证边界"。替代方案是把该写操作作为 `CandidateActor.onAttemptCreated`
运行时钩子：

- **账号适配器**：省略或 no-op。
- **名册适配器**：必须提供；在 `roster-admission` 内部以 first-binding
  CAS（`bound_attempt_id IS NULL`）写入当前会话，不得由 candidate-runtime
  直接 import `admissionSessionRepo`。
- candidate-runtime 只在 start 的 attempt 创建/恢复事务内、start 实际
  返回的 attempt 行已存在且尚未提交时调用一次：
  `await actor.onAttemptCreated?.(tx, attempt.id)`。新建 attempt 完成首次
  绑定；resume/retaken start 走同一 first-binding CAS（同一 attempt 为
  幂等 no-op，不同 attempt 则冲突）。回调抛错使整个 start 事务回滚
  （fail-closed）；零行更新由适配器按 first-binding CAS 语义判定：已绑定
  到同一 attempt 为幂等成功，绑定到其他 attempt 或并发失败则抛错回滚。
  不得吞错或提交未绑定 attempt。
- 回调必须由认证边界以闭包绑定 `organizationId` / `examId` / session id，
  路由不得构造、替换或传参覆盖；它不是通用 SQL 逃生口，只允许执行 D3
  的 `bound_attempt_id` 回填。
- 名册 `CandidateActor` 缺少该钩子时，认证边界在构造时 fail-closed；
  账号 `CandidateActor` 允许无钩子。
- `CandidateActor` 因此必须定义在 API 运行时层（可依赖 `@exam/db` 的
  `TransactionDatabase`），不放入 `packages/domain`；若未来下沉，必须
  先把事务句柄抽象为 domain 拥有的 opaque seam，禁止 domain 依赖 Drizzle。

#### D9.3 认证装饰器收窄与 `RequestContext` 净化

- **撤销全局 `RequestContext` 联合扩散**：
  - 管理端、账号专属端路由与账号 Repo 恢复使用强类型
    `AccountRequestContext`（现 `UserRequestContext` 的收敛命名；
    `actorId: string` 永不为空，**禁止 `actorId: ""` 语义**）；
  - 底层通用 Repo 与审计写入器统一接收最小租户上下文（`TenantContext`
    的 `organizationId` + 已投影的 `auditActorId`；实现可扩展现有
    `packages/db/src/types.ts` 的 `TenantContext`），不再要求 Repo 读取
    `candidate_session` 判别字段；
  - `CandidateSessionRequestContext`（`packages/domain/src/types.ts` 中以
    `actorId: ""` 为核心的联合成员）在重构完成后删除，不保留兼容壳或
    双轨类型。审计主体改由 `CandidateActor.auditActorId` 提供；D4 的
    `candidate:<candidateId>` 命名空间与 target 区分不变。
- **显式声明路由主体域（2026-12-11 修正）**：认证边界分为三类，不得混用：
  - `fastify.authenticateAccount`：仅接受 `auth-token`，只产出
    `AccountRequestContext`（管理端、账号设置、通知等账号专属路由）。
    不解析 `admission-session`，不构造 `CandidateActor`。
  - `fastify.authenticateCandidateRuntime`：接受 `auth-token`（必须解析出
    非空 `candidateId`）或 `admission-session`，只产出 `CandidateActor`；
    仅挂载在考生作答运行时路由。没有 candidate profile 的
    Admin/Teacher/Proctor 账号不得通过该边界进入 candidate-runtime。
  - **独立双主体会话端点**：`/auth/me` 与 `/auth/logout` 使用独立的
    `resolveSessionPrincipal`（或等价生命周期 resolver），接受
    `auth-token` 或 `admission-session`，产出“账号会话 | 名册会话”的
    判别结果，但**不强制构造 `CandidateActor`**。Admin/Teacher/Proctor
    的 `/auth/me` 走账号分支；名册会话走会话身份分支；`/auth/logout` 以
    **可选模式**运行，无有效凭据不是认证失败，仍按现有契约返回 204 并
    清 Cookie。`/auth/me` 与 `/auth/logout` 的名册分支必须复用同一
    `ExamSessionPolicy`，不得另写 `expiresAt` 判断。
  - 现有通用 `fastify.authenticate` 由上述具名边界取代，不保留第三套
    入口或兼容别名。
  - `routeRegistry` 必须为每条路由显式声明允许的主体范围
    （`account` / `candidate_runtime` / `session_lifecycle` / `public`）。
    `/auth/me` 与 `/auth/logout` 声明 `session_lifecycle`；未声明
    `candidate_runtime` 的路由收到 `admission-session` 时一律按未认证
    处理。生产拒绝由实际挂载的边界执行；`routeRegistry` 只承担声明与
    一致性测试，不得成为第二套运行时授权。
- **`lint:arch` 静态边界守卫**：
  - 禁止 `candidate-runtime`、`attempt-lease` 及账号专属路由直接 `import`
    `roster-admission` 内部实现或名册数据库表（`exam_roster_entries`、
    `admission_credentials`、`admission_sessions`）；
  - 禁止在 `candidate-runtime` 模块（当前落点
    `apps/api/src/routes/attempts.candidate.ts`、`attempts.shared.ts` 与
    `apps/api/src/orchestrators/`）出现 `candidate_session` 判别分支；
  - 禁止在 `attempt-lease` 中读取 `candidate_session` 的 `examId` /
    `sessionId` 内部字段；它只消费 `CandidateActor.sessionRef` 与
    `examScope`。
  - 当前 `apps/api/src/routes/attempts.candidate.ts:52` 直接 import
    `admissionSessionRepo` 是 as-built 越界；start 路由
    (`:909-915`) 需要的不是读取，而是在创建 attempt 的同一事务内原子回填
    `admission_sessions.bound_attempt_id`。重构后由
    `CandidateActor.onAttemptCreated` 钩子在事务内完成：账号适配器为
    no-op，名册适配器在 `roster-admission` 内部执行 first-binding CAS；
    `candidate-runtime` 不再 import 名册 repo，也不出现 kind 分支。

#### D9.4 与既有裁决的关系

- D1/D2/D4/D5/D7 不变：同一 `candidate_profiles`、同一 attempt/评分引擎、
  `candidate:<candidateId>` 审计主体、部署级
  `PRODUCT_CAPABILITIES_APPEND` 成对声明继续有效。
- D3 的 `amends ADR-010` 具名范围不变：名册凭证仍是 org-anchored、
  exam-scoped 的请求主体；本节只把它在认证边界的表示收敛为
  `CandidateActor`，不扩大也不缩小其能力集。
- D8 的租约协议、换机事务、线协议与入口插入点不变；本节只要求这些入口
  通过 `AttemptExecutionGate` 接入同一 `AttemptLeaseGuard`。
- Q11-c 不变：名册客户端仍停发 `client-events`；`CandidateActor` 不改变
  该入口的主体范围。

## Independent boundaries（本 ADR 不吸收、不授权）

以下议题各有自己的权威入口，本 ADR 的采纳不预设其结论：

1. **答案保存协议自身的锁/并发优化（"保存去锁"，#678 r4 现行段列为
   "autosave 去锁另列性能候选"）。** 本 ADR 只在写入并发边界
   追加代际条件；EXSEM-007/008 的版本、幂等、冲突检测与交卷锁序
   （enrollment → attempt）原样保留。任何保存路径的锁结构调整由其独立议题
   决策，不得借本 ADR 落地。
2. **公开临时身份（#645 Mode C，provisional）。** 留待定义考试范围、保留期限、
   导出与查分规则后再裁（#678 r3 基线 §7.1）。本 ADR 的名册条款**不**预置公开链接
   入场；若未来要求临时记录完全独立于机构档案，触发 Q1 的路径②复审。
   （承接方：[ADR-031](ADR-031-provisional-and-federated-admission.md)（ACCEPTED）
   Mode C。）
3. **外部联邦启动（#645 Mode D）。** LaunchGrant、`(issuer, subject)` 绑定、
   JIT enrollment 与结果回传是独立设计与评审单元；本 ADR 不定义其 wire 格式，
   也不让名册凭证充当联邦令牌。
   （承接方：[ADR-031](ADR-031-provisional-and-federated-admission.md)（ACCEPTED）
   Mode D 与外部结果集成。）
4. **二次身份核验（#316）。** Controlled/Strict 入场的显式核验步骤与本 ADR 的
   凭证/租约正交；`related` 关系不吸收其 scope（#316 non-goals 明确
   "No device/session binding"）。
5. **#587 账号登录包络。** Argon2 口令验证的成本与运行包络不因名册/租约路径
   改变；反之，高熵凭证也不得被口令硬化语义拖累。
6. **附件资产存储与 Asset authority（`ContentDocumentV2`）。** Q4-a 的"导入
   服务端可控存储 + 快照改写为 opaque ref"需要资产实体、生命周期与回源策略，
   本 ADR 不定义该模型；Q4-d 是首轮显式避免引入该依赖的路径。附件 URL 的
   scheme/host 校验策略同样属于该独立设计，不得在租约入口里临时发明。
7. **自助认领/账号合并策略。** 首个切片只做获授权人员核验；联系方式验证码
   认领、两档案归并、批量名册导入的冲突策略是独立的产品/安全决定。本 ADR
   只规定冲突必须**拒绝**（`CANDIDATE_IDENTITY_CONFLICT`）而非自动解绑，
   不预判归并算法。

## Open questions（Owner 已于 2026-11-26 逐项裁决；字母与行为冲突时以行为描述为准。裁决已随 ACCEPTED 生效）

| # | 待裁决项 | 选项 | 推荐 | Owner 裁决（2026-11-26；含行为语义与用户可见判据） |
| --- | --- | --- | --- | --- |
| Q1 | 归属路径确认 | ① 保留 `(organizationId, candidateId)` + 账号改可选绑定（本 ADR 主路径）；② 引入考试范围持久参与者，candidateId 降为映射，分阶段迁移 | **①**。对 EXSEM-015 仅依赖+细化，历史数据零迁移；②须按 EXSEM §6 显式 superseding，且"迁移中只有一个权威、旧记录可读"的证明成本高。触发②的条件：产品要求临时记录完全独立于机构档案 | **①**。`(organizationId, candidateId)` 持续标识答卷归属，考生可以没有长期账号；后续认领、更正绑定和换机都保留原 `candidateId` 与原 attempt。可见判据：无账号考生出现在本场成绩列表与发布门后交付面；账号考生读面与改造前逐字段一致。语义落点：D1 |
| Q2 | 准考凭证载体 | a. 高熵随机码 + SHA-256 + CAS（tokens.ts 范式）；b. HMAC 结构化码（可离线校验但引入密钥分发）；c. 无码、纯考务人工核验 | **a**，首个切片单机制；与 #645 "高熵令牌用 fast hash/HMAC 而非口令硬化"一致，且复用已验证范式 | **a**。高熵单场随机码，服务端保存摘要，首次兑换使用原子条件更新；**自然到期只影响新兑换**——已合法入场的考生可以继续等待和作答；显式撤销按 C2 处理（D3 撤销二分）。可见判据：同一码第二次兑换被拒、两台设备并发兑换恰一台成功、已入场者不受凭证 TTL 影响。语义落点：D3 |
| Q3 | 无账号审计主体表示 | a. `audit_logs.actor_id` 用 `candidate:<candidateId>` 命名空间（该字段无 FK，零迁移），并以品牌类型 + 构造器/解析器 + 前缀/UUID/org 范围断言实现（照 `systemActor` 机制）；命令回执保持 staff-only 语义；b. 考生侧命令归属出现需求时，为回执另建结构化存储/列；c. 放宽/改造回执复合 FK（`attempt_command_receipts_actor_fk`）；d. 仅写 metadata JSON | **a** 起步，需要时 **b**；**c** 仅在证明需要 DB 级一致性/检索时评估——放宽会拆掉迁移 0028 落地的"跨机构 actor 不可入账"身份图强制，属须呈报 Owner 的显式取舍；d 不利于检索与约束，不推荐 | **a**。无账号考生使用 `candidate:<candidateId>` 记录审计主体，并保留机构范围；考务命令回执沿用现有 staff 约束（b 留作后续触发项，实施前再次裁决）。可见判据：审计列表对考生自述动作显示名册考生身份（或显式占位），staff 动作仍显示 staff。语义落点：D4 |
| Q4 | 附件受保护通道 | a. 服务端代理通道：发布时把附件导入服务端可控存储、把冻结快照改写为 opaque ref、下载端点经租约/代际校验——三件事缺一不可；b. 短时效签名 URL + 校验时复查 lease/generation（b 不是 a 的替代，只是传输层）；c. 维持自由 URL 直读（显式接受正式机考缺口）；d. **首轮缩小范围**：要求单端作答的考试在发布时禁止任何题级附件（所有题 `attachments` 为空），含附件试卷不启用该策略 | **d 作为首个切片**（可诚实关闭验收第 3 条的附件维度），**a 作为随后目标**；b 无法收回已交付 URL、过期前也无法失效；c 与 #678 r3 基线 §7.2 "附件等直读通道若允许旧授权继续下载，则正式机考的验收尚未完成"相抵触（r4 现行段同义要求"交接提交后旧端的新请求覆盖题面、附件、详情/状态、恢复、保存、心跳、提交"），仅可作为非正式考试场景的显式接受 | **d（含行为扩展）**。首轮名册考试限无题级附件试卷；服务端按**实际用于考试的冻结题卷**校验，同时覆盖"先选名册再发卷"与"对已发布卷启用名册"两种顺序；普通账号考试继续按现行规则使用附件；附件下载撤销单列后续工作（a 作为后续目标=接受）。可见判据：含题级附件的试卷启用名册单端作答被发布/启用校验拒绝；账号考试附件行为不变。语义落点：D8 策略载体与附件读取行 |
| Q5 | 账号绑定表示与认领验证 | a. `candidate_profiles.user_id` 改可空（保留一对一唯一索引）；b. 独立绑定表（保留绑定历史/归并证据）；认领验证：授权人员核验 vs 自动化（已有联系方式验证码） | **a** 为最小迁移 + 认领先走获授权人员核验，自动化认领在 a 落地后按需追加；a 的唯一索引只约束**已绑定**行（`(org, NULL)` 不冲突），未绑定去重由名册注册键承担，目标用户已有档案时的冲突按 D2 拒绝而非自动解绑；b 保留为需要绑定历史审计时的演进方向 | **a**。`candidate_profiles.user_id` 可空，保留唯一绑定约束；授权人员核验后办理绑定、解绑或更正；记录操作者、更正理由和前后绑定。可见判据：考生可先考试后建账号；目标账号已有本机构档案时返回 `CANDIDATE_IDENTITY_CONFLICT`。语义落点：D2 |
| Q5.1 | 解绑语义（裁决表新增行） | i. 首个切片不支持解绑；ii. 解绑后历史答卷仅考务/运维可见；iii. 解绑后保留最近一次绑定人可见 | **i**（裁决表建议：保持单调） | **支持解绑（行为=ii 语义；非推荐 i）**。解绑是获准能力：授权人员核验后办理；解绑后**原账号失去**通过该绑定查看历史答卷的权限。可见判据：解绑后原账号的历史答卷列表/成绩入口不再显示该档案内容；再绑定后访问随当前绑定恢复。语义落点：D2、D3/D4 的 `candidate.binding.unbind` |
| Q5.2 | 存量回填（裁决表新增行） | 保持原 user_id（等价 BOUND）/ 置 NULL 重新认领 | 保持原 user_id | **保持原 user_id**。存量有效绑定原样保留；如需迁移基线记录，注明来源、只记录能从存量数据证明的事实。可见判据：迁移后既有账号考生的访问与历史零变化。语义落点：D2 存量绑定回填 |
| Q6 | 身份证据粒度（D5 最小集确认） | D5 列出的三件套（名册登记字段 / 凭证与交接审计 / 绑定事件账本）vs 更强的考试当时档案字段冻结 | **三件套**。普通报表仍按 EXSEM-015 读 live；字段冻结等于引入审计级身份重放，须翻转 `AUDIT_GRADE_IDENTITY_POLICY`，成本另评 | **三件套**。入场时冻结解释此次准入所需的最少名册字段；另存凭证与换机审计、绑定变更记录；普通档案和报表继续读取现行资料；按 EXSEM §6 写明冻结字段、用途及生效时点（B3：转 ACCEPTED 时落 §6 具名说明）。可见判据：改档案姓名后，名册/准入视图显示入场时值，成绩单与报表显示当前值。语义落点：D5 |
| Q7 | 租约失效线协议（逐入口） | a. 写面统一 `409` + `LEASE_REVOKED`，但 save 继续用 200 + `{accepted:false, reason}` 并扩展 `SaveAnswerRejectReasonEnum`；b. 所有入口统一 409；c. 全部折叠进 404 资源隐藏 | **a**：save 的既有拒绝通道是 200 + reason 闭集（`STALE_VERSION`…`INVALID_ANSWER`），改成 409 会改变前端分支/重试语义；扩枚举 + OpenAPI/契约同步是显式清单。take/restore/start-resume/submit/heartbeat 用 409。b 破坏 save 契约；c 无法区分"未持有"与"已失效" | **a**。只有能验证为该答卷旧租约的请求才返回 `409 LEASE_REVOKED`（save 为 200 + `{accepted:false}`）；旧端收到后停止保存、心跳和自动重试，并提示考生在新设备继续；其他请求沿用现有鉴权及资源隐藏规则。可见判据：换机后旧端保存提示"已在另一设备继续"且不再自动重试；take/restore/start/submit/heartbeat 为 409。语义落点：D8 线协议 |
| Q8 | 无账号考生自助查分 | a. 默认不开放，仅授权人员导出交付；b. 开放只读结果凭证（独立有效期/撤销） | **a**（首个切片）；b 另立设计评审后再裁 | **a（与 C4 合并裁决）**。首轮由授权人员在 `resultsPublishedAt` 生效后导出成绩，包含符合条件的账号考生和无账号考生；**发布前交付不设例外**；候选档案导出与考试成绩导出分别写明对象和权限。可见判据：名册考生无自助查分入口；成绩由考务在发布门后导出交付。语义落点：D6 |
| Q9 | 回退门槛确认 | D7 两段（R1 旧读取可恢复；R2 关新入场但保留恢复/阅卷/查分）vs 单段（整体开关） | **两段**：R2 是履约义务边界，单段会把"已开考人员"误伤为可丢弃状态 | **两段（R1/R2）**。首条无账号记录产生前可恢复旧路径；产生后可以停止新名册入场，已接纳考生仍能等待、恢复、交卷，考务仍能阅卷并按规则交付成绩。可见判据：回退演练中在考 attempt 的保存/提交仍成功。语义落点：D7 |
| Q10 | 名册登记字段是否入场冻结 | a. 冻结登记快照（写入 `exam_roster_entries`，作为准入事实的一部分）；b. 只存引用、读时取 live 档案 | **a**：名册行是机构在入场时刻确认的事实，冻结才可解释"当时是谁在考"；采纳时必须按 D5 记录 EXSEM §6 具名说明；live 投影语义（EXSEM-015 普通报表）不变 | **a**。入场时冻结**解释此次准入所需的最少**名册字段（write-once 快照范围精确化为"仅准入解释所需"）。可见判据：名册视图与结果页的字段来源分野同 Q6。语义落点：D3 名册实体、D5 |
| Q11 | 换机后旧端 `client-events` 遥测写入 | a. 加代际条件：交接提交后旧端遥测随其他入口一并失效（落点以租约/代际为载体，不依赖 user 会话）；b. 保持 advisory 无条件接受（前提仍是有效认证会话），旧端换机后产生的遥测作为其继续操作的取证证据留存；c. 仅对已绑定账号考生保留 b，名册/未绑定路径禁用遥测 | **b（仅限已绑定账号考生；已被裁决 c 取代）**：该入口契约 advisory 非权威，拒绝写入会改动"接受无条件"契约。但 `ownerUserId` 就是 `candidate_profiles.user_id`，绑定/rebind 会改变它——旧文"不随 candidate 绑定状态变化"错误。无账号考生今天无法通过 authenticate，且引用证明要求非空 `ownerUserId`，故 Q11-b 的取证承诺只对已绑定账号考生成立；名册路径若要遥测，必须先实现 candidate-anchored 引用证明（`attempt.candidateId === principal.candidateId` + org），否则按 c 禁用。若 Owner 要求失效面整齐覆盖遥测，选 a 并同步修订 `client-events` 契约注释 | **c（非推荐 b）**。首轮名册客户端停发需要账号认证的 `client-events`；现有账号路径维持现状；正式的发证、兑换、撤销和换机由服务端记审计。显式接受名册路径遥测能力缺口（裁决表 §6-C2）。可见判据：名册考生端不产生 `client-events` 请求；账号路径遥测行为不变。语义落点：D8 client-events 行 |
| Q12 | 换机授权默认范围 | a. Admin-only（首个切片）；b. Proctor 经显式 `proctorAccess`/preset 授予；c. Teacher/course-scoped | **a**：与 `attempt.force_submit`/`misconduct` 的 admin-only 现状一致，避免首个切片扩大 Proctor 的 attempt 写权限；b 作为独立 scoped 激活，需同时定义 preset、route registry 与审计；c 语义不成立（换机是考试现场的 attempt 操作） | **a + scoped 限定（与 C3 合并）**。首轮仅允许**对该机构和考试有权限的 Admin**（scoped Admin）办理换机；扫码、机位、IP 和现场监考身份均不自动授予接管权；现场无 Admin 时按 C3 由监考联系有权限的 Admin 处理。可见判据：非本机构/本考试 scoped 的 Admin 与一切 Proctor 调用换机命令被拒绝。语义落点：D8 授权段 |
| C1 | 历史答卷访问是否一律经考务复核（覆盖 D2 访问迁移；裁决表新增行） | 是 / 否 | 否（保留 ADR 的显式风险接受） | **否（经 Q5 行为描述回答）**。更正后，新绑定账号按**原有成绩可见规则**访问；访问随当前绑定迁移保留为显式风险接受；解绑后原账号失去查看权（Q5.1）。可见判据：特权更正后新账号按既有可见规则直接访问历史答卷，无逐次考务复核。语义落点：D2 |
| C2 | 在考期间撤销语义（裁决表新增行） | i. 保持 in_progress；ii. voided；iii. 自动按截止提交 | i（裁决表建议） | **i + 行为扩展（撤销二分）**。区分撤销**未兑换凭证**（只阻止新兑换）与撤销**当前作答授权**：后者立即阻止旧授权继续受保护访问，保留原 attempt、已确认答案和原截止时间；需要继续考试时，由 Admin 核验后恢复授权；需要提前结束时，走既有强制交卷流程；到期仍按原截止规则收卷。可见判据：撤销后旧端立即被拒但 attempt 未交卷；Admin 恢复授权后考生继续作答；提前结束/到期各走既有流程。语义落点：D3 撤销二分与等待期矩阵、D8 revoke 模式 |
| C3 | 现场无 Admin 时的换机处置（裁决表新增行） | a. 要求现场有可达 Admin；b. Admin 远程批准 request id（与 a 并用）；c. 考务事后代交或按无效；d. 不启用单端作答 | a+b | **b（行为语义；不要求在场）**。现场没有 Admin 时，监考人员**联系有权限的 Admin**处理（远程办理与到场办理均兼容）；执行主体始终是 Admin；无任何自动授权（扫码/机位/IP/监考身份不授予接管权）。可见判据：远程 Admin 按 request id 批准后新端方可 claim；监考账号本身无法执行换机。语义落点：D8 授权段 |
| C4 | 导出口径确认（裁决表新增行） | 候选档案总表默认不含名册来源，成绩交付导出必须含名册考生（推荐）/ 其他 | 推荐 | **推荐口径**。候选档案导出与考试成绩导出分别写明对象和权限；成绩交付导出（发布门后）必须包含符合条件的账号考生和无账号考生；验收用同场两类考生核对成绩导出的名单与人数。可见判据：同场两类考生核对成绩导出名单与人数。语义落点：D1 来源过滤口径、D6 两类导出分离、验收第 7 条 |
| 部署预设 | `admission.roster` / `attempt.single_device` 默认启用组合（§5 模板外遗留项） | —（载体为 ADR-022 resolved configuration） | 未预判（D7 原文：任何默认启用变更必须同时更新 catalog、preset 与漂移 oracle） | **已裁决**。首轮保留现有 Standard/Minimal 默认体验；由**明确启用名册的部署**试用；名册考试**同时启用 `admission.roster` 与 `attempt.single_device`**；沿用 ADR-022 现有静态能力配置；若当前组合机制无法表达该配置，先报告具体缺口。可见判据：未显式启用名册的部署行为与现状一致。语义落点：D7、Relationships（ADR-022） |

## Consequences

### Positive

- 无账号考生获得**正面、显式**的归属与审计表示，消除 `candidateId = NULL`
  双语义与伪账号两类漂移源。
- 四种入场机制（账号/名册/临时/联邦）收敛到同一条 attempt 路径，符合
  #645 "ONE ENGINE / MULTIPLE ADMISSION"目标；本 ADR 只落地前两者，后两者有
  明确的独立入口。
- 换机获得可证明的失效边界（交接事务提交）、逐入口的插入点与线协议，满足
  ADR-012 的接管规则而无需改状态机；新端通过一次性 handoff 记录取得新租约，
  不把新租约交给操作员控制台。
- 审计主体条款的 `audit_logs` 侧零迁移成本（该字段无 FK）；命令回执侧的归属
  是显式取舍而非零成本——其复合 FK 与 staff-only CHECK 是既有 DB 强制
  （见 Q3）。`candidate:` 命名空间按 `systemActor` 的机制（构造器/解析器/
  范围断言）实现，而不是字符串约定。
- 准入会话把"已兑换、未创建 attempt"的授权空档显式化，使凭证自然到期不会
  在等待/作答中踢出考生（#645 验收 12/15），且清 Cookie/撤销/换机各有确定
  行为。
- 两段回退把"关入口"与"弃履约"解耦，与 ADR-022 D5 的降级原则同构。

### Costs / risks

- `candidate_profiles.user_id` 可空化（Q5-a）触及现有唯一索引、授权判据、
  wire 契约、恢复面 fail-closed 与写侧通知依赖，需要迁移与逐点核对（D2/D6
  的四类清单）；唯一索引对 `(org, NULL)` 不生效，未绑定去重改由名册注册键
  承担。
- 新增名册、凭证、准入会话、租约、handoff 五类存储与相应审计/权限/路由条目；
  迁移与上线顺序必须按 D7，不得先开 enforcement。
- 租约给每个受保护入口增加一次代际校验；已知热点是保存与心跳（条件写处），
  需在实现时验证真实 PG 下的并发语义（见验收条款）。`GET /attempts/:id` 等
  只读面为满足线性化需要新增一次带代际的同快照读，属于读放大成本。
- 附件通道已裁决 Q4-d（2026-11-26）：首轮名册单端作答限无题级附件试卷，
  校验按实际用于考试的冻结题卷并覆盖两种启用顺序；"含附件试卷不能启用
  名册单端作答"是该轮显式功能性缺口，普通账号考试附件规则不变；附件下载
  撤销单列后续工作（Q4-a 为后续目标）。正式机考换机验收的附件维度在该轮
  按"无附件试卷"成立。
- 换机把 Proctor 的 attempt 写权限问题显式化：首个切片裁决为 scoped
  Admin-only（Q12/C3，2026-11-26）——现场没有 Admin 时由监考联系有权限的
  Admin 办理，执行主体唯一为 scoped Admin；Proctor 执行换机仍需额外的
  scoped 激活决定。
- 名册来源的考生档案与账号档案共表：默认列表/导出过滤依赖来源维度，若实现
  遗漏，会把考场临时人员写进机构候选总表。

## Rejected alternatives

- **为无账号考生伪造长期 `users` 行**：制造假账号主体，破坏审计真实性与
  授权模型；#645/#678 r3 基线 §8 明令禁止。
- **`candidateId = NULL` 扩散**：把双语义藏进所有权、心跳、恢复、提交、评分、
  结果可见性的每一处判断；#645 明令禁止。
- **`PERMANENT / ROSTER / EPHEMERAL` 单一枚举**：用一个判别符同时控制档案
  生命周期、考试报名与身份证明来源三件正交的事；#678 r3 基线 §7.1 明令分开记录。
- **设备指纹 / IP / 扫码动作作为租约持有证明**：均可伪造/共享；#678 r3 基线 §7.2
  明令不能证明持有原租约。
- **`Argon2(studentId + examId + seatNo)` 伪密码**：可预测标识不因哈希硬化成为
  秘密；#645 明令禁止。
- **影子授权系统 / 第二套作答评分引擎**：租约不是权限来源；attempt/答案/评分
  语义只有一套（ADR-022 D1、#645 non-goals）。
- **路径②作为主路径**：见 Q1；保留为 fallback 并绑定 EXSEM §6 程序。

## Acceptance / stop conditions

**获准前停止条件（本 ADR 为 PROPOSED 期间适用；已于 2026-11-26 随采纳
满足——保留为历史记录，自转 ACCEPTED 起实施按"获准后"条款与 Owner 续跑
顺序进行）：**

- 名册、准考凭证、作答租约、换机在产品代码中零写入、零 schema 变更；
- 不得以任何保留值/预留字段的存在（EXSEM-019）声称上述能力"已支持"。

**获准后（2026-11-26 起），首个切片（一场考试、一个考点、一个名册）实现时
必须以真实 PostgreSQL 逐条证明：**

1. 授权换机操作幂等：同一 operationId 重复送达只产生一次交接（`attempt_command_receipts`
   的 `(organization_id, operation_id)` 唯一）；
2. 两个针对同一旧代际的换机指令至多一个生效；
3. 换机提交后，新端凭一次性 handoff 取得新租约并恢复原 attempt、已确认答案与
   原有效截止；旧端新发起的题面、状态、恢复、保存、心跳、提交全部失效。
   **附件维度按 Q4 条件化**：Q4-a 下要求旧端经代理的附件请求失效；Q4-d 下
   该条只对"无附件试卷"成立（附件维度为空）；Q4-b/c 下必须显式标注该维度
   未覆盖，不得整条勾选（Q4 已裁决 d：首轮按"无题级附件试卷"验收，校验
   对象为实际用于考试的冻结题卷并覆盖两种启用顺序）；
4. 清 Cookie 后重扫不能取得第二份活跃租约；有活跃租约时静态准考码兑换不产生
   第二租约；handoff 只绑定新端会话、操作员控制台不能兑现；handoff 过期后
   重发不锁死 attempt；
5. 同代际内的版本、幂等与 `exam_answer_save_receipts` replay 语义与既有账号
   路径完全一致；`attempt_command_receipts` 的 staff 语义未被考生主体污染；
   **换机后，已确认 save 的 replay 仍返回原 accepted 结果，而不是
   `LEASE_REVOKED`**；submit 的 `graded` 纯返回与 `submitted`
   crash-recovery 评分写分别验证，后者不得被当作纯幂等返回而豁免代际校验；
6. 旧端先提交 / 换机先提交、手动提交与截止收卷的交错按 D8 交错矩阵逐格收敛
   到恰一个冻结答案集与一份评分工作集；
7. 无账号考生的结果可由授权人员经**发布门之后**的交付面导出（导出包含无账号
   者，且 `resultsPublishedAt` 前置被证明；不得使用不校验发布状态的管理端
   全量导出直接交付；发布前交付不设例外——Q8/C4 裁决）。**验收判据（C4）**：
   同场安排账号考生与名册考生各一，核对成绩交付导出的名单与人数，两类考生
   都必须在导出中；候选档案导出与成绩交付导出的口径分离见 D6；
8. 现有账号路径回归通过（入场、作答、恢复、提交、查分、导出）；
9. 准入会话连续性矩阵（D3 的五场景 × 四阶段）逐格可证：凭证自然到期不把
   等待/作答中的考生踢出，显式撤销立即生效，兑换未 start 可重试；
   `session.reissue` 只能经新端 `recovery-request/claim` 交付，操作员控制台
   的响应/审计/日志不含明文令牌；
10. 换机在 `disrupted` attempt 上以 `compensation: "none"` 完成生命周期恢复
    （无 adjustment、`deadlineAt` 不变、新端恢复走 in_progress 幂等重建、
    不触发 `bounded_grace`）；在 `in_progress` 上刷新 `lastActivityAt`，
    交接窗口不被心跳扫描器 disrupt；
11. 所有返回 attempt/题面/答案/附件的考生响应带 `Cache-Control: no-store`；
12. 终态 attempt 的换机返回 terminal 且不推进代际；终态只读面在无租约时仍可
    读（受 authenticate + capability + ownership 约束）。

**2026-12-10 架构收敛验收（13–17；含 2026-12-11 微调；`#1089` / `#1091`
合并前必须逐条通过）：**

13. **边界隔离。** `pnpm lint:arch` 与 routeRegistry 一致性测试证明：
    `candidate-runtime` 与 `attempt-lease` 零 `candidate_session` 判别
    分支；未声明 `candidate_runtime` 的路由拒绝名册主体；全局账号上下文
    不存在 `actorId: ""` 的构造或传播。另证明 start 创建 attempt 与
    `admission_sessions.bound_attempt_id` 回填在同一事务：钩子抛错（含
    绑定到其他 attempt 的冲突）时 attempt 不提交；同一 attempt 的幂等
    重放不误回滚；`candidate-runtime` 不 import `admissionSessionRepo`。
14. **策略关闭零额外查询。** 单测断言普通账号考试（单端关闭）下 `save`
    与 `submit` 不因租约守卫产生任何额外 `exam_attempts` / `exams` /
    `attempt_leases` 查询或额外事务。
15. **单一租约权威。** `heartbeat` 与 `AttemptLeaseGuard` 共享同一持有者
    判定权威；`attemptRepo` 不再有独立复制租约活跃条件的 SQL `EXISTS`，
    且并发/代际推进下心跳仍不会被旧代际落笔。
16. **双主体与过期契约。** 双 Cookie 矩阵测试证明：`redeem` /
    `recovery-claim` 遇有效 `auth-token` 返回
    `409 ACCOUNT_SESSION_ACTIVE`；账号登录清除残留名册 Cookie（clear-only）；
    `logout` 对 `auth-token` / `admission-session` 执行吊销并清除全部
    Cookie，`attempt-lease` 为 clear-only（不推进代际）；`closeAt` 延长后
    已绑定未终态 attempt 的在考会话不被 `expiresAt` 提前 401 踢出；带
    `admission-session` Cookie 的 401 一律 `ADMISSION_SESSION_ENDED`，无
    该 Cookie 才是 `AUTH_REQUIRED`，不依赖 `sessionStorage`。
17. **考务读面闭环。** E2E 仅通过考务只读列表 API 发现 `rosterEntryId`、
    `sessionId` 与 `lease_generation`（不依赖内存缓存的前序响应 id），
    完成撤销会话与连续两次授权换机。

**范围声明：** 本 ADR 与首个切片只覆盖 Mode A（账号）与 Mode B（名册）；
Mode C（provisional）与 Mode D（联邦 LaunchGrant/外部结果）由 ADR-031 承接
（已在 PR #1099 / #1101 / #1102 落地）；#645 的最终验收与关闭以 ADR-031
「#645 追溯表」及 #1097 裁决为准。

以上任何一条要求修改 EXSEM 冻结语义或 Accepted ADR 时，停止并走显式
superseding/amending 决策，不得在本 ADR 内隐式扩张；Relationships 已具名
声明的 `amends ADR-010`（考生凭证会话主体）与 `amends ADR-012`（single-writer
定性范围）随本 ADR 的 ACCEPTED 文本一并生效，不在此停止条件内。
