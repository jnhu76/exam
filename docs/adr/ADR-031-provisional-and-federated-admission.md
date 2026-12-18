# ADR-031 — Provisional Admission, Federated Launch and External Result Integration

## Status

**ACCEPTED (2026-12-12)。** 本 ADR 承接
[ADR-030](ADR-030-candidate-identity-and-answer-lease-takeover.md) 在其
「Independent boundaries」第 2、3 项明确留给独立设计的两个单元：#645 的
Mode C（临时/匿名准入）与 Mode D（联邦外部发起），以及 Mode D 所需的外部结果
集成。Owner 已逐项采纳并裁决：

- Open questions 的 Q1–Q3 均按**默认推荐方案**裁决（一票一人、仅非对称
  `RS256` / `ES256`、外部结果服从发布门），Consequences 与威胁矩阵所列全部
  残余风险一并接受；记录见 PR `#1096` 的 Owner 确认评论
  （https://github.com/jnhu76/exam/pull/1096#issuecomment-7653167815，随
  merge commit `54f223a7` 合入）。
- 合入前另有一轮对修订提交 `1fb23d32` 的独立增量评审（零 blocking），全部
  发现已在 `13bd0fcc` 修正后随本 ACCEPTED 提交落地。
- 本文声明的 `amends ADR-030`（六个具名范围）与 `amends ADR-010`（外部
  签发方只读主体）随本 ACCEPTED 文本一并生效。
- **实现状态（2026-12-18 修订）：Mode C、Mode D 与外部结果集成均已实现。**
  Mode C 随 PR [#1099](https://github.com/jnhu76/exam/pull/1099) 合入 `master`
  （merge commit `146d387d`；落地范围见下方 2026-12-14 修订）；Mode D launch、
  签发方、外部绑定与集成管理面随 PR [#1101](https://github.com/jnhu76/exam/pull/1101)
  合入（merge commit `7c7628db`）；外部结果 Outbox、收敛扫描、JWS 签名、投递
  循环、Pull API 与 #645 验收闭环随 PR [#1102](https://github.com/jnhu76/exam/pull/1102)
  合入（merge commit `ff3949a9`）。`admission.federated` 与
  `integration.external_result` 自上述合入起为已支持能力。实现切片按
  「Acceptance / stop conditions」逐条以真实 PostgreSQL 与试点 lane 证明
  （PR #1102 正文含 #645 21 项验收证据表）。
- **#1097 裁决（2026-12-18 修订）：Mode A 在途连续性与账号/名册性能包络已定界。**
  通用账号 JWT 保持固定 24h、不引入滑动刷新 / refresh token / 考中续期；令牌
  在等待/作答中途自然到期时，不作废在途 `exam_attempts` 与已保存答案，受保护
  请求返回 `401 AUTH_REQUIRED`，重新登录后恢复同一未交卷 attempt 继续作答（受
  考试截止时间与既有交卷规则约束）。权威口径与回归证据见 ADR-030 的
  2026-12-18 修订与 `apps/api/src/routes/attempts/mode-a-expiry-recovery.test.ts`。
  Mode A 性能包络的唯一权威为 [#587](https://github.com/jnhu76/exam/issues/587)
  （及既有容量基线 `#900` / `#1021` / `#1035`）；Mode B 性能包络对齐 Mode C
  同级无 Argon2 包络，由
  `apps/api/src/routes/roster/roster-admission-envelope.test.ts` 钉定。AC12 /
  AC14 的 Mode A 部分与设计产出第 9 / 15 项不再挂起为 follow-up。

**2026-12-14 修订（Mode C 落地状态与 PR-3 裁决 R1–R7 落点）。** 本修订不改变
任何机制条款，只按落地事实收敛 Design-Only 声明并记录 PR-3 的编排裁决；Owner
确认与 D2.4 核对记录见 PR #1099 的裁决评论
（https://github.com/jnhu76/exam/pull/1099#issuecomment-7685839291）。

- **Mode C 已实现**，随 PR [#1099](https://github.com/jnhu76/exam/pull/1099)
  合入 `master`（merge commit `146d387d`）。落地范围是 D1 的 Mode C 部分与
  D2 的 Mode C 条款：临时票据签发 / 撤销 / 兑换 / 已消费票据恢复
  （D2.2–D2.4、D2.7）、档案可见性与单一展示投影（D2.5）、账号轴单调绑定与
  持票核验（D2.6 账号轴）、成绩与导出（D2.8）、`admission.provisional` 能力
  登记与按组配对（D11.1）、清场的唯一实现与草稿 PATCH 组合层端口
  （D2.5 / D11.2）、审计 `credentialKind` 与 `req.body.token` 脱敏及会话
  文案去「名册」（D12 的 Mode C 部分）、迁移 `0055_provisional_admission.sql`
  （D13 第 1–4 项的 Mode C 部分）、D14 的 PROVISIONAL 包络与真实 PostgreSQL
  测量。D2.6 外部身份轴、D2.7 联邦恢复与 D2.8 外部结果入队仍属 Mode D / D8，
  随 PR-4 / PR-5 落地。逐条证据见 PR #1099 正文与其「任务书 ↔ ADR-031 对账」。
- **Mode D 与外部结果集成已实现（2026-12-18 修订）**：LaunchGrant、签发方、
  外部绑定随 PR [#1101](https://github.com/jnhu76/exam/pull/1101) 合入
  （merge `7c7628db`）；外部结果 Outbox、收敛扫描、投递循环与 Pull API 随
  PR [#1102](https://github.com/jnhu76/exam/pull/1102) 合入（merge
  `ff3949a9`）。正文与 #645 追溯表中的「获准后」「实现待后续 PR」字样，
  自本修订起一律以 PR #1099 / #1101 / #1102 的落地证据为准。
- **PR-3 编排裁决 R1–R7（Owner 2026-12-14 逐项确认，全部接受保守默认值）**：
  R1 不改 `config/architecture-policy.mjs` 与 `check-architecture*`，Mode C 的
  account-only 边界由既有规则加读源码的钉扎测试执行，D11.3 的扩展留给
  Mode D 切片；R2 成绩交付发布门保持 as-built（`export.ts` 的
  `requireRosterAdmission && !resultsPublishedAt` 判据），含临时考生的非名册
  考试是否加发布门为后续产品裁决；R3 PR-3 只登记 `admission.provisional`，
  另两个能力分别随 PR-4 / PR-5 的运行时切片登记；R4 不新增考生端恢复页面，
  D14 的「浏览器重启后临时持票重签」腿记为缺口，恢复行为以 API + 真实
  PostgreSQL 证据证明；R5 列表读面由调用方传入档案来源，投影不做逐行查询；
  R6 全量运行失败按登记册登记（OBS-2026-12-13-001、OBS-2026-12-14-001，均
  OPEN；STEP 8 聚合复审为 follow-up）；R7 草稿 PATCH 的清场经组合层端口注入
  （`admissionClearance.ts` 唯一实现 + `apiSurface` 接线 + 边界钉扎测试），
  D11.3 对该缝的统一决定已随 PR-4 裁决：保留端口并补 `testHelpers.ts`，
  `exam.ts` 不纳入 allow 清单（见 D11.3 的裁决段）。
- **D2.4 兑换状态门核对（Owner 2026-12-14，分支 B）**：D2.4 的同形失败列表
  只拒绝 `canceled` / `archived`；`unpublish → draft` 期间已签发临时票据的
  兑换不违反本文（`published | open` 仅是 D2.3 的签发校验点），as-built 与
  本文一致，无代码改动。
- 控制台临时票据 TTL 固定 3600s、test-flakes STEP 8 聚合复审与本修订的
  follow-up 登记见 #645 评论
  （https://github.com/jnhu76/exam/issues/645#issuecomment-7685834079）。

**独立评审已完成并归档。** 本 ADR 由未参与撰写的评审上下文完成独立语义评审、
独立安全威胁分析与引用核对；轮次与结论见
[独立评审记录（已归档）](../archive/audits/ADR-031-INDEPENDENT-REVIEW-RECORD.md)，
威胁矩阵见「独立安全威胁分析矩阵」，#645 逐条落点见「#645 追溯表」。

**范围声明：** 本文只覆盖 Mode C、Mode D 与外部结果集成。Mode A（账号）与
Mode B（名册）的机制权威是 ADR-030，本文不重述、不改写其机制条款；#1097 的
Mode A 连续性裁决与账号/名册性能包络权威作为 #645 追溯收敛记录在 Status、D14
与「#645 追溯表」。标注"现状"的事实以当前代码为准并给出出处；未实现的内容
一律以"获准后"标明，不得读作已存在。

## Metadata

| Field | Value |
| --- | --- |
| Date | 2026-12-12（proposed → accepted 同日；2026-12-14 Mode C 落地修订见 Status） |
| Decision owners | jnhu76 |
| Tracking | [#645](https://github.com/jnhu76/exam/issues/645)（产品问题与设计合同）、[#678](https://github.com/jnhu76/exam/issues/678)（能力组合载体） |
| Related | #587（账号登录 Argon2 包络，正交） |
| Supersedes | none |

## Relationships

按 [README](README.md) 的关系词表显式声明：

- **depends on [ADR-030](ADR-030-candidate-identity-and-answer-lease-takeover.md)**
  （下列具名范围之外）— 稳定归属 `(organizationId, candidateId)`、可选账号绑定、
  无账号审计主体、准入会话、`ExamSessionPolicy`、`CandidateActor` 汇合与作答租约
  全部沿用。Mode C 与 Mode D 是接入 ADR-030 同一条作答路径的两个新身份入口，
  不是第二套考试运行时。
- **amends [ADR-030]**（具名范围，已随本 ADR 转 ACCEPTED 生效）：
  1. **D3 准入凭据与准入会话的来源字段。** D3 把名册行列为 `admission_credentials`
     与 `admission_sessions` 的必填锚点；本 ADR 放宽为"恰有一个授予来源
     （名册行、临时票据、LaunchGrant 三者居其一）"，机制条款不变（D1）。
  2. **D3 会话重建的恢复请求选择器。** 恢复请求原来只能以名册注册键定位；
     临时会话改为以已消费票据定位（D2.7），联邦会话在上游不可用时由两名工作
     人员经 `handoffCode` 提议并复核（D7.1）；审批端点不再接受 `sessionId`。
  3. **D4 审计主体命名空间。** 在 `users.id`、`candidate:<candidateId>`、
     `system:<scanner>` 之外新增 `issuer:<issuerId>`，只用于签发方产生的事实：
     JIT 建立（`integration.jit.provision`）与 Pull 读取
     （`integration.result.pull`，D8.6、D12）。
  4. **D6 展示占位。** `CandidateDisplayProjection` 第三优先级的占位按来源区分
     （名册考生、临时考生、外部考生），不再统一为"名册考生"（D2.5、D12）。
  5. **D9.1 模块图。** `candidate-runtime` 的上游身份入口由两个扩展为四个；
     依赖方向与"`candidate-runtime` 只消费 `CandidateActor`"不变（D11）。
  6. **D9.3 认证边界。** "三类边界"之外增加第四个边界
     `authenticateIntegrationIssuer`，只用于外部结果 Pull 面：不产出
     `CandidateActor`、不接受任何 Cookie（D8.6）。
- **specializes [ADR-021](ADR-021-exam-semantic-authority-adoption.md)**
  （即 EXSEM 语料；细化的对象只是 EXSEM-018 在外部结果面的应用，ADR-021 的采纳
  条款与其余 EXSEM 条款不被改写）— 本 ADR **依赖并细化** EXSEM-018：外部结果
  投影是把同一可见性权威施加到一个新的输出面，不另立发布门（D8.3）。EXSEM-015
  的归属句、`CANDIDATE_IDENTITY_AUTHORITY`、`REPORTING_IDENTITY_POLICY` 与
  `AUDIT_GRADE_IDENTITY_POLICY` 原样有效；EXSEM-010 的终态成绩聚合权威不被
  外部系统参与。本 ADR 不 supersede 任何 EXSEM 条款，不改写任何冻结条款。
- **depends on [ADR-022](ADR-022-product-capability-composition.md)** — 准入机制与
  Deployment Product Profile 是正交轴（#645 所称 Simple / General 即 ADR-022 D2
  采纳的 Minimal / Standard 预设，见 `docs/adr/ADR-022-product-capability-composition.md:50-60`）。
  三个新产品能力只经 ADR-022 的目录、预设、启动期追加清单与唯一 resolver 进入
  部署（D11.1）；本 ADR 不新增配置通道、不改任何预设默认值、不 `amends` ADR-022。
- **amends [ADR-010](ADR-010-scoped-rbac-architecture.md)**（具名范围：外部签发方
  只读主体）— Pull API 的调用方是一个按签发方 API key 认证、机构锚定、能力集
  固定为"读本签发方结果投影"的非 `users` 请求主体。它不是系统身份、不来自
  `user_role_assignments`，与 ADR-030 为名册凭证会话新增的考生主体同构（D8.6）。
- **depends on [ADR-010]**（上述具名范围之外）— 所有工作人员命令仍是
  capability × resource：新权限逐条登记目录与 route registry，scope 取
  ADR-010 既有作用域（`docs/adr/ADR-010-scoped-rbac-architecture.md:505-517`）；
  资源归属真相只在 PostgreSQL（`docs/adr/ADR-010-scoped-rbac-architecture.md:531`）。
- **depends on [ADR-012](ADR-012-candidate-recovery-contract.md)** — 重连与恢复
  的答案完整性语义不变；本 ADR 只为 Mode C / Mode D 定义"会话如何重新取得"，
  不触碰其保存/恢复协议。"恢复操作必须证明调用者仍持有参与者授权"由
  `CandidateActor` 加（按考试策略）租约代际承担（D9、D10）。
- **depends on [ADR-003](ADR-003-job-queue.md)** — 外部结果投递属于 ADR-003 分类中的
  A 类，即投递 / 副作用队列（`docs/adr/ADR-003-job-queue.md:54`）：投递意图、载荷
  与投递状态持久化在 PostgreSQL 的工作负载专属 Outbox 中；入队由收敛扫描在业务
  事务**之外**完成（D8.3）。ADR-003 对 A 类的要求是投递意图须与业务状态原子时才
  在业务事务内入队（`docs/adr/ADR-003-job-queue.md:166-170`，此处为译文）；本 ADR
  的投递意图由已持久事实确定，不属于该情形。
  通用队列平台仍 Deferred，PostgreSQL 是默认持久权威，Redis 不承载任何投递
  真相（`docs/adr/ADR-003-job-queue.md:86-93`）。本 ADR 不 supersede ADR-003。
- **related [ADR-011](ADR-011-notification-and-email-delivery.md)** — 邮件 Outbox
  的状态机、领取/回收/围栏协议与进程内循环的失败 containment 是外部结果 Outbox
  的参照实现范式；本 ADR 不修改邮件投递。
- **related [ADR-001](ADR-001-redis.md)** — Redis 的既有职责不因本 ADR 扩大。

## Context

### 产品问题（#645）

ADR-030 已经把账号入场（Mode A）与名册入场（Mode B）收敛到同一条作答路径，并
把另外两种入场形态留给独立设计：

- **Mode C 临时/匿名准入**：参与者在入场时不需要、也不存在长期账号或名册记录；
- **Mode D 联邦外部发起**：另一个可信系统已经拥有交互用户会话，知道"这个人是谁"
  与"要送去哪场考试"，用户在那里点击「参加考试」后应直接进入正确的考试；
  上游可以选择取回一份签名结果，而不必抓取 Exam 页面，也不必把 Exam 内部 UUID
  当作集成协议。

#645 的目标不变：一个考试引擎、一个 attempt / 答案 / 评分权威、多种准入机制、
一个参与者 / 会话边界。ADR-030 的范围声明明确 Mode C 与 Mode D 未被其覆盖
（`docs/adr/ADR-030-candidate-identity-and-answer-lease-takeover.md:1665-1668`）。

### 术语

| 术语 | 含义 |
| --- | --- |
| 准入机制 | 让一个人成为某场考试的 `CandidateActor` 的方式：账号、名册、临时、联邦 |
| selector（定位符） | 用于定位一条记录的可预测值（注册键、座位号、`externalSubject`、`externalExamKey`）；永远不是秘密 |
| admission proof（准入证明） | 高熵票据或经签名验证的 LaunchGrant；是入场的唯一凭据 |
| 签发方（issuer） | 上游可信系统在 Exam 中的白名单条目 |
| LaunchGrant | 签发方签发、Exam 一次性消费的启动断言 |
| E0 / E1 | 预置报考 / 签发方被显式双授权后在启动时即时（JIT）建立报考关系 |
| 规范结果投影 | Exam 对外输出的唯一结果形状，Webhook 与 Pull API 共用 |

### As-built 硬约束（裁决输入；全部经当前工作树代码核实）

1. **归属列非空，且以 `candidate_profiles` 为靶。** `exam_enrollments.candidate_id`
   与 `exam_attempts.candidate_id` 都是 `NOT NULL REFERENCES candidate_profiles(id)`
   （`packages/db/src/schema/pg.ts:565-567`、
   `packages/db/src/schema/pg.ts:606-608`）；enrollment 以
   `(organization_id, exam_id, candidate_id)` 唯一（`packages/db/src/schema/pg.ts:579-583`）。
   "candidateId 永不为 NULL"今天是数据库事实，任何新准入机制都必须先造出档案行。
2. **档案已可无账号，但来源只有两种。** `candidate_profiles.user_id` 可空并带
   机构复合外键，`source` 被 CHECK 限定为 `account` / `roster`
   （`packages/db/src/schema/pg.ts:186-218`）。机构候选总表默认只列
   `source = 'account'`，是等值过滤（`packages/db/src/repository/candidateRepo.ts:221-242`）。
3. **运行时主体只有一个汇合点。** `CandidateActor` 是认证边界的每请求产物
   （`apps/api/src/types/candidateActor.ts:20-54`）；名册主体由准入会话行构造，
   只读会话的机构、档案、考试与 `id` 四个字段，输出固定的
   `examScope = single`、`eligibilityMode = session_scoped`、
   `sessionRef = admission_session` 与固定能力子集，并在同一闭包里提供
   `bound_attempt_id` 回填钩子（`apps/api/src/plugins/auth.ts:337-363`）。
   candidate-runtime 只接受这个边界（`apps/api/src/plugins/auth.ts:465-553`）。
   #645 所称 ExamParticipant / AttemptPrincipal 在仓库里就是这个类型，不存在也
   不需要另一张参与者表。
4. **会话连续性已有单一策略权威。** 会话 `expiresAt` 是"兑换/新入场"窗口，考试
   有 `closeAt` 时取 `closeAt + 30min`（`apps/api/src/lib/examSessionPolicy.ts:43-52`）；显式
   撤销立即结束，已绑定未终态 attempt 的会话只以 attempt 截止为连续性权威
   （`apps/api/src/lib/examSessionPolicy.ts:59-73`）。每个请求的会话认证是一次
   摘要查找加（已绑定时）一次 attempt 读（`apps/api/src/plugins/auth.ts:222-309`）。
5. **凭据与会话实体今天是名册专用的。** `admission_credentials.roster_entry_id`
   与 `admission_sessions.roster_entry_id` 均为 `NOT NULL`
   （`packages/db/src/schema/pg.ts:2782-2844`、
   `packages/db/src/schema/pg.ts:2859-2927`）；会话的授予来源只能是准入凭据
   （`created_by_credential_id` 非空并外键到 `admission_credentials`）。
   直接复用而不放宽这些列，Mode C / Mode D 无法写入会话。
6. **兑换事务是唯一的入场写路径。** `POST /admission-sessions/redeem` 在一个
   事务内完成：CAS 消费凭据、锁下复核名册行、物化档案、收敛 enrollment、创建
   会话、写审计（`apps/api/src/routes/admissionRedemption.ts:211-293`）；一切失败
   返回同一个 409（`apps/api/src/routes/admissionRedemption.ts:141-149`）；有效
   账号会话或有效名册会话一律 409、不消费凭据
   （`apps/api/src/routes/admissionRedemption.ts:98-135`）；部署 ceiling 只挡新入场，
   认证路径不读它（`apps/api/src/routes/admissionRedemption.ts:194-207`）。
7. **高熵令牌范式已经存在。** 256-bit CSPRNG 令牌只存 SHA-256 摘要，模块注释已
   论证高熵令牌用 SHA-256 而非 Argon2（`packages/auth/src/tokens.ts:7-16`、
   `packages/auth/src/tokens.ts:23-30`）；消费是单语句 CAS
   （`packages/db/src/repository/admissionCredentialRepo.ts:192-210`）；签发以
   `(organization_id, operation_id)` 一条 upsert 幂等
   （`packages/db/src/repository/admissionCredentialRepo.ts:71-117`）；明文只在签发
   响应出现一次（`apps/api/src/routes/admissionRoster.ts:536-543`）。
8. **绑定状态机只有一个权威。** `planCandidateBindingTransition` 规定普通路径
   只能 `UNBOUND → BOUND`，`claim` 只限名册来源
   （`packages/domain/src/admission.ts:99-158`）；其状态投影的 `source` 类型是
   二值联合（`packages/domain/src/admission.ts:81-84`）。账本由 `audit_logs` 承载
   （`packages/db/src/schema/pg.ts:1119-1139`）。
9. **审计动作是闭集，审计主体是无外键文本。** 新动作必须登记到 `AuditAction`，
   未登记即抛（`packages/authz/src/auditActions.ts:226-234`）；准入与绑定动作见
   `packages/authz/src/auditActions.ts:179-207`。`audit_logs.actor_id` 是无外键的
   非空 `text`（`packages/db/src/schema/pg.ts:1119-1139`）；`candidate:` 命名空间
   由品牌类型、唯一构造器与带机构断言的解析器实现
   （`packages/authz/src/candidateActorId.ts:51-58`、
   `packages/authz/src/candidateActorId.ts:72-98`）。审计写入器只读已投影的
   `auditActorId`（`apps/api/src/audit/auditWriter.ts:88-98`），事务内审计要求动作
   已登记为 atomic 耐久性（`apps/api/src/audit/auditWriter.ts:173-181`）。
10. **产品能力由目录、追加清单与唯一 resolver 把守。** 目录是闭集
    （`packages/domain/src/productCapabilities.ts:16-32`）；两个预设都显式钉死
    默认集（Standard 见 `packages/domain/src/productCapabilities.ts:92-106`，
    Minimal 见 `packages/domain/src/productCapabilities.ts:127-134`），新增目录项
    不会自动进入默认部署；启动期追加清单首轮只开放
    `admission.roster` + `attempt.single_device` 一对且必须同时声明
    （`packages/domain/src/productCapabilities.ts:158-161`、
    `packages/domain/src/productCapabilities.ts:185-233`）；组合根只在启动期读
    一次（`apps/api/src/product/compositionRoot.ts:53-72`）；新增承诺的写命令经
    ceiling guard（`apps/api/src/product/admissionCapabilityGuard.ts:22-31`）。
    当前产品组合文档把 provisional / federated launch 列为 FUTURE/DEFERRED
    （`docs/architecture/product-capability-composition.md:176-182`）。
11. **JWT 机制今天只有账号 HS256。** `signJWT` 默认 HS256 与 24h 期限，但接受
    调用者的 `options` 覆盖（`packages/auth/src/session.ts:44-54`）；`verifyJWT` 把
    `algorithms` 固定为 HS256（`packages/auth/src/session.ts:61-69`）；唯一生产
    调用点不传 `options`（`apps/api/src/routes/auth.ts:465-473`）。`@exam/auth`
    拥有 JWT/口令机制但不读环境（`packages/auth/src/session.ts:33-43`），
    `jsonwebtoken` 已是其依赖（`packages/auth/package.json:42-43`）。生产代码里的
    JWT 验证只有这一条 HS256 入口，不存在非对称签名验证。
12. **入口页面已有"片段 + 立即抹除"的先例。** 兑换页从 URL fragment 读取
    `#code=`，读后立刻用 `history.replaceState` 清掉地址栏，从不读 `?code=`
    （`apps/web/src/pages/AdmissionRedeemPage.tsx:47-63`）；令牌经 POST body 提交，
    成功后整页跳转（`apps/web/src/pages/AdmissionRedeemPage.tsx:88-92`）。兑换页与
    结束页登记为匿名合法路径（`apps/web/src/lib/api.ts:180-190`、
    `apps/web/src/lib/routes.ts:12-15`）。
13. **生产环境对非安全方法强制同源。** 除 GET / HEAD / OPTIONS 外，请求的
    `Origin`（回退 `Referer`）必须在允许列表内，否则 403 `CSRF_ORIGIN_REJECTED`
    （`apps/api/src/plugins/security.ts:150-173`）。因此跨站表单不能直接 POST 到
    API；跨站进入 Exam 只能走安全方法的页面导航。
14. **日志已经不记 URL，但脱敏路径是按字段名穷举的。** API 请求日志只输出方法、
    路由模板与连接信息，客户端可控的 URL 字节结构性缺席
    （`apps/api/src/lib/logRedaction.ts:338-357`，接线见
    `apps/api/src/server.ts:128-136`）；随仓库发布的 nginx 访问日志使用只记路由
    模板的隐私格式（`deploy/nginx/web.conf:49-52`）。Pino 脱敏路径是命名字段清单
    （`apps/api/src/lib/logRedaction.ts:15-33`），不存在通用"令牌"识别。
15. **Outbox 有可照搬的参照实现。** 业务事务只 INSERT，投递在提交后异步进行；
    状态为 `pending / processing / retry_wait / sent / dead`
    （`packages/db/src/schema/pg.ts:1227-1245`、`packages/db/src/schema/pg.ts:1247-1348`）；
    领取是一条 `FOR UPDATE SKIP LOCKED` 语句
    （`packages/db/src/repository/emailOutboxRepo.ts:232-286`），超时行回收为
    `pending`（`packages/db/src/repository/emailOutboxRepo.ts:293-317`），终态转移
    以 `locked_by` 围栏（`packages/db/src/repository/emailOutboxRepo.ts:327-355`、
    `packages/db/src/repository/emailOutboxRepo.ts:367-396`、
    `packages/db/src/repository/emailOutboxRepo.ts:407-435`）；进程内循环受监管、
    失败只降级投递而不拖垮 API（`apps/api/src/plugins/emailOutboxLoop.ts:24-39`）。
    `@exam/api` 的运行时依赖里只有 `nodemailer` 一个出站投递库
    （`apps/api/package.json:30-54`），不存在通用出站 HTTP 客户端依赖。
16. **结果可见性只有一个权威。** `resolveCandidateResultVisibility` 分两段：
    结果就绪，再按发布模式过门；`all` 视图绕过发布门，`own` 视图在 `manual`
    模式下要求 `resultsPublishedAt` 非空
    （`packages/exam-engine/src/candidateResultVisibility.ts:53-101`）；发布模式为
    `immediate / after_grading / manual`（`packages/domain/src/enums.ts:146-152`）。
17. **模块边界由静态规则把守。** `MODULE_BOUNDARY_RULES` 有三条规则：candidate-runtime
    与 attempt-lease 不得 import 名册仓储/表、不得出现 `candidate_session` 判别，
    account-only 路由不得触达名册内部（`config/architecture-policy.mjs:379-451`）；
    被禁仓储名是一个正则备选串（`config/architecture-policy.mjs:376-377`）；检查器
    逐规则扫描根目录并支持 allow 清单（`scripts/check-architecture.mjs:175-199`），
    每条规则有反证 witness 测试（`scripts/check-architecture.module-boundaries.test.mjs:5-8`）。
18. **公开入场面与主体域在 route registry 里显式声明。** `PrincipalScope` 是四值
    闭集（`apps/api/src/authz/routeRegistry.ts:68-72`）；公开的准入入口与会话生命
    周期端点单列（`apps/api/src/authz/routeRegistry.ts:2010-2035`）。
19. **会话恢复以名册注册键为选择器。** `recovery-request` 要求考试启用了名册准入、
    名册行已认领，并据此定位上一个会话（`apps/api/src/routes/admissionRecovery.ts:107-147`、
    `apps/api/src/routes/admissionRecovery.ts:187-196`）；请求体把 `registrationKey`
    定为必填（`packages/contracts/src/admission.ts:162-167`）。
20. **名册会话的展示与文案带名册字样。** `/auth/me` 的会话分支按名册行冻结快照取
    显示名，取不到时回退"名册考生"（`apps/api/src/routes/auth.ts:714-743`）；展示
    投影的第三优先级是同一个占位（`packages/domain/src/candidateDisplay.ts:43-53`）；
    `ADMISSION_SESSION_ENDED` / `ADMISSION_SESSION_ACTIVE` 的文案同样写的是
    "名册会话"（`packages/contracts/src/messageRegistry.ts:79-81`）。
21. **`requireQueue` 考试的 START 准入另有唯一权威。** `exam_admissions` 只回答
    "该考生是否被允许 START"（`docs/architecture/exam-runtime.md:271`）；resume /
    restore 不查准入（`docs/architecture/exam-runtime.md:286`）。准入会话从不替代它。

### 为什么现在决策

ADR-030 的首个切片（Mode A + Mode B）已合入 `master`，其范围声明把 #645 的其余
验收留给 Mode C 与 Mode D。本 ADR 把这两个单元成文为可评审、可施工的决策；
本 ADR 与其 follow-up（#1097）落地前，任何"已满足 #645 全部验收"的表述都不
成立；#1097 已于 2026-12-18 完成裁决并落地（见 Status 与「#645 追溯表」）。

## Decision（ACCEPTED，2026-12-12；"获准后"标明尚未实现）

### D0 — 总则：一条作答路径、四个准入入口

```text
account-session ──────┐
roster-admission ─────┤
provisional-admission ┤──▶ CandidateActor ──▶ candidate-runtime ──▶ attempt-lease
federated-admission ──┘
```

准入机制只做两件事：在没有任何可用档案时**造出一个正面的考生档案**，以及**签发
一行准入会话**。此后的排队、开考、保存、心跳、恢复、交卷、评分、结果全部是
ADR-030 的 candidate-runtime。全 ADR 适用以下不变量（规范性）：

- **I1 归属恒正。** `candidateId` 永不为 NULL，attempt、enrollment、答案、评分的
  归属列与外键不变；禁止新增可空的归属列，禁止新建"参与者"表，禁止把
  candidateId 降为映射。
- **I2 不复制作答语义。** 禁止为任何准入机制复制 Attempt / Answer / Heartbeat /
  Submit / Grading 语义；禁止引入第二套成绩或作答权威。`CandidateActor` **不新增
  字段**；candidate-runtime 与 attempt-lease **禁止**按准入机制或来源分支。
- **I3 不走 Argon2。** 临时票据与 LaunchGrant 的验证路径不得调用口令硬化函数，
  也不得改动账号口令路径的任何参数；#587 的登录包络不受本 ADR 影响。
- **I4 凭据不进 Query String 与日志。** 任何凭据不得出现在 URL 查询串。前端入口
  只接受 POST body 或 URL fragment，读取 fragment 后必须立即用
  `history.replaceState` 从地址栏抹除。凭据不得写入应用日志、审计行或错误响应。
- **I5 权威只在 PostgreSQL。** 参与人身份、会话、重放控制与结果投递的权威都是
  PostgreSQL 行；Redis / MQ 不得成为其中任何一项的权威。
- **I6 外部协议不依赖内部 UUID。** 外部系统以 `(issuerKey, externalSubject)` 与
  `(issuerKey, externalExamKey)` 寻址；Exam 内部的 Candidate / Exam UUID 不得成为
  持久协议标识，也不得出现在任何对外投影里。
- **I7 权威划分。** Exam 独占成绩事实（attempt 完成、分数、通过、结果就绪与
  发布）；上游系统独占业务副作用（开门禁、完成培训、解锁流程、发证）。Exam 禁止
  因为发出 `passed = true` 而直接控制任何外部业务状态，禁止提供改变上游业务状态
  的接口，禁止接受任何外部系统写入的成绩事实。
- **I8 身份 ≠ 报考资格。** 任何外部身份断言都不得自动等同于报考资格；报考关系
  只能由工作人员预置，或在本 ADR D6 的显式双授权下于启动时建立。
- **I9 落点纪律。** API 输入输出 Schema 与 DTO 来自 `@exam/contracts`，领域类型来自
  `@exam/domain`；所有业务数据访问经 repository，状态变化走领域 command；route
  不直接访问数据库。

**威胁索引（控制落点必须能在正文里查到；完整矩阵见「独立安全威胁分析矩阵」，
#645 逐条落点见「#645 追溯表」）：**

- 标识符伪造（可预测 selector 当证明）→ D2.1、D2.2、D5 开头、D7；
- 凭据经 URL / Referer / 日志 / 审计 / 明文 HTTP 泄漏 → I4、D2.4、D7、D8.5、D12
  （HTTP LAN 的部署风险与 Mode D 的 https 前提见 D3.1）；
- 算法混淆、密钥替换与跨协议令牌互投 → D3.1、D3.2、D3.4、D4.1、D4.2、D8.5；
- 重放（LaunchGrant、票据、Webhook、恢复、Pull 密钥）→ D2.2、D7、D8.5；
- 跨组织 / 跨签发方越权（含摘要多行命中）→ D3.1、D3.2、D5、D8.6、D12；
- 身份断言被当作报考资格（JIT 提权、名册准入考试被绕过）→ D2.3、D3.2、D5.2、D6；
- 绑定劫持与改绑（含两段式复核）→ D2.6、D5.1；
- 恢复流程的会话劫持（盲选会话、盲选改绑）→ D2.7、D7.1、D3.2；
- 公开会话签发端点的跨站利用与会话固定（Login CSRF）→ D7、SI5；
- Webhook 伪造、出站 SSRF 与投递越权 → D8.3、D8.4、D8.5；
- 上游不可用（入场、恢复、投递）→ D7.1、D8.4、D9。

### D1 — 凭据、会话与来源的统一模型（amends ADR-030 D3 的具名范围）

**决定。** 临时准入与联邦启动不新建第二套凭据或会话存储。准入凭据
（`admission_credentials`）、准入会话（`admission_sessions`）与恢复请求
（`admission_session_recovery_requests`）继续是唯一载体，只是把"必有一行名册"
放宽为"恰有一个授予来源"。

获准后的形状（未列出的列不变；`+` 为新增列，`~` 为放宽的既有列）：

```text
admission_credentials
  ~ roster_entry_id  由 NOT NULL 改为可空（为空即临时票据；不新增判别列，D2.2）

admission_sessions
  ~ roster_entry_id           由 NOT NULL 改为可空
  ~ created_by_credential_id  由 NOT NULL 改为可空
  + launch_grant_id           可空，机构复合外键 → launch_grants
  CHECK admission_sessions_grant_origin —— 下列三支恰居其一：
    名册：roster_entry_id 非空 ∧ created_by_credential_id 非空 ∧ launch_grant_id 空
    临时：roster_entry_id 空 ∧ created_by_credential_id 非空 ∧ launch_grant_id 空
    联邦：roster_entry_id 空 ∧ created_by_credential_id 空 ∧ launch_grant_id 非空

admission_session_recovery_requests
  ~ roster_entry_id / candidate_profile_id / previous_session_id 改为可空
  CHECK roster_entry_id 非空 ⇒ 三列同时非空（名册形态，在请求时即写定）
  CHECK candidate_profile_id 与 previous_session_id 同空或同非空
  CHECK approved_at 非空 ⇒ previous_session_id 非空
```

存量数据全部落在"名册"分支（今天这些列都是 `NOT NULL`），回填即默认值，不需要
数据改写。**重签会话沿用原会话的授予来源**：现状的重签会话逐列沿用原会话的
名册行与授予凭据（`apps/api/src/routes/admissionRecovery.ts:333-344`），获准后
临时会话的重签同理，联邦会话的离线重签复制原会话的 `launch_grant_id`（D7.1）；
所以同一组 CHECK 对重签产生的会话同样成立。

**会话不变量（规范性，对三种来源一视同仁）：**

- **SI1 来源唯一。** 每个会话行恰有一个授予来源，由数据库 CHECK 强制；禁止出现
  零个或多个来源的会话行。
- **SI2 机制同构。** 令牌生成与摘要存储、Cookie 传输、`expiresAt` 的计算
  （`admissionSessionExpiry`）、认证判定（`isAdmissionSessionEnded`）、
  `bound_attempt_id` 的 first-binding CAS、显式吊销，全部沿用 ADR-030 D3，禁止为
  任一来源另写一套。
- **SI3 连续性同构。** 自然到期只限制新入场；已绑定未终态 attempt 的会话不因
  `expiresAt` 到达而被 401；attempt 截止是连续性权威。凭据（票据 TTL、
  LaunchGrant TTL）的到期与会话寿命互不推导。
- **SI4 撤销二分同构。** 撤销未兑换凭据只阻止新兑换；撤销会话或租约立即拒绝受
  保护访问，但不是交卷——attempt 保持 `in_progress`、已确认答案与原截止不变，
  到期仍按原截止规则收卷。
- **SI5 浏览器单槽与双主体互斥同构。** 本 ADR 的两个入场端点在请求携带有效
  `auth-token` 时返回 409 `ACCOUNT_SESSION_ACTIVE`，且不消费凭据。携带有效
  `admission-session` 时：临时入场端点与名册路径一致，一律 409
  `ADMISSION_SESSION_ACTIVE`（一张新票据必然是另一名考生，不存在"同一身份"）；
  联邦入场端点先解析身份，属于同一 `(candidate, exam)` 时幂等，否则 409（D7）。
  两种 409 都不消费凭据；无效或已结束的 Cookie 按缺失处理。两道门都必须在消费
  凭据**之前**判定，判定依赖不可用（无法确认 Cookie 是否有效）时 fail-closed
  返回 503 `AUTHZ_UNAVAILABLE`，同样不消费凭据（现状顺序与行为见
  `apps/api/src/routes/admissionRedemption.ts:98-135`）。
- **SI6 模式是派生事实。** 准入模式（`roster` / `provisional` / `federated`）由
  哪个来源列非空派生，只存在于仓储的行映射里，**禁止落库为第二个判别列**，禁止
  进入 `CandidateActor`，禁止被 candidate-runtime 或 attempt-lease 读取。它只被
  准入模块自身、考务读面与审计消费。
- **SI7 会话状态由时间戳派生。** 不新增状态枚举：未吊销且按 `ExamSessionPolicy`
  未结束即 `active`；`revoked_at` 非空即 `revoked`；其余为自然 `ended`。被更新
  的会话取代的旧会话记为 `revoked`，取代关系由审计行表达，不新增 `superseded`
  列。

**状态模型汇总（最小状态；除时间戳与上述列外不引入任何状态列）：**

| 对象 | 状态 | 转换（命令或事务） | 终态 |
| --- | --- | --- | --- |
| 准入凭据（名册凭证与临时票据） | `issued` / `consumed` / `revoked` / `expired`（派生） | 兑换事务 CAS 消费；撤销命令 | `consumed`、`revoked` |
| 准入会话 | `active` / `revoked` / `ended`（派生） | 入场事务创建；start 回填 attempt；吊销或重签；自然结束 | `revoked`、`ended` |
| LaunchGrant 记录 | 行存在即已消费 | 随兑换事务插入 | 无（永不删除） |
| 签发方 | `enabled` / `disabled` | 启用；禁用（同事务吊销会话） | 无 |
| 外部身份绑定 | `active` / `revoked` | 绑定或 JIT 绑定；解绑；更正（旧行置 `revoked`） | `revoked` |
| 外部考试绑定 | `active` / `revoked` | 创建；撤销 | `revoked` |
| 结果投递行 | `pending` / `processing` / `retry_wait` / `sent` / `dead` / `cancelled` | 领取；成功；重试；死信；失效取消；重排或重新武装 | `sent`（`dead` 可重排；`cancelled` 可在授权恢复后重新武装） |

### D2 — Mode C：临时（匿名）准入

#### D2.1 语义与身份

临时准入表示"这场考试接受不具名参与者持一次性高熵票据入场"。

- 临时考生是**正面的考生档案**。每次成功兑换在同一事务内创建恰一行
  `candidate_profiles`：`user_id = NULL`、`source = 'provisional'`、`fields = {}`。
  获准后 `candidate_profiles_source_check` 扩为
  `('account', 'roster', 'provisional', 'federated')`。
- "匿名"的含义是 Exam 不持有该考生的任何真实身份资料，**不是没有归属**：其
  attempt、答案、评分、审计与账号考生同构，归属同样是 `(organizationId, candidateId)`。
- **票据不承载身份。** 临时票据没有注册键、座位号、学号之类的 selector；票据
  本身既是唯一 locator 也是唯一 proof。禁止为临时票据引入任何可预测的定位符，
  禁止用 `Argon2(可预测标识)` 之类的伪口令充当证明。
- **一票一人。** 一张票据至多兑换出一名考生。同一自然人持两张票据即是两名考生，
  系统无从识别；按 `candidateId` 计的冻结策略（重考次数、及格后停考）因此**不
  约束自然人**。需要按人限制重考的考试不得使用临时准入——该判断由考务在签发
  票据时负责，系统不提供也不声称提供这种约束。
- **成绩不对到实名自然人。** 临时考生的 attempt、答案、评分与成绩交付只归属
  `(organizationId, candidateId)`；Exam 不持有其真实身份，成绩在设计上**不对到
  实名自然人**，这是 Mode C 的既定语义而不是待补的缺口。需要实名成绩的考试不得
  只以临时票据入场。考生事后按 D2.6 绑定账号或外部身份的，展示与报表自此按
  D2.6 读取当前身份资料；在此之前，成绩只对应一个匿名的 `candidateId`。

#### D2.2 票据即准入证明

临时票据是 `roster_entry_id` 为空的准入凭据行。凭据类型由该列是否为空**派生**，
数据库不另存判别列（与 SI6 同一纪律）；请求体里的 `kind` 只是线格式判别符
（D2.3），不落库。

| 环节 | 规范性条款 |
| --- | --- |
| 生成 | `generateToken()` 产生 256-bit CSPRNG 令牌；只持久化其 SHA-256 摘要；禁止 Argon2，禁止可推测、可枚举或带语义的码 |
| 签发 | 工作人员命令（D2.3）；`operationId` 幂等，重试返回同一凭据而不铸第二张；明文只在首次签发响应里出现一次 |
| 消费 | 单语句 CAS（`consumed_at IS NULL ∧ revoked_at IS NULL ∧ expires_at > now`）；并发兑换恰有一个胜者 |
| 到期 | `expires_at` 只决定票据能否被兑换；已兑换者不受影响（SI3） |
| 撤销 | `admission.credential.revoke`：只阻止未兑换票据。命令**必须**以 `consumed_at IS NULL` 为前提（现状 `revokeById` 只检查 `revoked_at IS NULL`，`packages/db/src/repository/admissionCredentialRepo.ts:218-235`）；对已消费凭据的撤销请求返回同形 409，因此已消费行不会带 `revoked_at`。对已兑换产生的会话、admission 行与租约零影响（SI4） |
| 形态 | **一次性、一票一人**。本 ADR 不提供考试级共享票据或公开链接（Q1） |

#### D2.3 签发命令

- 端点沿用 `POST /exams/:examId/admission-credentials`，请求体在
  `@exam/contracts` 中扩为判别联合：名册形态（`rosterEntryId` + `operationId` +
  `ttlSeconds`）线格式不变；临时形态为 `kind = 'provisional'` + `operationId` +
  `ttlSeconds`（现状请求体见 `packages/contracts/src/admission.ts:82-86`）。线格式
  的 `kind` 只选择校验分支，不是数据库列（D2.2）。
- 授权：`ExamAdmissionCredentialIssue` × `Scope.Exam`，首轮 Admin-only——与名册
  凭证同权限（`packages/authz/src/catalog.ts:83-96`）。两种形态共用同一权限与
  同一端点。
- **幂等键是部署级 `(organizationId, operationId)`，并且必须核对考试与形态。**
  幂等语义保持现状的部署级键（现状的幂等唯一索引是
  `(organization_id, operation_id)`，`packages/db/src/schema/pg.ts:2818-2821`）：
  重试返回同一凭据。命令还必须把既有行的 `examId` 与形态（`roster_entry_id`
  是否为空）与本次请求比对，不一致即同形 409——禁止把别的考试的凭据（及其
  `examId` / `rosterEntryId`）回给本请求。唯一索引不变，跨考试同 `operationId`
  因此仍被唯一键结构性拒绝。
- 校验点，**按形态分别适用**（任一失败即拒绝，不签发）：
  - 名册形态**不新增任何校验**，保持现状：ceiling 允许 `admission.roster`；名册
    行存在且属于路径考试（否则 404）；名册行未撤销（否则 409）——与现状一致
    （`apps/api/src/routes/admissionRoster.ts:487-502`）。
  - 临时形态：考试存在且属于当前机构；考试状态为 `published` 或 `open`；考试
    未开启 `requireRosterAdmission`（见 D2.5；
    `packages/domain/src/types.ts:262-272`）；
    `expiresAt` 不得晚于 `admissionSessionExpiry(exam, now)`（票据不能比入场
    窗口活得更久）；部署 ceiling 允许 `admission.provisional`（新增产品承诺，
    必须经 guard）。
- 失败行为：跨机构或不存在的目标 → 404 `RESOURCE_NOT_FOUND`（不泄露跨机构
  存在性）；状态不符、`requireRosterAdmission` 为真、幂等键指向别的考试 → 409
  `RESOURCE_CONFLICT`；ceiling 不允许 → 由 ceiling guard 拒绝（与名册命令同一
  错误映射，不另立错误码）。
- 审计：与签发同事务写 `admission.credential.issue`，actor 为操作员，target 为
  凭据，metadata 含 `examId`、`credentialId`、`operationId`、`newlyIssued`、
  `credentialKind: 'provisional'`；**不得含令牌或其摘要**。
- 数据落点：`admission_credentials` 一行（`roster_entry_id` 为空即临时票据）；不
  创建名册行；此时尚不创建档案（档案在兑换事务内创建）。

#### D2.4 兑换事务

端点、契约与前端入口沿用名册路径：`POST /admission-sessions/redeem`，请求体
`{ token }`，响应 `{ redeemed: true, examId }`
（`packages/contracts/src/admission.ts:215-221`），入口页沿用 `/admission/redeem`。
分支只发生在准入模块内部（按凭据的 `roster_entry_id` 是否为空），candidate-runtime
无感知。

兑换必须在**一个事务**内按序完成：

1. **CAS 消费**票据（唯一仲裁者；并发败者得到同形拒绝）。
2. **物化档案**：插入一行 `candidate_profiles`（`source = 'provisional'`）。CAS 单
   胜者保证一票一档案；禁止懒创建，禁止为同一票据插入第二行。
3. **收敛 enrollment**：`ensureAssigned`（现状见
   `packages/db/src/repository/enrollmentRepo.ts:163-190`）——已存在的 enrollment
   保持原生命周期不动。
4. **创建准入会话**：`roster_entry_id` 为空、`created_by_credential_id` 指向该票据、
   `expiresAt = admissionSessionExpiry(exam, now)`。
5. **审计**：`admission.credential.redeem`，actor 为 `candidate:<candidateId>`，
   metadata 含 `credentialId`、`examId`、`sessionId`、`credentialKind: 'provisional'`。审计
   失败则整个兑换回滚。

事务外的快速拒绝与事务内的权威判定都与名册路径一致。事务内**锁下复核考试行**
（`findByIdForUpdate`，`packages/db/src/repository/examRepo.ts:317`），再次确认
状态与 `requireRosterAdmission`：兑换事务默认是 REPEATABLE READ
（`packages/db/src/types.ts:286`），普通读看不到快照之后提交的 `canceled` /
`archived`；只有锁下读才能与 cancel 的"lock → reconcile → guard"事务
（`apps/api/src/routes/exam.ts:1784-1791`）串行化——锁序冲突表现为序列化错误，
事务重试后看到终态并同形拒绝（与名册兑换对名册行加锁的同一手法，
`apps/api/src/routes/admissionRedemption.ts:220-227`）。与名册路径的差异是：
没有名册行复核（本形态没有名册行）；要求 `requireRosterAdmission` 为 `false`
（原因见 D2.5）；ceiling 换成 `admission.provisional`（只挡新入场）；档案以
新插入而不是 `materializeProfile` 幂等写入。

- **同形失败**：未知、已消费、已撤销、已过期、考试不存在、考试被 `canceled` /
  `archived`、`requireRosterAdmission` 为真、ceiling 不允许，一律返回同一个 409
  `RESOURCE_CONFLICT`（现状形状见
  `apps/api/src/routes/admissionRedemption.ts:141-149`），不得成为存在性或配置
  oracle。前端只呈现一个"票据无效、已撤销或已过期"态。
- **交付**：会话令牌只以 HttpOnly + SameSite=Strict Cookie 下发（现状传输见
  `apps/api/src/lib/admissionSession.ts:25-32`）；禁止进入响应体、URL 或日志。
  Cookie 的 `Secure` 随 `publicWebOrigin` 是否 https 决定
  （`apps/api/src/lib/admissionSession.ts:29`）；HTTP LAN 部署下 Cookie 以明文
  传输，这是 runbook 第 158–175 行显式接受的部署风险，临时准入不额外豁免。

#### D2.5 档案可见性、展示与保留

- **默认不可见。** 临时档案不出现在机构候选总表（该列表按 `source = 'account'`
  等值过滤，新来源自然被排除），只在本场考试的准入视图、成绩列表、阅卷工作面与
  成绩交付导出中可见；与 ADR-030 D1 对名册来源的口径一致（与 D2.8 同一清单）。
- **展示占位按来源区分。** 纯投影 `projectCandidateDisplay` 的第三优先级输出三个
  显式占位：名册考生、临时考生、外部考生（现状输入只有 `accountName` /
  `rosterSnapshotName`，见 `packages/domain/src/candidateDisplay.ts:31-36`；第三
  优先级是单一常量"名册考生"，`packages/domain/src/candidateDisplay.ts:19`）。获准后**输入增加来源**（
  `account` / `roster` / `provisional` / `federated`，由调用方从档案行的
  `source` 读取），占位按来源映射；投影仍只有这一处实现。禁止用 `"-"` 冒充
  姓名，禁止因投影为空丢行。`/auth/me` 的会话分支与考务读面必须复用同一投影并
  传入来源（现状绕开投影、直接查名册行并回退"名册考生"，
  `apps/api/src/routes/auth.ts:714-743`；API 侧载荷见
  `apps/api/src/lib/candidateDisplay.ts:14-56`）。
- **无账号会话的展示短码按来源生成。** `/auth/me` 会话分支现状把 `username` 合成
  为固定的 `roster-` 前缀（`apps/api/src/routes/auth.ts:735`），临时与联邦会话
  套用会得出错误的来源。获准后必须按来源合成：临时来源形如
  `provisional-<candidateProfileId 前 8 位>`，联邦来源使用不含签发方标识与
  `externalSubject` 的中性前缀（如 `federated-<candidateProfileId 前 8 位>`）；
  线格式不变（`username` 仍是字符串，`packages/contracts/src/auth.ts:96`）。短码
  取自服务器生成的随机 `candidateProfileId`，**只用于展示与考务控制台的单人
  处置区分**——占位同为"临时考生"的多名考生靠它区分，撤销会话等处置才能落到
  对的人身上。它不是凭据，也**绝不是入场或恢复的 selector**：入场只认票据 /
  LaunchGrant，恢复只认已消费票据 / `handoffCode`（D2.1、D2.7），知道短码不授予
  任何能力。控制台侧"票据 → 会话 → 考生"的直接链路见 D13 的 `credentialId`。
- **施工前置条件：无账号障碍以 `user_id` 判据全库重扫。** ADR-030 D6 列出的四类
  无账号障碍（JOIN 缺席、`leftJoin` + fail-closed、EXISTS 过滤、归属判据 / wire
  契约 / 写侧依赖，
  `docs/adr/ADR-030-candidate-identity-and-answer-lease-takeover.md:880-902`）必须
  先落地，Mode C / D 才能施工；重扫与改造的唯一判据是
  `candidate_profiles.user_id` 是否为空，**不得以 `source === 'roster'` 或
  `roster_entry_id` 写死**——临时与联邦档案同样 `user_id` 为空，却没有名册行。
  三处现网位置必须同步修正：恢复视图对无名册档案的展示名回退 `"-"`
  （事故聚合 `packages/db/src/repository/recoveryRepo.ts:972`、恢复队列
  `packages/db/src/repository/recoveryRepo.ts:2471`、恢复操作详情的候选摘要
  `packages/db/src/repository/recoveryRepo.ts:1977`），违反上面的"禁止用 `"-"`
  冒充姓名"；审计 actor 名只按名册行水合
  （`apps/api/src/lib/candidateDisplay.ts:80-98`），临时与联邦考生会被显示成
  "名册考生"。
- **保留期不特殊化。** 临时档案与其他来源档案适用同一保留与清理规则，不因"临时"
  而单独缩短或延长；本 ADR 不引入任何档案清理路径。
- **考试范围。** 档案是机构级档案，授权是单场考试的（`examScope = single`）。
  不存在"临时考试"这一考试类别：`published` / `open`、且未开启
  `requireRosterAdmission` 的考试都可以由考务签发临时票据（D2.3），是否使用由
  考务决定。考试自身冻结的策略对临时考生同样生效、不按来源分支（I2）——例如
  开启了 `requireRosterAdmission` 的考试独立蕴含单端作答
  （`packages/domain/src/attemptLease.ts:42-52`）；但这类考试不接受临时/联邦
  入场（D2.3、D3.2），所以该例只说明"如果存在临时会话，单端策略照旧适用"。
- **不设考试级开关。** 临时准入不新增冻结 control flag：准入的事实就是"考务为该
  考试签发了票据"，由 ceiling 与签发权限两道门把守（被否决方案见 Rejected
  alternatives）。`requireRosterAdmission` 是"本考试以名册作为准入机制、名册考生
  由工作人员核验身份"的声明（`packages/domain/src/types.ts:262-272`）；它**不**
  关闭账号考生的既有入场路径（as-built 的 candidate-runtime 不读该标志，
  `apps/api/src/routes/attempts.candidate.ts:753-760` 的 start 前置只查运行时身份
  与考试资格）。但机构把某场考试声明为名册准入时，匿名（临时）与外部系统断言的
  （联邦）入场与该声明冲突，因此两者都被拒绝（D2.3、D3.2、D5.2）——这是本 ADR
  的显式策略选择，不是从该标志推导出的排他性。
- **在已发布考试上开启名册准入必须清场。** 现状允许对 `published` / `open` 考试
  开启该标志（`apps/api/src/routes/admissionRoster.ts:902-907` 的状态门；:909 是
  已开启的幂等分支）。开启命令在事务内先 `findByIdForUpdate` 锁考试行（现状
  `apps/api/src/routes/admissionRoster.ts:888`），再检查：该考试没有**仍可
  兑换**的临时票据（未消费、未撤销、未过期）、没有**仍活跃**的临时/联邦会话
  （未吊销且未按 SI7 自然结束）、没有 `active` 的联邦考试绑定、没有处于
  `in_progress` / `disrupted` 的临时/联邦 attempt、也没有**已批准未领取**的
  临时/联邦恢复请求（`roster_entry_id` 为空、`approved_at` 非空、`consumed_at`
  为空、未过期；名册形态的恢复请求属于名册路径，不阻塞）；否则 409。自然结束的
  旧会话与过期票据不阻塞。清场的语义是"开启之后，匿名/联邦考生既不能新入场，
  也不能凭旧票据重签继续"：D2.4 的锁下复核挡住兑换，D2.7 的**审批与领取**都
  要求该考试未开启此标志（领取是独立事务，见 D2.7 第 3 步）。

#### D2.6 绑定：单调、显式、可审计

绑定状态是派生事实，不落库：

```text
UNBOUND  user_id 为空 且 无 active 外部身份绑定
  │ bind(proof) ── 普通路径（仅此一条方向）
  ▼
BOUND    user_id 非空 或 存在 active 外部身份绑定
  │ 更正、解绑 ── 特权命令 + 审计
  ▼
BOUND / UNBOUND
```

- **普通路径只允许 `UNBOUND → BOUND`**，且必须是显式命令，不是登录或入场的副作用：
  - 绑定到账号：ADR-030 D2 的 `candidate.binding.bind`（`planCandidateBindingTransition`
    的 `bind` 分支要求档案未绑定，见 `packages/domain/src/admission.ts:109-113`）。
    `claim` 仍只限名册来源（`packages/domain/src/admission.ts:124-131`）。
  - 绑定到外部身份：D5 的 `integration.identity_binding.bind`。
- **禁止**经普通考生路径把 `BOUND(A)` 变成 `BOUND(B)`，禁止静默地把一名参与者
  转换成另一名。更正只能走特权命令并留痕：账号轴沿用 ADR-030 D2 的
  `candidate.binding.rebind`（其复核机制归 ADR-030，本 ADR 不展开）；外部身份轴
  走 D5.1 的两段式改绑——请求与复核是两个命令、两个不同账号，复核者由服务器从
  请求上下文解析，绝不取自请求字段。
- **两条绑定轴互相独立**，各自单调。档案已绑定外部身份后再绑定账号，是在未绑定
  的账号轴上做一次普通 bind，不构成改绑；访问随当前绑定迁移是 ADR-030 的明示风险
  接受，本 ADR 不扩大它。
- **两个临时身份不能绑到同一个持久身份。** 每次兑换各建一档，绑定不归并档案：
  目标账号已有本机构档案 → `CANDIDATE_IDENTITY_CONFLICT`；目标
  `(issuer, subject)` 已绑到别的档案 → `EXTERNAL_IDENTITY_CONFLICT`。档案归并是
  独立决策（ADR-030 Independent boundaries 第 7 项）。
- **临时档案的绑定必须有持票核验依据。** 临时档案（`source = 'provisional'`）没有
  账号、没有名册行，也没有任何可核对的身份资料。凡**首次**把账号或外部身份
  关联到临时档案，以及外部身份轴的两段式改绑把 `to` 指向临时档案，都必须要求
  考生**出示其已消费票据**（明文，只经请求体提交），并由
  服务器核验：按摘要找到票据、`consumed_at`
  非空、且该票据创建的会话所属档案（`admission_sessions.created_by_credential_id`
  → `candidate_profile_id`，即 D2.7 第 1 步所依赖的同一条查询）恰是本次要绑定的
  目标档案。前者覆盖两条命令：从 `UNBOUND` 出发的普通 bind——账号轴的
  `candidate.binding.bind` 与外部身份轴的 `integration.identity_binding.bind`；
  后者即改绑的复核命令（D5.1；绑定在复核时生效，核验也在复核时做）。账号轴的
  `rebind` 要求档案已绑定账号
  （`packages/domain/src/admission.ts:144-148`），不能把未绑定的临时档案首次
  关联到账号；已绑定账号的临时档案在账号轴上的后续改绑沿上文 ADR-030 的既有
  复核语义，本 ADR 不为其追加持票要求。未知、未消费与不相符的票据一律同形
  409，不写入绑定。这与 D2.7 的
  恢复核验同构：已消费票据既是恢复 selector，也是"这名持票人就是这个匿名档案"
  的唯一证据。**严禁**工作人员在没有持票证明的情况下把一个匿名档案指定给任何
  人——那等于把该档案名下的 attempt 与成绩划给任意人。这些命令的同事务
  审计 metadata 必须包含核验依据 `credentialId`，不得含票据明文或摘要（D12）。
  票据遗失时没有替代核验路径，与 D2.7 的"票据与设备都丢失时没有恢复路径"是
  同一代价。
- **绑定时点不限**：开考前、作答中、交卷后都可以（临时档案只可能在兑换之后
  存在，且在每个时点都须持票核验）。绑定永不改写既有 attempt 的 `candidateId`
  （EXSEM-015）。
- **证据保留**：票据签发、兑换、撤销与会话事件的审计行（append-only）加绑定事件
  账本（`audit_logs` 中的操作者、依据、前后指向）。匿名状态本身没有可保留的身份
  字段；禁止为此冻结任何额外资料，`AUDIT_GRADE_IDENTITY_POLICY` 不变。
- **结果与导出的身份权威**不变：展示与报表读取当前身份资料；绑定后账号名进入
  第一优先级，不提供任何历史身份重放。

#### D2.7 临时会话的恢复（amends ADR-030 D3 的恢复选择器）

临时票据是一次性的，浏览器进程退出后会话 Cookie 丢失（它不设 `Max-Age`，见
`apps/api/src/lib/admissionSession.ts:25-32`）。考生与 Exam 之间唯一的共享
selector 就是票据本身：**已消费的票据仍是恢复 selector，但不再是入场 proof**。
恢复沿用名册路径的三段形状，只是 selector 从注册键换成票据，并且**操作员不再
自由选择会话**——请求行由票据绑定到该考生及其最近会话，审批只能确认、不能改指。

1. **新端发起。** `POST /admission-sessions/recovery-request` 的请求 Schema 扩为
   判别联合：名册形态必带 `registrationKey`；临时形态带 `{ examId, token }`
   （原票据；只接受请求体字段，不接受查询串）；联邦形态的 `handoffCode` 见
   D7.1。服务器按摘要找到票据、确认**已消费**且属于该考试，取该票据创建的最近
   一个会话，把请求行绑定为 `candidate_profile_id` + `previous_session_id`
   （`roster_entry_id` 为空），设置短期 HttpOnly `recovery-device` Cookie 并
   返回 request id（非 bearer 定位符）。
   **票据的 `expires_at` 不参与这里**：它只决定票据能否被兑换（D2.2、SI3），
   已消费票据在 TTL 之后仍是有效 selector——否则"票据短于 attempt"会让唯一
   恢复路径失效。`revoke` 只写未消费票据（D2.2 的撤销命令以 `consumed_at IS
   NULL` 为条件），所以"已撤销"只可能出现在未消费行上；失败集是：未知、未消费
   （含已撤销）、别的考试；一律同形响应，不落行。
2. **考务审批。** 审批端点（`.../recovery-requests/:requestId/approve`，
   `session.reissue`，`ExamAdmissionSessionReissue`）**不接受 `sessionId`**：服务器
   使用请求行已绑定的会话，按统一锁序取锁（考试行 → 档案 → 会话），校验请求
   未审批、未过期，考试状态
   不是 `canceled` / `archived`，会话属于同机构同考试且来源是临时票据（授予凭据
   的 `roster_entry_id` 为空），且**该考试未开启 `requireRosterAdmission`**
   （D2.5 的清场保证开启之后不再重签临时会话）；随后
   在同一事务内吊销该考生该场考试的全部未吊销会话，再写 `approved_at` /
   `approved_by` 与
   `verificationBasis`（"先吊销、后 approve"，与现状审批的相对顺序一致，
   `apps/api/src/routes/admissionRoster.ts:783-812`；D1 的 CHECK 要求 `approved_at`
   非空时定位列已就位，临时形态在请求创建时已满足）。
3. **新端领取。** `POST /admission-sessions/recovery-claim`（契约与行为不变）：
   一次性消费请求，签发新的准入会话，并以该考生该场考试处于 `in_progress` /
   `disrupted` 的 attempt 为 `boundAttemptId`
   （`apps/api/src/routes/admissionRecovery.ts:320-343`）；令牌只经 Cookie 交付。
   审批与领取是**两个事务**，所以领取必须**重新做一遍授权判定**（锁下）：按 D7 的统一锁序先锁下复核考试行、再锁
   档案行、再检查该考生该场考试的会话（本路径不涉及签发方与绑定），要求请求仍为
   已批准未消费未过期、考试状态不是
   `canceled` / `archived`、且未开启 `requireRosterAdmission`、该考生该场考试
   没有其它未吊销会话；任一不满足即同形 409。禁止把审批时的判定当作领取时的
   前提——审批之后开启名册准入、取消考试或撤销会话都在这里被挡住。联邦行另有
   D7 的部分唯一索引兜底；临时行的兜底只有档案行锁与这次查询，没有数据库级
   唯一约束。本步在持有考试行锁时插入的新会话以在考 attempt 为
   `bound_attempt_id`，会经外键对该 attempt 行取 `FOR KEY SHARE`，与引擎"先
   attempt 行、后考试行"的顺序互逆；因此领取事务必须保持幂等可重试，以 `40P01`
   全局重试为预期处置（D7「锁序的两个边界」第 1 条）。

- **实现义务（与 as-built 的差异必须显式落地）。** 现状的 `recovery-request` 在
  考试未启用 `requireRosterAdmission` 时直接返回同形响应且不落行
  （`apps/api/src/routes/admissionRecovery.ts:116`）；仓库的 `create` 要求名册三列
  非空（`packages/db/src/repository/admissionRecoveryRepo.ts:70-99`），
  `findPendingByDeviceDigest` 要求 `candidateProfileId` + `previousSessionId`
  （`packages/db/src/repository/admissionRecoveryRepo.ts:144-152`）；审批端点没有
  请求体 Schema（`apps/api/src/routes/admissionRoster.ts:725-745`）。获准后：临时
  形态的请求行在**任何**考试上都会落行（不要求 `requireRosterAdmission`）；
  `create` 的输入改为"名册三列或临时两列"的判别联合；审批端点增加只含
  `verificationBasis` 的请求体，**不含** `sessionId`。另需一个按
  `created_by_credential_id` 取最近会话的仓储查询（现状方法集见
  `packages/db/src/repository/admissionSessionRepo.ts:76-254`，没有这个查询），
  供第 1 步把请求行绑定到票据创建的会话。
- **恢复领取的写入字段。** `recovery-claim` 创建新会话时需要能写
  `launch_grant_id`（D7.1 第 4 步复制联邦会话的授予来源），而现状
  `admissionSessionRepo.create` 的输入没有这个字段
  （`packages/db/src/repository/admissionSessionRepo.ts:76-88`）；该输入必须扩展，
  否则联邦分支的 CHECK 无法满足。
- 禁止在操作员控制台执行会 Set-Cookie 的重签；控制台响应、审计与日志不得含令牌。
- **会话列表的读权限与重签权限分开。** 考务会话列表现状由
  `ExamAdmissionSessionRevoke` 把守（`apps/api/src/routes/admissionRoster.ts:1119-1123`）；
  获准后列表改由只读权限 `ExamAdmissionSessionView`（`exam.admission.session.view`，
  `Scope.Exam`，首轮 Admin-only）把守，只持有重签权限的操作员也能完成审批。
- **审批失败行为**：请求不存在 → 404 `RESOURCE_NOT_FOUND`；已审批、已领取、
  已过期、会话来源不符 → 409 `RESOURCE_CONFLICT`（与现状审批的 404/409 二分一致，
  `apps/api/src/routes/admissionRoster.ts:822-830`）。
- 单端作答的考试：重签只恢复**会话**，不转移租约；新端仍须按 ADR-030 D8 办理
  授权换机。
- 审计：沿用 `admission.session.reissue`，审批与领取各写一次（现状如此：审批
  以操作员为 actor、target 为被取代的旧会话；领取以 `candidate:<candidateId>`
  为 actor、target 为新会话，见 `apps/api/src/routes/admissionRoster.ts:802-812`、
  `apps/api/src/routes/admissionRecovery.ts:360-379`），metadata 增加
  `credentialKind: 'provisional'`；审批那一次另含请求行 id 与 `verificationBasis`。
- **票据与设备都丢失时没有恢复路径**：考务只能另签一张新票据（新考生、新
  attempt），旧 attempt 按截止收卷。这是匿名准入的显式代价，不是缺陷。
- 安全边界：票据作为 selector 不授予任何新的入场能力（已消费的票据不能再兑换）；
  审批仍要求考务当面核验持票人并记录依据。请求行与票据绑定，使"考务被诱导把
  另一名考生的会话签给请求者"不再取决于操作员从列表里盲选。

#### D2.8 结果与导出

- 临时考生**必须**出现在本场成绩列表、阅卷工作面与发布门后的成绩交付导出里，
  不得按来源过滤（ADR-030 D6 / C4 口径）；行数与统计一致。这些行以
  `(organizationId, candidateId)` 归属，未绑定时按 D2.5 的来源占位展示：
  **成绩设计上不对到实名自然人**（D2.1），成绩交付导出不得为临时考生伪造姓名
  或身份字段。
- 自助查分不开放：准入会话的固定能力子集不含 `ScoreOwnView`
  （`packages/authz/src/presets.ts:280-289`）。交卷确认对本次会话可见；会话绑定
  终态 attempt 后按结束态处理。
- 临时考生不进入外部结果投递，除非之后按 D2.6 绑定了外部身份（届时适用 D8.3
  的入队规则）。

### D3 — Mode D：签发方信任与配置模型

#### D3.1 external_issuers（组织级白名单）

获准后新增 `external_issuers`，每行一个签发方。**不在白名单里、或已禁用的签发方
签发的一切令牌一律无效。**

```text
external_issuers
  id, organization_id
  issuer_key           签发方标识 = LaunchGrant 的 iss；大小写敏感、精确匹配
  display_name
  algorithm            'RS256' | 'ES256'（闭集 CHECK）；服务端固定，不由令牌选择
  public_key           PEM（SPKI），非机密
  key_fingerprint      SHA-256(SPKI) 十六进制；密钥变更、重新启用与审计核对用
  previous_public_key / previous_key_expires_at   可空；重叠窗口默认关闭（D3.4）
  status               'enabled' | 'disabled'；disabled_at / disabled_by
  disabled_key_fingerprint  可空；禁用当时的 key_fingerprint（重新启用要求密钥已轮换，D3.4）
  allow_jit            E1 的第一重授权（签发方级），默认 false
  result_api_key_digest    Pull API 密钥的 SHA-256 摘要；可空；UNIQUE WHERE NOT NULL
  webhook_endpoint_url     可空；为空表示该签发方只用 Pull
  created_at / updated_at
  UNIQUE (issuer_key)   部署内唯一，不与 organization_id 复合
```

- **只存公钥。** 表中不得出现任何签发方共享密钥；私钥永远在上游。账号 JWT 的
  HS256 secret 与本表无关，禁止被任何联邦验证路径读取（防跨协议密钥混淆）。
- **创建即含信任根，替换是独立权限。** `public_key`、`algorithm`、`key_fingerprint`
  在创建时写入（列 NOT NULL），因此**创建命令同时要求
  `IntegrationIssuerManage` 与 `IntegrationIssuerKeyManage`**；创建后的替换/轮换
  只要求 `IntegrationIssuerKeyManage`，改名与 Webhook 只要求
  `IntegrationIssuerManage`。每次密钥变更审计记录前后指纹。持有该权限的管理员
  可以替换公钥并冒充该签发方——这是本模型的内生信任点；控制是权限分离、指纹
  审计、配置界面的指纹核对，以及禁用后的重新启用必须使用新密钥（D3.4）。
- **算法固定在服务端。** `algorithm` 是工作人员配置的事实；令牌只能匹配它。
- **机构锚点**来自签发方行的 `organization_id`；解析顺序是"先由 `iss` 找到签发方
  行，再以其机构为锚"，禁止从令牌或请求参数读取机构标识。因此 `issuer_key` 必须
  在部署内唯一：公开的启动端点在解析出签发方之前没有机构锚点，
  `(organization_id, issuer_key)` 的复合唯一会让同一个 `iss` 有两种解释。
- **Pull 密钥摘要唯一。** `result_api_key_digest` 上加 `UNIQUE`（部分索引，
  `WHERE result_api_key_digest IS NOT NULL`）：同一摘要不得挂在两个签发方上。
  认证按摘要解析，命中零行或多行一律同形 401（D8.6）——多行命中在数据库约束下
  不会出现，认证函数仍必须 fail-closed。
- **部署级配置**（不是机构数据）经 runtimeConfig 启动期读取，登记到配置权威表
  （现状见 `docs/architecture/configuration-authority.md:179-210`）：
  - `admission.federated` 的部署前提：`publicWebOrigin` 必须是 https，或为纯
    loopback origin（`localhost` / `127.0.0.1` / `[::1]`——单机部署与 CI 向
    浏览器交付 LaunchGrant 的唯一 http 豁免面），否则启动失败（fail-closed）。
    LaunchGrant 是 bearer 断言，只允许经 https 页面（或纯 loopback 的本地
    页面）交付。runbook 的**传输模式** Mode A（LAN HTTP）/ Mode B（HTTPS
    ingress）（`docs/deployment/mvp-deployment-runbook.md:164-177`）与本文的
    准入 Mode A/B/C 是两套无关的 Mode 标签；非 loopback 的 HTTP LAN 传输下
    `publicWebOrigin` 不是 https，该部署仍不能启用 `admission.federated`
    （即：Mode A 部署仍完整支持账号 / 名册 / 临时准入）。
  - federation audience：LaunchGrant 的 `aud` 必须等于它；追加 `admission.federated`
    时必填，缺失则启动失败；
  - 外部结果签名私钥、算法与 `kid`：追加 `integration.external_result` 时必填；
    `kid` 写入每个 Webhook JWS 头，上游按 `kid` 在其可信公钥集合里选择（D8.5）；
  - 外部 Webhook 目标允许网段（默认空 = 只允许公网地址）：D8.4 的出站策略用它
    显式放行私网目标。
  `@exam/auth` 只提供签名/验证机制，密钥以显式参数传入，不读环境。

#### D3.2 管理命令与授权

首轮全部 Admin-only；scope 取 ADR-010 既有作用域。

| 命令 | Permission / scope | 审计 action |
| --- | --- | --- |
| 创建签发方（含公钥、算法与指纹） | `IntegrationIssuerManage` **∧** `IntegrationIssuerKeyManage`，`Scope.Organization` | `integration.issuer.create` |
| 更新签发方（名称、Webhook 地址） | `IntegrationIssuerManage`（`integration.issuer.manage`），`Scope.Organization` | `integration.issuer.update` |
| 替换 / 轮换公钥（同算法） | `IntegrationIssuerKeyManage`（`integration.issuer.key.manage`），`Scope.Organization` | `integration.issuer.key_rotate`（前后指纹） |
| 启用 / 禁用签发方 | `IntegrationIssuerManage` | `integration.issuer.enable` / `integration.issuer.disable`（禁用记录 `disabled_key_fingerprint`） |
| 生成 / 轮换 Pull API 密钥 | `IntegrationPullKeyManage`（`integration.pull_key.manage`），`Scope.Organization` | `integration.pull_key.rotate` |
| 授予 / 收回 JIT（签发方级 `allow_jit`） | `IntegrationJitGrantManage`（`integration.jit.manage`），`Scope.Organization` | `integration.issuer.update`（metadata 标明 JIT 变更前后值） |
| 创建 / 更新 / 撤销外部考试绑定 | `IntegrationExamBindingManage`（`integration.exam_binding.manage`），`Scope.Organization`，考试须经机构解析；命令先锁考试行（D5.2） | `integration.exam_binding.create` / `.update` / `.revoke` |
| 授予 / 收回 JIT（考试绑定级） | `IntegrationJitGrantManage` | `integration.exam_binding.update`（metadata 标明 JIT 变更前后值） |
| 供给无账号的联邦考生档案（E0 第一步） | `IntegrationFederatedCandidateProvision`（`integration.candidate.provision`），`Scope.Organization` | `integration.candidate.provision` |
| 外部身份绑定 / 解绑（目标为既有档案） | `IntegrationIdentityBindingBind` / `Unbind`（`integration.identity_binding.bind` / `.unbind`），`Scope.Candidate` | `integration.identity_binding.bind` / `.unbind` |
| 外部身份更正（两段） | 请求 `IntegrationIdentityBindingRebindRequest`（`integration.identity_binding.rebind.request`）、复核 `IntegrationIdentityBindingRebindApprove`（`…rebind.approve`），均 `Scope.Candidate`；两条命令另需在 `to` 候选上通过 `IntegrationIdentityBindingBind` 的资源检查（D5.1） | `.rebind.request` / `.rebind.cancel` / `.rebind.approve`；实际改写在复核事务内写 `.rebind` |
| 联邦会话离线恢复（两段，D7.1） | 提议 `POST /exams/:examId/admission-sessions/recovery-handoffs`：既有 `ExamAdmissionSessionReissue`；复核 `POST /exams/:examId/admission-sessions/recovery-requests/:requestId/confirm`：新增 `ExamAdmissionSessionReissueApprove`（`exam.admission.session.reissue.approve`），`Scope.Exam` | `admission.session.recover.propose` / `.approve` |
| 查看本场考务会话列表（含临时 / 联邦会话） | `ExamAdmissionSessionView`（`exam.admission.session.view`），`Scope.Exam` | 只读，无审计（D2.7） |
| 查看 / 重排结果投递 | `IntegrationResultDeliveryView` / `IntegrationResultDeliveryRequeue`（`integration.result_delivery.view` / `.requeue`），`Scope.Organization` | 查看无声；重排写 `integration.result_delivery.requeue` |
| 查看部署集成信息（federation audience、结果签名公钥 / 算法 / `kid`） | `IntegrationIssuerManage`，`Scope.Organization` | 只读，无审计 |

- JIT 的两重授予、密钥材料、Pull 密钥、联邦档案供给各自使用**独立权限**：可以
  让人维护集成，而不授予其替换信任根、取得 Pull 结果或向外部系统委托"建立报考
  关系"的权力。
- **复核者由服务器解析。** 两段式命令的复核端点不接受 `approvedBy` / `reviewerId`
  之类的字段：复核者是请求上下文的 `actorId`，必须不同于请求行记录的操作者，
  且必须持有复核权限；同一账号复核自己的请求一律 403 `PERMISSION_DENIED`。
- 表中的 scope 都是 ADR-010 既有作用域且都可执行：`Scope.Candidate` 的解析器已
  在解析器注册表登记（`apps/api/src/plugins/authz.ts:85-89`），`Scope.Organization`
  不需要资源解析器（`docs/adr/ADR-010-scoped-rbac-architecture.md:505-517`）。
- **首轮 Admin-only 必须落到预设。** 所有新权限必须同时加入 Admin 角色预设
  （`packages/authz/src/presets.ts:52` 起的显式权限清单与
  `packages/authz/src/presets.ts:302` 的 `ROLE_PRESETS`），并更新权限矩阵测试；
  只登记目录不加预设等于"Admin-only 但无人可用"。
- 所有命令逐条登记 route registry 与 auditPolicy；审计与命令同事务，失败即回滚。
- **ceiling**：创建、启用签发方与创建考试绑定是新增产品承诺，必须经
  `admission.federated` 的 guard；配置 Webhook 地址另需
  `integration.external_result` 的 guard。撤销、禁用、解绑、更正、重签与 Pull
  读取不是新承诺，不受 ceiling 限制（与 ADR-030 D7 的 R2 纪律一致）。
- **校验点**：`issuer_key` 非空且部署内唯一；`public_key` 必须能解析为与
  `algorithm` 匹配的公钥，`key_fingerprint` 必须与之一致；`webhook_endpoint_url`
  必须是绝对 http(s) URL，不含 userinfo 与 fragment；考试绑定指向的考试必须属于
  当前机构、状态为 `published` / `open` / `closed`，且未开启
  `requireRosterAdmission`（D5.2）。
- **失败行为**：跨机构或不存在的目标一律 404；唯一键冲突、re-Enable 时密钥未
  轮换或指纹不符、绑定目标状态不符一律 409；校验失败 400；ceiling 不允许时由
  ceiling guard 拒绝（与名册命令同一错误映射）。

#### D3.3 禁用签发方的事务语义

禁用是显式安全撤销，必须在**同一事务**内完成，并遵守 D7 的统一锁序（先签发方
行、再其会话行；本路径不涉考试行）：

1. 把签发方置为 `disabled`；
2. 吊销其全部未吊销会话（凡 `launch_grant_id` 指向该签发方的 LaunchGrant 的
   `admission_sessions` 行置 `revoked_at`）；
3. 写审计 `integration.issuer.disable`，metadata 含被吊销的会话数。

- 被吊销会话的下一个受保护请求得到 `401 ADMISSION_SESSION_ENDED`；attempt 保持
  `in_progress`、已确认答案与原截止不变（SI4）。
- 禁用后：该签发方的 LaunchGrant 一律拒绝；其结果投递行**不被领取**（保持原状态，
  不进入死信）；Pull API 对其返回 401。重新启用后投递在下一轮继续。
- 认证路径不逐请求读签发方状态：禁用的即时性由上述事务内批量吊销保证，不给
  candidate-runtime 增加任何查询。已批准但未领取的联邦恢复请求不会因此复活：
  领取事务重查签发方 `enabled`（D7.1 第 4 步），签发方被禁用时同形 409。
- 禁用不删除任何绑定、LaunchGrant 记录或审计行。

#### D3.4 密钥轮换与上游撤回

- **替换公钥是显式、权限分离的命令**（`integration.issuer.key_rotate`，
  `IntegrationIssuerKeyManage`）：写入新公钥与新 `key_fingerprint`；**默认立即
  切换**，旧钥在同一事务提交后不再可信。**算法是签发方的稳定属性，轮换只换
  同算法公钥**；需要换算法时，先清空 `previous_public_key` 终止重叠窗口，再用
  密钥命令写新算法的公钥。密钥命令在 `previous_public_key` 非空时拒绝改变
  `algorithm`（409），因此 D4.2 第 4 步按当前 `algorithm` 比较时永远不会遇到
  旧算法令牌。
- **重叠窗口必须显式且有上界。** 需要平滑轮换时，操作员必须显式给出
  `overlapSeconds`（≤ 24 小时）；旧钥进入 `previous_public_key` 并在
  `previous_key_expires_at` 失效，窗口长度与前后指纹入审计。提前终止 = 清空
  `previous_public_key`（同一条命令），立即生效。同一时刻至多一把旧钥。
- **验证顺序**：先用当前公钥；失败且存在未过期的 `previous_public_key` 时重试
  一次；窗口之外旧钥一律无效（D4.2 第 5 步）。
- **重新启用必须使用新密钥。** 禁用时记录 `disabled_key_fingerprint`。启用被禁用
  的签发方（`integration.issuer.enable`）要求当前 `key_fingerprint` 与
  `disabled_key_fingerprint` **不同**（即禁用之后已执行过 `key_rotate`），并在
  请求中携带 `expectedKeyFingerprint` 供操作员二次核对；任一不满足即 409，
  提示先轮换。禁用即撤销信任：被禁用过的同一把密钥不得因重新启用而复活。
- **出站签名密钥**（部署级，D3.1）以 `kid` 标识并写入 JWS 头；轮换是部署配置
  变更（重启生效）。上游必须按 `kid` 在可信公钥集合里选择，并在轮换期同时信任
  新旧公钥；Exam 不保存上游的信任配置，也不提供在线查询。
- **Exam 不调用上游**。LAN / 本地部署必须离线可用：LaunchGrant 的验证只用本地
  白名单里的公钥，禁止 introspection、userinfo、discovery 之类的在线调用。
- **"上游撤回"没有入站通道。** Exam 不提供任何由上游调用的撤回接口；上游停止
  签发即自然阻断新的入场。能够撤回已入场授权的只有本 ADR 与 ADR-030 定义的工作人员
  命令：禁用签发方（D3.3）、撤销考试绑定或解绑身份（D5）、撤销会话与租约
  （ADR-030 D3/D8）、强制交卷。它们都是显式、可审计的命令。

### D4 — LaunchGrant 合约与验证

#### D4.1 线格式

LaunchGrant 是 JWS 紧凑序列化（JWT）。#645 没有冻结线格式，本 ADR 冻结如下；
Schema 与类型来自 `@exam/contracts`，签名机制由 `@exam/auth` 以显式密钥参数提供。

| 位置 | 声明 | 必填 | 规则 |
| --- | --- | --- | --- |
| header | `alg` | 是 | 必须等于签发方行的 `algorithm`；`none` 与任何未配置算法一律拒绝 |
| header | `typ` | 是 | 必须为 `exam-launch+jwt` |
| claim | `iss` | 是 | 必须精确等于一个已启用签发方的 `issuer_key` |
| claim | `sub` | 是 | 外部人员标识，1–255 字符；大小写敏感、精确匹配，不做任何规范化 |
| claim | `aud` | 是 | 必须等于部署的 federation audience |
| claim | `iat` | 是 | 不得晚于服务器时间加 60 秒 |
| claim | `exp` | 是 | 必须晚于服务器时间；`exp − iat ≤ 300` 秒且 `exp ≤ now + 300` 秒 |
| claim | `jti` | 是 | 16–128 字符；每个签发方内唯一；单次消费 |
| claim | `exam_key` | 是 | 1–200 字符；映射到外部考试绑定 |
| claim | `name`、`seat`、`room` | 否 | 只用于入场后页面的即时展示；**禁止落库**、禁止进入审计与日志 |

- **不设任何授权类声明。** `role`、`eligibility`、`enroll`、`admission` 之类的声明
  即使出现也必须被忽略，永不作为权威：报考资格只来自服务器侧的绑定与授权（D6），
  LaunchGrant 不能在入场后覆盖任何已冻结的 Exam / Attempt 事实。
- **跨协议令牌互投一律拒绝。** 账号令牌的验证固定 HS256 并要求 `authEpoch`
  （`packages/auth/src/session.ts:61-69`）；LaunchGrant 的验证要求非对称算法与
  `typ = exam-launch+jwt`（D4.2）；Webhook JWS 由部署私钥签发、`aud` 是签发方
  （D8.5）。任何一类令牌冒充另一类都必须失败；禁止为任何验证路径增加"兼容多种
  `typ`"或"兼容多种算法"的回退。
- 请求体中 LaunchGrant 的长度上限 8192 字符，以界定签名验证的输入规模。

#### D4.2 验证顺序与失败行为

验证由 `federated-admission` 模块内的单一函数完成（D11.2 的签名验证漏斗），
顺序不可重排，任何一步失败即停止：

1. 结构解析：三段式紧凑序列化，header 为合法 JSON；
2. `typ` 等于固定值；
3. 由 `iss` 精确查找签发方：必须存在且 `status = 'enabled'`；机构锚点取自该行；
4. `alg` 等于该签发方的 `algorithm`（先定签发方，再比算法；绝不以令牌自述的
   算法挑选密钥）；
5. 用该签发方的公钥与固定算法验证签名（重叠窗口内可回退旧钥一次）；
6. `aud` 精确相等；
7. 时间：`exp` 必须晚于服务器 `now`（无宽限），`iat` 不得晚于 `now + 60s`，
   `exp` 不得晚于 `now + 300s`；时间只取服务器时钟；
8. 必填声明的形状；
9. 由 `(签发方, exam_key)` 查找**有效**的外部考试绑定，解析出考试；考试状态必须
   为 `published` 或 `open`，且**未开启 `requireRosterAdmission`**（D2.3、D5.2；
   事务内同样复核）；
10. 部署 ceiling 允许 `admission.federated`；
11. 进入 D7 的兑换事务（身份绑定解析、E0 / E1 判定、重放仲裁与会话处理都在该
    事务内）。

- **同形失败。** 第 1–10 步的任何失败，以及兑换事务内的任何拒绝——重放、E0 / E1
  判定不通过、并发重复提交的败者——一律返回同一个 `401 LAUNCH_GRANT_INVALID`。
  不得区分未知签发方、算法不符、签名错误、受众不符、过期、重放、绑定缺失——
  任何区分都是 oracle。前端只呈现"启动链接无效或已过期，请回到发起系统重新
  进入"。
- **可判别的冲突**只有 D7 的两种 Cookie 冲突（409 `ACCOUNT_SESSION_ACTIVE` /
  `ADMISSION_SESSION_ACTIVE`），此时不消费 LaunchGrant。
- **日志**：每次失败写一条结构化 warn，含粗粒度原因类别、（解析得出的）
  `issuerKey` 与 requestId；**不得含令牌、令牌片段或其摘要**。响应里不出现原因。
- **限流**：端点单独设每路由限流（默认每客户端 IP 每分钟 30 次，写法同
  `apps/api/src/routes/admissionRecovery.ts:54-56`；路由自带的限流配置取代该路由的
  全局预算），以界定被滥用时的签名验证 CPU。
- **重放语义**：`jti` 的一次性由数据库唯一约束保证（D7），不依赖缓存或进程内
  状态。

### D5 — ExternalIdentityBinding 与 ExternalExamBinding

外部标识永远不成为 Exam 的内部主键；映射方向固定为"外部命名空间 → 内部档案 /
考试"，反向不承诺。`externalSubject` 与 `externalExamKey` 都是 selector：只有在
LaunchGrant 通过签名验证之后，它们才被当作**该签发方**的断言使用；绑定查找永远
带 `issuer_id`，签发方 A 的 subject 不会命中签发方 B 的绑定。

#### D5.1 ExternalIdentityBinding（`issuer + externalSubject → candidate`）

```text
external_identity_bindings
  id, organization_id
  issuer_id             机构复合外键 → external_issuers
  external_subject      1–255 字符，精确匹配
  candidate_profile_id  机构复合外键 → candidate_profiles
  status                'active' | 'revoked'；revoked_at / revoked_by
  origin                'staff' | 'jit'
  created_by            staff 建立时必填
  UNIQUE (organization_id, issuer_id, external_subject) WHERE status = 'active'
  UNIQUE (organization_id, issuer_id, candidate_profile_id) WHERE status = 'active'
```

两个唯一约束表达两条规则：**一个外部身份至多映射一名考生**；**一名考生在每个
签发方至多持有一个外部身份**。同一考生可以在多个签发方各有一个身份（不同命名
空间），每一次都是独立的显式 bind 事件。JIT 的依据不落在绑定行上，而是同一事务
里的 `integration.jit.provision` 审计行（含 `launchGrantId` 与 `bindingId`）——
绑定表与 LaunchGrant 表不互为外键。

状态机与 ADR-030 D2 的账号绑定同构：

| 转换 | 命令 | 纪律 |
| --- | --- | --- |
| `ABSENT → BOUND` | `integration.identity_binding.bind`（工作人员核验后办理）或 E1 下的 JIT（D6） | 显式事件；同事务审计，记录执行者（JIT 时为签发方）、依据、来源 |
| `BOUND → UNBOUND` | `integration.identity_binding.unbind` | 特权命令；原外部身份不再能经启动进入该档案 |
| `BOUND(A) → BOUND(B)` | 两段式更正：`…rebind.request` → `…rebind.approve`（不同账号） | 复核者在复核事务内由服务器解析；旧绑定行置 `revoked` 并保留 |

- **E0 的档案供给。** 无账号联邦档案由独立命令
  `integration.candidate.provision`（`IntegrationFederatedCandidateProvision`，
  `Scope.Organization`）创建一行 `candidate_profiles`（`user_id = NULL`、
  `source = 'federated'`、`fields = {}`）并审计；**外部身份 bind 的目标永远是既有
  档案**（`Scope.Candidate`），不再隐式新建。as-built 的 `POST /candidates` 总是
  同时创建 `users` 行并要求口令（`apps/api/src/routes/candidate.ts:321-402`），
  不能用于无账号档案。E0 因此是"先 provision 再 bind"的两条命令；JIT 是同一写入
  路径在启动事务内的自动触发（D6）。**滥用边界。** provision 是经认证的工作人员
  命令（首轮 Admin-only，D3.2），不在公开面；每次调用写一条同事务审计
  （`integration.candidate.provision`，D12），逐条可计量、可追责。命令单独设每路由
  限流（写法同
  `apps/api/src/routes/admissionRecovery.ts:54-56`；路由自带的限流配置取代该路由的
  全局预算；默认值是设计值，取值须容纳
  考前为整场考生批量供给的正当用法），只用来界定失控脚本或被劫持会话的创建
  速率，不是授权机制。本 ADR **不设档案数量配额**——配额属于容量语义，需要时
  另行决策。
- **单条 bind / unbind 的锁序。** bind 一律按 签发方行 → 身份绑定 → 目标档案
  取锁（即使目标档案不需要修改也要锁，以与 launch / 改绑串行）；unbind 只取
  签发方行 → 身份绑定，不触碰档案。两条命令都不得先锁档案再回头锁签发方或
  绑定；它们不需要考试行与会话锁，因此与 D7 launch 的 E0 路径（考试行 → 签发方
  → 考试绑定 → 身份绑定 → 档案）共享同一前缀与同一顺序。
- **解绑与更正不追溯**：其间产生的 attempt 永久归属原 `candidateId`。
- **绑定的信任含义。** 签发方对它自己命名空间内的 `externalSubject` 是权威：
  把一个 subject 绑到某档案，等于把该档案的**入场**委托给"签发方对该 subject 的
  断言"，并**同时**授权该签发方读取该档案已可见结果的投影（D8.3 入队、D8.6
  Pull）。bind 命令的确认文案必须同时陈述这两项，审计 metadata 记录操作员声明
  已核对；bind 是核验后办理的特权命令，不是自助服务，也永不是登录或入场的
  副作用；目标为临时档案时，核验依据只能是持票（D2.6）。签发方被侵入时，它能
  启动与读取的范围恰是"其命名空间内已绑定的
  subject"所对应的档案，伤害面由绑定关系界定，并由禁用签发方立即切断（D3.3）。
- **两段式改绑的形状。** 请求 `external_identity_rebind_requests`：`id`、
  `organization_id`、`identity_binding_id`、`from_candidate_profile_id`、
  `to_candidate_profile_id`、`requested_by`、`requested_at`、`status`
  （`pending` / `approved` / `cancelled` / `expired`）、`approved_by` /
  `approved_at`、`expires_at`（默认 15 分钟）。三个引用列都走**机构复合外键**：
  `(organization_id, identity_binding_id) → external_identity_bindings(organization_id, id)`、
  `(organization_id, from_candidate_profile_id)` 与
  `(organization_id, to_candidate_profile_id) → candidate_profiles(organization_id, id)`；
  另加 CHECK `from_candidate_profile_id <> to_candidate_profile_id`。授权解析：
  请求端点挂在 from 候选上（`/candidates/:fromCandidateProfileId/...`），资源解析
  走既有 candidate resolver；复核端点以请求行为资源，服务器按行内
  `from_candidate_profile_id` 做机构与候选解析后校验复核权限。`to` 候选同样要
  过授权：**请求与复核两条命令都必须在 `to_candidate_profile_id` 上通过
  `IntegrationIdentityBindingBind` 的资源检查**，否则一个只有 from 侧权限的
  操作员可以把签发方结果读取授权扩到任意同机构档案（绕过 bind 能力）。请求创建
  时写
  `integration.identity_binding.rebind.request`；同一绑定至多一条 `pending`
  （部分唯一索引，D13）。复核事务按统一锁序取锁（签发方行 → 身份绑定 →
  目标 / 来源档案）：校验请求未过期、复核者 ≠ `requested_by`
  且持有复核权限，**锁下重读绑定行并要求 `status = 'active'` 且
  `candidate_profile_id` 仍等于 `from_candidate_profile_id`**——请求与复核之间
  发生解绑或另一次改绑时，本次复核以 409 结束、请求行置 `cancelled`，绝不把
  "当前的 C" 改成 "请求的 B"；通过后目标档案再满足 D2.6 的冲突规则
  （`EXTERNAL_IDENTITY_CONFLICT`），把旧绑定置 `revoked`、插入新绑定，写
  `integration.identity_binding.rebind` 与 `.rebind.approve`。
  `to_candidate_profile_id` 为临时档案时，复核命令还必须按 D2.6 核验持票证明：
  复核请求体携带该档案兑出的已消费票据明文，核验不符即同形 409、不写绑定、
  请求行保持不变；`.rebind` 与 `.rebind.approve` 的审计 metadata 记录
  `credentialId`。**禁止**经改绑把一个外部 subject 指到没有持票证明的临时档案
  上。
  请求人可以取消自己的请求（写 `.rebind.cancel`）；过期未复核由复核命令的 CAS
  拒绝，不需要后台循环。
- 禁止把复核者写成请求字段：复核端点只接受 `requestId`，复核者取自已认证的
  请求上下文（D3.2）。
- **禁止删除绑定行**：`revoked` 是终态，历史以行与审计双重保留。
- **临时档案绑外部身份**即 D2.6 的一条普通 bind，目标为该临时档案，并须满足
  D2.6 的持票核验（票据不是该档案兑出的即拒绝）。
- 绑定指向的档案可以已绑定账号；这不改变联邦会话的性质（它始终是考试范围的
  准入会话）。

#### D5.2 ExternalExamBinding（`issuer + externalExamKey → exam`）

```text
external_exam_bindings
  id, organization_id
  issuer_id, external_exam_key (1–200 字符)
  exam_id                机构复合外键 → exams
  allow_jit_enrollment   E1 的第二重授权（考试绑定级），默认 false
  status                 'active' | 'revoked'；created_by / revoked_at / revoked_by
  UNIQUE (organization_id, issuer_id, external_exam_key) WHERE status = 'active'
  UNIQUE (organization_id, issuer_id, exam_id) WHERE status = 'active'
```

- **绑定只选择考试。** 它不重定义该考试的生命周期、策略、题目快照、计时、评分或
  结果权威；禁止经任何联邦命令写 `exams` 行。
- **考试绑定命令先锁考试行。** 创建 / 更新 / 撤销都必须在事务内先
  `findByIdForUpdate` 锁考试行（与清场、启动、兑换、恢复串行），再取签发方行；
  更新与撤销再取要改写的绑定行（创建只插入新行、不请求既有绑定行）；禁止"只读
  考试状态后插入"。这条锁序与 D2.5 的清场共同保证：开启名册
  准入之后不可能再插入 `active` 的联邦考试绑定，清场之后并发创建的绑定也会在
  锁释放后看到 `requireRosterAdmission` 为真而 409。
- 一场考试可以有来自多个签发方的绑定；同一签发方对同一场考试至多一个 `active`
  绑定（第二个唯一约束）。因此同一 attempt 对同一签发方至多产出一行投递
  （D8.3 的六元组去重键）。一个 `(签发方, exam_key)` 改指另一场考试只能
  "撤销 + 新建"，两步都留审计。
- 绑定是准入集成事实，不是考试的冻结策略：允许对 `published` / `open` / `closed`
  考试创建；不得对 `draft` 创建，也不得对开启了 `requireRosterAdmission` 的
  考试创建（该考试的准入机制是名册，D2.3、D3.2）。
- **撤销绑定**阻止后续启动，不追溯：已入场的会话、attempt、阅卷与**对考生 /
  机构的**成绩交付义务照常（ADR-022 D5）。对**该签发方**的集成投递在撤销后
  停止：已入队未投递的行在领取与发送前复核绑定与身份绑定（D8.4），撤销后进入
  `cancelled` 不再投递——这不是撤销考试义务，而是撤销对该签发方的结果读取
  授权。
- **草案删除保护。** 只要考试仍被本表、`launch_grants` 或
  `external_result_outbox` 引用（例如发布后又撤回为 `draft`），草案删除必须失败
  （409；数据库外键错误的映射，按既有删除语义处理），只能归档——本 ADR 不给
  `exams` 增加级联删除。

### D6 — E0 预置与 E1 显式双授权 JIT

#645 要求在两种报考策略之间做明确选择。本 ADR **两种都提供**，并规定它们是同一
套绑定数据的两种配置结果，不是两条代码路径。

| 维度 | E0 预置 | E1 JIT |
| --- | --- | --- |
| 外部身份绑定 | 工作人员预先建立（先 `integration.candidate.provision` 建无账号档案，再 bind，D5.1） | 启动时建立，**当且仅当**双授权同时成立 |
| enrollment | 工作人员经既有报名管理预先建立 | 启动时经 `ensureAssigned` 建立，**当且仅当**双授权同时成立 |
| 签发方 `allow_jit` | `false` | 必须为 `true` |
| 考试绑定 `allow_jit_enrollment` | `false` | 必须为 `true` |

- **双授权 = `external_issuers.allow_jit ∧ external_exam_bindings.allow_jit_enrollment`。**
  两者都是服务器侧由工作人员以独立权限配置的事实。JIT 权限**禁止**来自令牌声明、
  签发方自述或任何默认值：一个仅通过签名验证的身份令牌，不因此获得建立报考关系
  的权力。签发方只能对**已映射且显式授权**的考试建立报考，永远不是"全部考试"。
- **JIT 建立的是持久的机构档案**，不是考试范围的临时参与者：新建
  `candidate_profiles`（`user_id = NULL`、`source = 'federated'`、`fields = {}`）。
  理由是 `(organizationId, candidateId)` 必须是稳定归属（EXSEM-015），而 ADR-030
  Q1 已否决"考试范围持久参与者 + candidateId 降为映射"。这类档案默认不出现在机构
  候选总表，展示占位为"外部考生"。它与 E0 的 `integration.candidate.provision`
  走**同一条仓储写入路径**；区别在触发者与授权：JIT 由 D6 的双授权在启动事务内
  触发，不经过 provision 命令的独立权限（D5.1）。

**冲突语义（启动时，身份已解析之后）：**

| 情形 | 行为 |
| --- | --- |
| 无绑定，JIT 未双授权 | 拒绝启动（身份 ≠ 资格） |
| 无绑定，JIT 双授权 | 创建档案 + 身份绑定（`origin = 'jit'`）+ enrollment；写 JIT 审计 |
| 有 active 绑定，无 enrollment，JIT 未双授权 | 拒绝启动（E0 要求预置报考） |
| 有 active 绑定，无 enrollment，JIT 双授权 | 只补建 enrollment（`ensureAssigned`）；不重绑身份 |
| 有 active 绑定，enrollment 已存在 | 原样使用；**JIT 永不改写已有 enrollment** |
| 仅有 revoked 绑定 | **一律拒绝**，即使 JIT 双授权：被撤销的身份不能经 JIT 复活，必须由工作人员显式重新绑定 |
| enrollment 处于 `blocked` / `completed` / `started` 等状态 | JIT 不触碰；能否开考由 candidate-runtime 既有规则判定 |

**重考语义。** 启动只负责入场，**永不创建 attempt**。完成后的再次启动进入正常的
考生流程：是否允许新 attempt 由考试的冻结重考策略决定，完成的结果能否看到由
结果可见性权威决定。不存在联邦专用的重考规则；LaunchGrant 不能豁免
`maxAttempts` 或 `pass_then_stop`。

**撤回语义。**

- 收回 JIT 授权（关掉任一 `allow_jit`）只影响此后的启动；已经 JIT 建立的档案、
  绑定与 enrollment 是既成事实，不自动删除。工作人员可以显式撤销绑定或报名。
- 撤销考试绑定、解绑身份、禁用签发方各自的范围见 D3.3 与 D5.2：都是"阻止此后、
  不追溯已入场"，禁用签发方另加事务内批量吊销会话。

**JIT 审计。** 每次 JIT 建立必须在启动事务内写 `integration.jit.provision`，
actor 为 `issuer:<issuerId>`，target 为新建的档案，metadata 含 `issuerId`、
`launchGrantId`、`bindingId`、`examId`、建立了哪些对象（档案 / 身份绑定 /
enrollment）。审计失败则整个启动回滚。

**判定逻辑的落点。** E0 / E1 判定与冲突表是纯领域规则：必须以 `@exam/domain` 的
纯函数表达——输入是 active 身份绑定与 enrollment 的存在性及两重授权的取值，
输出是"拒绝 / 新建档案 + 绑定 + enrollment / 仅补 enrollment / 原样使用"四种
判定之一——不依赖 Fastify 或 Drizzle。API 层只负责在 D7 的事务内取数、执行与
审计。这与 `planCandidateBindingTransition` 把状态规则放在领域层、把单写者 CAS
放在仓储层是同一种分工（`packages/domain/src/admission.ts:99-158`）。

### D7 — Launch 兑换事务与会话连续性

端点 `POST /federation/launch`（公开；请求体 `{ grant }`；成功响应
`{ launched: true, examId }`，Schema 来自 `@exam/contracts`；幂等复用既有会话时
返回同一个 200 形状）。前端入口是公开路由 `/launch`：从 URL fragment `#grant=`
读取 LaunchGrant，读取后立即用 `history.replaceState` 抹除，再经同源 POST body
提交；成功后整页跳转到该考试的开始页（响应里的 `examId` 是唯一跳转依据）。
`/launch` 登记为匿名合法路径；会话面清单与两个封闭集合测试随之更新（D13）。

- **为什么是 fragment。** fragment 不随请求发往服务器，也不进入代理访问日志；而
  生产环境对非安全方法强制同源，跨站表单无法直接 POST 到 API（现状见
  `apps/api/src/plugins/security.ts:150-173`）。因此本 ADR **不采用**跨站
  `form_post`：为它开 CSRF 豁免等于给一个会签发会话的端点开会话替换缺口。
  **公开入口的 Login CSRF / 会话固定边界。** `/federation/launch` 与
  `/admission-sessions/redeem` 是本 ADR 仅有的两个**只凭一次性 bearer 凭据**就能
  签发会话的匿名端点；`/admission-sessions/recovery-claim` 同样匿名可达并签发
  会话，但另需已审批的请求行与 `recovery-device` Cookie
  （`apps/api/src/routes/admissionRecovery.ts:271-302`）。三者都**不得加入任何
  CSRF 豁免**：同源校验一律适用，且只接受 JSON 请求
  体（表单编码不被解析，`apps/api/src/plugins/security.ts:114-140`）。请求携带的
  既有会话只用于拒绝、绝不被静默替换——两道 Cookie 门见 SI5；会话令牌只由服务器
  生成、只经 `Set-Cookie` 交付，请求带来的任何会话标识都不被采纳为新会话，因此
  没有会话固定。凭据是一次性 bearer：攻击者至多把**自己的**票据或 LaunchGrant
  强加给一名尚无会话的受害者，每尝试一次烧掉一张，且得不到受害者的任何数据。
  **边界**：同源校验现状只在生产模式启用
  （`apps/api/src/plugins/security.ts:143`），非生产部署不受此控制。
- **禁止**把 LaunchGrant 放进查询串；禁止服务端重定向时把 LaunchGrant 拼进
  `Location`；禁止把 LaunchGrant 写入日志、审计或 `launch_grants` 以外的任何表
  （表中只存其 `jti` 与各标识，不存令牌本体）。

**获准后新增 `launch_grants`（重放控制的唯一权威）：**

```text
launch_grants
  id, organization_id, issuer_id, jti
  external_subject, external_exam_key
  exam_id
  candidate_profile_id   插入时为空，同一事务内写定（JIT 先建档案）
  iat, expires_at, consumed_at（= 服务器接收时刻）
  UNIQUE (issuer_id, jti)
  UNIQUE (organization_id, id)   机构复合外键靶
```

行在事务外永不更新、**永不删除**：它既是重放护栏，也是"谁在何时被授权进入这场
考试"的证据。**容量口径：**"永不删除"是重放控制与证据保留的语义要求，不是把
`launch_grants` 当作无限增长的在线热表的假设——每次成功启动写入一行，写入速率
以联邦入场的上界为界；长期按时间分区或归档的策略留待后续效能决策，本 ADR 不
冻结。表中**没有** `session_id`：交付对象由会话行反向指向（见下），避免
两张表互为外键；幂等复用一次既有会话的后续启动只以审计行记录交付对象。
`candidate_profile_id` 的"插入后在同一事务内写定"是唯一的例外，原因是 JIT 路径
必须先建档案才能写下归属。

**两道 Cookie 门的位置。** `auth-token` 门在 D4.2 之前：请求携带有效账号会话时
直接 409 `ACCOUNT_SESSION_ACTIVE`，不验证 LaunchGrant（与名册兑换同一顺序）。
`admission-session` 门必须知道"Cookie 里的会话是不是同一名考生"，所以只能位于
身份解析之后。**重放仲裁先于 `admission-session` 门**：`launch_grants` 的插入在
事务第 3 步，任何已消费的 `jti` 在 Cookie 门之前就以同形 401 结束——否则攻击者
用自己的有效会话重放一个已消费 grant 会得到 409，从而把"真实但已消费"与"无效"
区分开。无效或已结束的 Cookie 一律按缺失处理（SI5）。

**兑换事务。** D4.2 第 1–10 步通过后，在**一个事务**内按 D7 锁序表完成：

1. **锁下复核考试行**：D4.2 第 9 步已由 `exam_key` 解析出考试（只读预读）；事务内
   用 `findByIdForUpdate` 重读并确认仍为 `published` / `open`
   （`packages/db/src/repository/examRepo.ts:317`）——考试行是临时 / 联邦入场与恢复
   路径的串行化点，与 cancel、清场、其他兑换互斥。
2. **锁下复核签发方**：`SELECT … FOR UPDATE` 并确认仍为 `enabled`——与禁用命令
   串行化，禁用若先提交，本次启动不得签出会话。
3. **锁下复核考试绑定**仍为 `active`（并复核 `exam_key` 仍映射到第 1 步的考试）。
4. **插入 `launch_grants`**：`(issuer_id, jti)` 唯一冲突即重放，整事务回滚并返回
   同形 401。这是单次消费的唯一仲裁者，并发重复提交恰有一个胜者；这一步先于任何
   Cookie 判定与会话写入，重放不产生任何会话副作用，也不构成 Cookie 门 oracle。
5. **解析身份并执行 `admission-session` 门**（下表）：既有身份绑定在该步锁下
   复核；解析到已有档案时对该行 `SELECT … FOR UPDATE`——同一考生的并发启动
   （即使分别经不同签发方）因此串行化。
6. **JIT（如适用）**：按 D6 插入档案、身份绑定与 enrollment（新行不等待既有行）。
7. **写定 `launch_grants.candidate_profile_id`**（同一事务内的唯一一次更新）。
8. **处理 enrollment**（E0 要求已存在，否则拒绝；E1 见 D6）。
9. **处理会话**（下表）。
10. **审计**：`integration.launch.redeem`（actor `candidate:<candidateId>`，
    target 为 `launch_grants` 行，metadata 记交付的 `sessionId` 与是否取代了旧
    会话）；如有 JIT，另写 `integration.jit.provision`。

**跨路径锁序（规范性）。** 统一顺序是 **考试行 → 签发方行 → 考试绑定 →
身份绑定 → 考生档案 → 准入会话**：不触及的资源跳过，绝不逆序获取。**任何签出
或取代临时 / 联邦会话的路径，以及任何插入 `active` 联邦考试绑定的路径，都先锁
考试行**，因此考试行是这些路径的串行化点；D3.3 的批量吊销不经过入场入口，按
"签发方 → 其会话"执行，与这些路径在签发方/会话上的相遇顺序相同。名册路径不在
此列，也不需要在：名册兑换锁名册行而不锁考试行
（`apps/api/src/routes/admissionRedemption.ts:228`；考试只是普通读，
`apps/api/src/routes/admissionRedemption.ts:183`），名册会话的重签同理。
只读预读（由 `exam_key` 解析考试、
由会话行取得考生等）可以在进入序列前发生，但进入序列后必须在锁下重读并复核。凡在一次事务里触及多类资源的
路径都必须按表中顺序加锁：

| 路径 | 取锁顺序 |
| --- | --- |
| D7 launch（E0 既有绑定） | 考试行 → 签发方 → 考试绑定 → 身份绑定 → 档案 → 会话 |
| D7 launch（E1 JIT，新建绑定） | 考试行 → 签发方 → 考试绑定 → 插入档案 → 插入身份绑定 / enrollment → 会话（新行插入不等待既有行） |
| D7.1 复核（approval） | 考试行 → 签发方 → 考试绑定 → 身份绑定 → 档案 → 会话 |
| D7.1 领取（claim） | 同 approval |
| D2.7 复核（approval） | 考试行 → 档案 → 会话（不涉签发方 / 绑定） |
| D2.7 领取（claim） | 同 D2.7 approval |
| D3.3 禁用签发方 | 签发方 → 其会话（不涉考试行） |
| D5.1 bind | 签发方 → 身份绑定 → 目标档案（总是锁档案） |
| D5.1 unbind | 签发方 → 身份绑定（不触碰档案） |
| D5.2 考试绑定创建 / 更新 / 撤销 | 考试行 → 签发方 → 更新 / 撤销时绑定行（创建插入新行） |
| D5.1 两段式改绑的复核 | 签发方 → 身份绑定 → 目标 / 来源档案 |
| D2.4 兑换 | 凭据 CAS（不属于资源类）→ 考试行 → 插入新档案 → 会话 |
| D2.5 开启名册准入（清场） | 考试行（`findByIdForUpdate`，`apps/api/src/routes/admissionRoster.ts:888`）→ 只读检查绑定 / 会话 / 请求 / attempt；因为所有签出或取代临时/联邦会话的路径与插入 `active` 联邦考试绑定的路径都先锁考试行，清场与它们串行（名册会话不在清场检查范围内） |
| D8.4 结果投递 | 只锁 Outbox 行 |

请求行与凭据行的 CAS 行锁不属于上述资源类，可在进入相应序列前获取。统一锁序
是本表各路径之间**唯一**的死锁预防条款：并发 launch / 复核 / 领取 / 禁用 / 绑定 /
清场只会串行等待（`lock_timeout` 到达时按既有事务失败映射），不会互相持锁等待；
禁止在任一路径上"先锁会话或档案、再回头锁签发方或考试行"。兑换路径在持有
考试行锁时只插入新档案、不请求既有档案行锁，因此不进入该循环（名册兑换沿用其
对名册行的锁序，ADR-030 D3 不变）。

**锁序的两个边界（规范性）。** 上一段的保证只覆盖表中的路径，以下两条不在其内：

1. **与引擎路径之间的反向边——`40P01` 重试是预期处置。** 统一锁序不覆盖
   exam-engine。引擎在同一事务里先持有 attempt 行锁、再对考试行取锁的位置，
   as-built 有两类。取考试行 `FOR UPDATE` 的四条路径：截止扫描
   （`apps/api/src/plugins/deadlineScanner.ts:285-286`）、租约接管执行
   （`apps/api/src/orchestrators/leaseTakeoverExecution.ts:223-225`）、操作员授权
   （`packages/exam-engine/src/operatorGrant.ts:205-209`）与中断恢复
   （`packages/exam-engine/src/restoreInterruption.ts:295-301`）。取考试行
  `FOR SHARE` 的两处 seam：截止对账——考生保存 / 恢复与交卷评分都会经过，调用见
  `apps/api/src/routes/attempts.candidate.ts:1136`、
  `apps/api/src/routes/attempts.candidate.ts:1325`、
  `apps/api/src/orchestrators/submitAndGradeAttempt.ts:277`，取锁见
  `packages/exam-engine/src/deadlineReconciliation.ts:237-238` 与
  `packages/exam-engine/src/deadlineReconciliation.ts:405`——以及终态评分
   （`packages/exam-engine/src/grading.ts:273-277`）。`FOR SHARE` 与 `FOR UPDATE`
   都和领取持有的考试行 `FOR UPDATE` 冲突。新建 attempt 的开考路径先取考试行、
   之后才插入 attempt 行
   （`packages/exam-engine/src/attemptCommands.ts:385-399`），不持有既有 attempt
   行的锁，不构成反向边。临时 /
   联邦的恢复领取（D2.7 第 3 步、D7.1 第 4 步）则按本表**先锁考试行**，随后
   插入一行 `bound_attempt_id` 指向在考 attempt 的新会话；这次插入经外键
   `admission_sessions_org_attempt_fk`（`packages/db/src/schema/pg.ts:2913-2917`）
   对该 attempt 行取 `FOR KEY SHARE`。两侧并发时互为等待——领取持有考试行、
   等 attempt 行，引擎持有 attempt 行、等考试行——成环。凡持有考试行锁的事务
   插入 `bound_attempt_id` 非空的会话行，都有这条反向边。**本 ADR 不改动统一
   锁序，也不改动引擎顺序**：成环由 PostgreSQL 检测并中止其中一侧（SQLSTATE
   `40P01`）。被中止的若是领取事务，它整体回滚后由 `executeInTransaction` 的
   全局重试重跑（`40001` / `40P01` 至多重试 3 次，
   `packages/db/src/types.ts:100-106`）；被中止的若是引擎事务，其处置由引擎
   既有的事务封装决定，本 ADR 不改变它。因此**领取事务必须保持幂等可重试**：
   请求行的一次性消费、新会话插入与审计都在同一事务内，回滚即全部消失，重跑
   等价于首次执行。重试耗尽（连续多次成环）不在预期处置之内：`40P01` 不在
   既有的 409 映射里（`apps/api/src/plugins/errors.ts:57`），会以 500
   `INTERNAL_ERROR` 上抛（`apps/api/src/plugins/errors.ts:135-138`）。
2. **锁序没有静态守卫。** 统一锁序目前只靠评审与 D14 的锁序并发矩阵维持。
   `MODULE_BOUNDARY_RULES`（D11.3）检查的是依赖与写方法形状，不检查取锁顺序；
   引擎的结构测试只约束其 Enrollment → Attempt 协议
   （`apps/api/src/runtime/lock-order.structural.test.ts:9-15`），不覆盖本表。新增
   任何触及表中资源的路径时，必须在评审中对照本表，并在并发矩阵里补上相应的
   一对。

**`admission-session` 门与会话处理：**

| 兑换请求携带的有效 `admission-session` Cookie | 行为 |
| --- | --- |
| 无，且该考生该场考试没有处于 `in_progress` / `disrupted` 的 attempt | 吊销该考生该场考试的全部未吊销会话，签发新会话 |
| 无，且该考生该场考试存在处于 `in_progress` / `disrupted` 的 attempt（**无论是否还有活跃会话**，例如原会话被注销、撤销或自然过期） | **不静默取代**：同形 401，不消费 LaunchGrant、不签发会话；恢复走 D7.1（两段式、人工核验）或原设备继续 |
| 属于同 `(candidate, exam)` | **幂等**：消费 LaunchGrant，审计记该既有会话；不新签发、不新吊销 |
| 属于其他 `(candidate, exam)`，或本次启动将新建一名考生 | 409 `ADMISSION_SESSION_ACTIVE`，不消费 LaunchGrant |

新会话的构造：

- `launch_grant_id` 指向本次 LaunchGrant，其余两个来源列为空；
- `expiresAt = admissionSessionExpiry(exam, now)`——取自考试窗口，**与 LaunchGrant
  的 `exp` 无关**；
- `boundAttemptId`：与重签同一条规则——该考生该场考试存在处于 `in_progress` 或
  `disrupted` 的 attempt 时，新会话一出生就以它为 `boundAttemptId`，否则为空
  （现状重签行为见 `apps/api/src/routes/admissionRecovery.ts:320-343`）。这使新会话
  直接落在"在考连续性"窗口里（考试迟入窗口已过也能接续），且与 first-binding
  CAS 对同一 attempt 幂等（`packages/db/src/repository/admissionSessionRepo.ts:254-291`）。
- 每个考生每场考试至多一个未吊销的联邦会话：最新一次有效启动取代旧会话，旧端
  下一个受保护请求得到 `401 ADMISSION_SESSION_ENDED`。并发启动由档案行锁串行化；
  数据库再加一条部分唯一索引兜底
  （`(organization_id, exam_id, candidate_profile_id) WHERE launch_grant_id IS NOT NULL AND revoked_at IS NULL`，
  D13）。

**连续性保障（规范性）：** LaunchGrant 是一次性**入场**凭证。兑换之后它不再起
任何作用：其 `exp` 不约束会话，考生在整个等待与作答期间**不得被要求**重放启动
URL；重放同一个 LaunchGrant（即使仍在 TTL 内）一律返回同形 401。会话寿命只由
`ExamSessionPolicy` 决定（SI3），显式撤销立即生效（SI4、D3.3）。

**单端作答的考试**：重新启动只恢复会话，**不转移租约**。新会话不继承旧端的持有
证明；换机仍须按 ADR-030 D8 办理授权换机（新端 `takeover-request` → Admin 换机 →
`claim`）。本 ADR 不新增任何绕过授权换机的通道。

**窃取启动链接的风险（显式接受）。** LaunchGrant 是 bearer 断言：在 ≤300 秒的
有效窗口内被窃取，即可能被第三方兑换。控制是：一次性 `jti`、300 秒上界、只经
URL fragment 交付且读后抹除、失败同形、审计记录 IP / User-Agent（`ip_address`
与 `user_agent` 是列，`packages/db/src/schema/pg.ts:1119-1139`）、签发方与 `jti`
（入 metadata）；以及**在考 attempt 不会被静默接管**（上表第二行）。残余风险
是"考生尚无在考 attempt 时，攻击者在窗口内抢先入场"，本 ADR 接受它：Mode D 只在
https origin 的部署上启用（D3.1），集成方文档必须写明该链接等同一次性密码。
**禁止**把启动 URL 写进日志、聊天机器人存档或任何长期可检索的位置。

### D7.1 — 联邦会话的离线恢复（上游不可用时的人工通道）

联邦会话的正常恢复路径是"回到上游再次启动"（D7 与 D9）。但上游可能宕机或长时间
不可用，而在考 attempt 的考生可能丢失浏览器 Cookie。此时必须有一条人工通道，
且它不得退化为"单个操作员从列表里猜一个会话、自己批给自己"：会话由提议者选定，
但必须经 `handoffCode` 与考生新设备耦合，再由另一名账号复核。

1. **提议**（`ExamAdmissionSessionReissue`，`Scope.Exam`）：考务在控制台选定该
   考生的会话与 `candidate_profile_id`，服务器生成一次性 `handoffCode`
   （16 字符 Crockford base32，去除易混字符，约 80 bit 熵；只存摘要并加
   `UNIQUE`；默认 5 分钟有效），写一行 `admission_session_recovery_requests`
   （`roster_entry_id` 空、`candidate_profile_id` 与 `previous_session_id` 已
   就位、`requested_by` 记录提议者），把明文码只返回给该操作员一次并当面向
   考生转述；写 `admission.session.recover.propose`。
2. **发起**：考生新端调用 `recovery-request`（`handoffCode` 形态）：服务器校验
   码与一条未过期、未审批的请求行匹配，设置 `recovery-device` Cookie，把设备
   摘要写回该行；同形响应。`handoffCode` 是凭据：只存摘要、只经请求体提交，
   不得进入查询串或日志。
3. **复核**（`ExamAdmissionSessionReissueApprove`，`Scope.Exam`）：**另一名**
   工作人员确认该行；复核者由服务器从上下文解析，必须 ≠ `requested_by`。复核
   事务按 D7 的统一锁序取锁：先锁考试行，再锁签发方行、考试绑定与身份绑定，
   再锁档案、该会话与其余会话；要求会话来源是联邦（`launch_grant_id` 非空）、
   签发方 `enabled`、考试绑定与身份绑定均 `active`、考试状态不是 `canceled` /
   `archived`、且**考试未开启 `requireRosterAdmission`**；任一不满足即 409，不
   签发新会话——禁用签发方（D3.3）或撤销绑定
   之后的 kill switch 不因人工恢复而被绕过。通过后在同一事务内吊销该考生该场
   考试的全部未吊销会话，写 `approved_at` / `approved_by` 与
   `verificationBasis`，审计 `admission.session.recover.approve`。
4. **领取**：与 D2.7 第 3 步相同（`recovery-claim`，一次性、Cookie-only），
   并同样**重做审批时的判定**，且按 D7 的统一锁序加锁：考试行 → 签发方 →
   考试绑定 → 身份绑定 → 考生档案 → 会话，要求会话来源是联邦、签发方 `enabled`、
   两个绑定 `active`、考试状态不是 `canceled` / `archived`、且考试未开启
   `requireRosterAdmission`；任一不满足即同形
   409，不铸造新会话。新会话
   复制原会话的 `launch_grant_id`（D1 的联邦分支因此成立），`boundAttemptId` 取
   在考 attempt。这次插入同样落在 D7「锁序的两个边界」第 1 条的反向边上：
   领取事务必须幂等可重试，以 `40P01` 全局重试为预期处置。

- **禁止**把第 1、3 步合并成一个命令，也禁止同一账号完成两步；复核者绝不取自
  请求字段（D3.2）。
- 提议必须写明核验依据（考生当面、身份由上游记录核对等），入审计。
- 这条通道只在人工核验下使用；它不改变"正常恢复走上游重新启动"的默认路径，也
  不把会话令牌交给操作员——令牌仍只在新端领取时铸造。
- 上游恢复后，本条通道不产生额外状态残留：请求行一次性，未领取的请求过期即弃。
- **契约与 Schema 变化**：`recovery-request` 增加 `handoffCode` 形态；恢复请求行
  的 `deviceTokenDigest` 在提议时为空的写法，列在 D13。

### D8 — 外部结果集成

#### D8.1 权威划分

| Exam 独占（事实） | 上游系统独占（业务副作用） |
| --- | --- |
| attempt 已完成 | 授予实验室门禁 |
| 分数、通过与否 | 标记培训要求完成 |
| 结果就绪与发布 | 解锁 OA 流程 |
| 结果版本 | 签发证书 |

Exam 对外只陈述事实，且只在自己权威内陈述；上游自行决定如何处置。Exam 禁止
因为发出 `passed = true` 而直接操作实验室门禁、HR 权限、课程进度或任何其他外部
业务状态。

#### D8.2 规范结果投影

Webhook 与 Pull API **必须**输出同一个投影，由 `external-result` 模块内的单一
函数生成；Schema 定义在 `@exam/contracts`。

```text
ExternalResultProjection
  schemaVersion     1
  issuer            issuer_key
  externalSubject   上游人员标识
  externalExamKey   上游考试标识
  attemptNo         该考生在本考试的 attempt 序号
  totalScore        attempt 得分
  passed            Exam 的通过判定
  resultVersion     从 1 起
  completedAt       该 attempt 的 gradedAt（评分完成的服务器时间）
```

- **无内部 UUID。** 投影禁止包含 `examId`、`attemptId`、`candidateId`、`enrollmentId`
  或任何内部主键。外部关联键是 `(issuer, externalSubject, externalExamKey, attemptNo)`，
  加 `resultVersion` 唯一确定一次结果——这**只在单一绑定快照内**成立：绑定在
  入队后若被撤销重建或改绑，同一 attempt 可能以不同的 `externalExamKey` /
  `externalSubject`（不同 `jti`）再次出现，Webhook 的 `jti` 去重挡不住这种
  重复。集成方**必须**按 `(externalSubject, attemptNo, resultVersion)` 做幂等
  合并，并**按固定周期**调用 Pull 全量对账（不依赖是否收到绑定变更通知，D8.6）；只订阅 Webhook、
  从不调用 Pull 的集成方式不构成可靠同步。
- **PII 最小化。** 投影禁止包含姓名、任何 `candidate_profiles.fields`、座位、
  LaunchGrant 的展示声明、联系方式；`externalSubject` 是上游自己的标识，也是
  投影里唯一的人员引用。投影也不含题目级结果、评分细则或任何试卷内容：上游只需要
  终局事实，及格判定由 Exam 独占（I7）。
- **数据源是 attempt 行加两个绑定，命名沿用既有成绩契约。** `attemptNo`、得分、
  `passed` 与 `gradedAt` 取自 `exam_attempts` 的既有列
  （`packages/db/src/schema/pg.ts:609`、`packages/db/src/schema/pg.ts:620-621`、
  `packages/db/src/schema/pg.ts:628`）；`issuer` / `externalSubject` /
  `externalExamKey` 取自入队时命中的外部身份绑定与考试绑定（D5.1、D5.2），并在
  载荷快照里冻结。字段名取 `ScoreResultSchema` 的 `totalScore` / `passed` /
  `gradedAt`（`packages/contracts/src/score.ts:207-213`），不另造同义字段；
  投影由 `external-result` 的单一函数组装，不得在路由或循环里各自拼装。
- **不含"对考生可见的时刻"。** 发布时刻是考试级事实而非每结果事实
  （`resultsPublishedAt` 在 `exams` 上，`packages/db/src/schema/pg.ts:383-386`），
  `immediate` / `after_grading` 模式下更没有这样的时刻。可见性只是入队与读取的
  门（D8.3），不是投影的字段。
- **版本与更正。** 当前没有终态重评能力（EXSEM-009），所以每个 attempt 只有
  `resultVersion = 1`。未来若引入结果更正，必须递增版本并以新行投递，禁止改写已
  投递的载荷。
- **载荷不可变。** 入队时生成的载荷快照永不改写；重试与重排发送同一载荷、同一
  投递标识。

#### D8.3 入队权威：只投递"对该考生可见"的结果

**入队条件是一个纯函数**（下称 `due`）：一个 `(attempt, 签发方)` 对 `due` 为真，当且
仅当以下四项在判定时刻同时成立。

1. `resolveCandidateResultVisibility(exam, attempt, "own").visible === true`——与
   考生自己能否看到结果同一个权威（现状见
   `packages/exam-engine/src/candidateResultVisibility.ts:53-101`）；
2. 该签发方有一个 `active` 的外部考试绑定，把某个 `externalExamKey` 映射到这场
   考试；
3. attempt 的考生持有该签发方的 `active` 外部身份绑定；
4. 该签发方 `enabled`，配置了 `webhook_endpoint_url`，且部署 ceiling 允许
   `integration.external_result`。

外部结果通道因此**服从考试的发布门**（Q3）。**禁止**用 `all` 视图、或直接读
`exam_attempts` 的得分列来决定是否投递：`manual` 模式下未发布的结果不得流出，
`after_grading` 模式下人工阅卷未完成的结果不得流出。

- **入队由收敛扫描完成，不写进评分或发布事务。** `due` 是已持久事实的确定性
  函数，没有任何"只在某一瞬间可得"的输入，所以投递意图不需要与业务写入原子
  建立：后台循环周期性地找出 `due` 为真而尚无有效投递行的 `(attempt, 签发方)`，
  以 `ON CONFLICT DO NOTHING` 入队；唯一键上已存在且为 `cancelled` 的行在
  `due` 重新为真时被重新武装为 `pending`（D8.4）。漏掉的行在下一轮收敛。这让
  三种发布模式、人工阅卷完成与事后才建立的绑定共用**同一条入队定义**，并且不把
  集成写操作带进交卷与评分的考试关键路径（ADR-003 对 A 类队列的定位）。
- **禁止**在交卷、评分、发布、绑定或签发方配置命令的事务内写
  `external_result_outbox`。可见到入队的延迟以扫描间隔为上界；间隔是配置值，
  外部结果的时效不是本 ADR 承诺的契约。
- **扫描从绑定出发。** 候选集是 `active` 身份绑定与同签发方 `active` 考试绑定
  相交所得的 `(candidate, exam)` 对上的已评分 attempt。扫描成本因此与集成规模
  成正比，与机构的 attempt 总量无关；禁止每轮全表扫描 `exam_attempts`。
- **每行只对应一个签发方。** 同一结果可因多个签发方的绑定产生多行，每行只投给
  对应的签发方及其 `externalExamKey`；由于同一签发方对同一考试至多一个 `active`
  绑定（D5.2），同一 attempt 对同一签发方至多一行。
- **迟到的绑定。** 结果已可见之后才建立的绑定、才配置的 Webhook 地址同样入队，
  与 Pull API 的口径一致——上游对它自己的考生总能取到已可见的结果。
- **去重键就是六个归属列**：`UNIQUE (organization_id, issuer_id, external_exam_key, external_subject, attempt_no, result_version)`。不另设哈希键：六列本身已经是这条逻辑结果的完整身份，哈希只会多一层无法核对的编码。
- **入队前的条件与领取时的复核是同一组条件。** 绑定被撤销、身份被解绑、签发方被
  禁用之后，已入队的行不得继续投递：领取语句重查 `due` 的第 2–4 项（D8.4）。

#### D8.4 PostgreSQL Outbox 与投递循环

获准后新增 `external_result_outbox`，状态机与约束同构于邮件 Outbox：

```text
external_result_outbox
  id                uuid；即投递标识 deliveryId（= Webhook JWS 的 jti）
  organization_id, issuer_id
  payload           jsonb NOT NULL；规范结果投影的不可变快照
  external_subject, external_exam_key, attempt_no, result_version
  UNIQUE (organization_id, issuer_id, external_exam_key,
          external_subject, attempt_no, result_version)
  status            'pending' | 'processing' | 'retry_wait' | 'sent' | 'dead' | 'cancelled'
  attempt_count, max_attempts, locked_at, locked_by
  next_attempt_at, sent_at, last_status_code, last_error
  cancel_reason     可空；cancelled 时必填（'exam_binding_revoked' / 'identity_binding_unbound'）
  created_at, updated_at
  CHECK：processing 须有锁；retry_wait 须有 next_attempt_at；sent 须有 sent_at；
        dead 须有 last_error；cancelled 须有 cancel_reason 且无锁
```

- **权威是 PostgreSQL。** 投递意图与投递状态只存在于这张表；Redis / MQ 不得缓存、
  中转或决定任何投递事实。
- **领取**是一条 `FOR UPDATE SKIP LOCKED` 语句，`attempt_count` 在领取时递增；
  并发 worker 对同一行恰有一个持有者。领取查询**同时重查**：签发方 `enabled`、
  考试绑定 `active`、身份绑定 `active`、`webhook_endpoint_url` 非空、部署仍允许
  `integration.external_result`。任一条件不满足的行不被领取。
- **失效处置。** 领取条件不满足时按原因分流：签发方被禁用、Webhook 地址被清空、
  能力被撤回 → 行保持原状态（暂停，条件恢复后继续）；**考试绑定**被撤销 →
  `cancel_reason = 'exam_binding_revoked'`，**身份绑定**被解绑 →
  `cancel_reason = 'identity_binding_unbound'`，两种情形都进入 `cancelled`，审计
  `integration.result_delivery.cancel`（同一轮循环内批量完成）。`due` 重新为真
  （绑定重建）时，收敛扫描把 `cancelled` 行重新武装为 `pending`（同一唯一键上的
  upsert，载荷与 `deliveryId` 不变）。**禁止**在授权依据消失后仍投递。
- **发送前复核（围栏内）。** worker 在真正投递前重读本行，并在同一围栏内再查
  一次授权依据（签发方 `enabled`、考试绑定与身份绑定 `active`、
  `webhook_endpoint_url` 非空、部署仍允许 `integration.external_result`）；
  依据已消失则按"失效处置"处理、不发送。结果可见性一旦为真不会回退（发布
  不可逆、评分完成不可逆，EXSEM-018），因此不复查；其余可撤回条件全部复检。
  领取与发送之间的撤销窗口因此被压到一次读内。
- **回收**：被遗弃的 `processing` 行（锁超时）回到 `pending`。
- **围栏**：`sent` / `retry_wait` / `dead` 的转移都以 `status = 'processing' ∧ locked_by = 本 worker` 为条件；围栏失败（所有权已丢）不得产生任何副作用。
- **重试**：有界指数退避（默认基数 30 秒、倍率 2、上限 1 小时、至多 24 次），
  默认值是设计值，实现可配置。
- **死信**：达到上限进入 `dead` 并记录 `last_error`，写审计
  `integration.result_delivery.dead`。死信在集成控制台与诊断计数中可见；持有
  `IntegrationResultDeliveryRequeue` 的人员可显式重排（重置为 `pending`，审计
  `integration.result_delivery.requeue`）。**Pull API 是权威补拉通道**：即使
  Webhook 死信，上游仍能主动拉到同一投影。
- **响应处理**：2xx → `sent`；408 / 429 / 5xx、网络错误、超时 → `retry_wait`；
  其余 4xx 与一切 3xx（重定向、端点不存在、验签被拒等重试无益的永久拒绝）→
  直接 `dead`。
- **出站请求**：目标只取自签发方行的 `webhook_endpoint_url`（工作人员配置并
  审计），禁止从任何请求参数、令牌声明或上游响应中读取地址；**每次投送都重新
  解析目标并固定到本次连接**（防 DNS 重绑定）；loopback、链路本地与云元数据网段
  一律拒绝，私网目标必须落入部署配置的允许网段（D3.1）才允许；不跟随重定向；
  https 目标必须校验证书，不提供关闭校验的配置；不解析上游响应体，也不把它写入
  日志或 `last_error`。单次超时默认 10 秒，禁止无界重试，禁止在请求处理路径内
  同步调用上游。出站客户端使用运行时内置能力，不新增依赖。
- **按签发方的并发上限。** 投递循环对同一签发方的在途投递数设上限（默认值是
  设计值，实现可配置）：领取查询按快照里该签发方的 `processing` 行数过滤候选，
  达到上限的签发方的行本轮不被领取——留在 `pending`，不递增 `attempt_count`，
  也不进入退避。这是领取侧的过滤语义，不是跨事务的硬性不变量：并发领取的窗口
  内同一签发方的在途数可能瞬时超过上限，超出部分随后续各轮领取自然收敛，实现
  不得为此在 Outbox 行以外新增按签发方的锁。因此单个慢或故障的上游挂住的只是
  它自己的名额，其余签发方的投递照常推进，不会占满循环的并发额度、拖住共享的
  事件循环与连接资源（「独立安全威胁分析矩阵」第 25 行）。上限不是 circuit
  breaker：上游持续故障时，该签发方的行仍各自走完有界重试并进入死信。
- **失败隔离**：投递循环是受监管的进程内循环（范式同
  `apps/api/src/plugins/emailOutboxLoop.ts:24-39`）。循环内任何失败只降级结果
  投递：记一条结构化日志与 worker 心跳，不得使 API 进程退出，不得阻塞考生的任何
  请求。**上游宕机不影响已经入场的考试**：已持 Cookie 的会话照常作答、恢复、
  交卷、评分、发布与导出。受影响的只有结果投递、以及 Mode D 的**新入场**与
  **丢 Cookie 后的正常恢复**（正常恢复走上游重新启动；上游长期不可用时用 D7.1
  的人工通道）。

#### D8.5 签名 Webhook

- **载体是 JWS**，由 Exam 用部署的外部结果签名私钥签发，上游用 Exam 的公钥验证。
  采用 JWS 而不是共享密钥 HMAC：Exam 一侧不需要保存任何与上游共享的对称密钥，
  与入向 LaunchGrant 使用同一套机制与同一个库。
- 载荷声明：`typ = exam-result+jwt`；`kid` = 部署结果签名密钥的标识（D3.1，上游
  按它在可信公钥集合里选择）；`iss` = 部署 federation audience；`aud` = 目标
  签发方的 `issuer_key`（恰好一个，防止签发方 A 把 Exam 的投递转给 B）；`jti` =
  投递标识；`iat` = 投递行的 `created_at`（入队时刻），不取投送时刻——因此重试与
  重排签出的 JWS **声明**完全相同（**字节不保证相同**：`ES256` 签名随机化，接收方
  不得比较字节），接收方不得以 `iat` 判断新鲜度或据此拒绝；其余即规范结果投影。
  不设 `exp`（它是事件，不是凭据）。
- **签名不提供机密性。** JWS 只保证真实性与完整性；投递内容（含
  `externalSubject` 与成绩）在传输中的机密性由部署的传输安全负责。目标为
  `http://` 时内容在网络上可被窃听，这是部署者的显式选择，签发方配置界面与
  集成方文档必须写明。PII 最小化（D8.2）正是为了把这一暴露面压到最小。
- 请求：`POST` 到签发方的 `webhook_endpoint_url`，`Content-Type: application/jwt`，
  body 为 JWS 紧凑序列化；另带 `X-Exam-Delivery-Id` 头（值等于 `jti`，仅作路由
  提示，非权威）。
- **密钥轮换。** 结果签名密钥是部署级配置（D3.1、D3.4）：轮换后新 JWS 带新
  `kid`；上游必须同时信任新旧公钥，直至旧密钥停止使用。私钥不得进入版本控制，
  只能经环境变量或密钥管理注入；本 ADR 不引入 HSM，也不在线分发密钥。
- **至少一次。** 崩溃窗口内可能重复投递；上游**必须**以 `jti` 去重。本 ADR 不
  承诺恰好一次。
- **Exam 没有入站结果接口。** 不存在任何由外部系统向 Exam 推送成绩或"结果回执"
  并被当作权威的端点；成绩事实只能来自评分工作集（EXSEM-010）。
- 集成方文档必须写明：固定 `alg` 与 `aud`、按 `kid` 选择可信公钥、按 `jti` 去重、
  按 `(externalSubject, attemptNo, resultVersion)` 幂等合并，以及"按固定周期调用
  Pull 全量对账（不依赖是否收到绑定变更通知）"（D8.2、D8.6）。

#### D8.6 Authenticated Pull API

- **主体。** 调用方以 `Authorization: Bearer <api key>` 认证：每签发方一把
  256-bit 高熵密钥，表里只存 SHA-256 摘要，生成或轮换时明文只返回一次（范式同
  票据）。同一时刻每签发方至多一把有效密钥：轮换即替换摘要，旧密钥立即失效；
  摘要为空的签发方通不过认证。摘要列有 UNIQUE 约束（D3.1）；认证按摘要解析，
  **命中零行或多行一律同形 401**，不得任选一行。认证边界是新增的
  `authenticateIntegrationIssuer`（amends ADR-030 D9.3）：解析出
  `{ organizationId, issuerId, issuerKey }`，不产出 `CandidateActor`，不读取任何
  Cookie；`routeRegistry` 的 `PrincipalScope` 增加一个 `integration` 取值。
- **仓储上下文。** 认证边界同时把主体投影为仓储所需的 `TenantContext`：
  `{ organizationId, auditActorId: "issuer:<issuerId>" }`。`issuer:` 命名空间因此
  不只用于 JIT 审计，也用于 Pull 读取的审计与任何按机构写审计的读路径（D12）；
  没有这个投影，Pull 的仓储调用就没有合规的 `auditActorId`
  （`apps/api/src/audit/auditWriter.ts:88-98`）。
- **端点。** `GET /integration/results`，查询参数 `externalExamKey`（必填）、
  `externalSubject`（可选）、`completedSince`（可选，按 `completedAt` 过滤）、
  `limit`（默认 100、**硬上限 500**；超过 500 返回 400 `VALIDATION_ERROR`，不
  静默截断）与 `cursor`（按 `completedAt`、
  `externalSubject`、`attemptNo` 排序的键集分页）。响应是同一规范结果投影的
  数组；`Cache-Control: no-store`。
- **范围（服务器解析，不取自请求）。** 读取条件是 `due` 的前三项（D8.3）：考试经
  **本签发方**的有效考试绑定映射；考生持有**本签发方**的 active 身份绑定；此刻
  对该考生可见。它不要求配置 Webhook 地址，也不依赖投递行——只用 Pull 的签发方
  同样取得到全部已可见的结果。跨签发方、跨机构的结果一律不可达（空结果，不
  泄露存在性）。
- **`completedSince` 只是过滤器，不是增量游标。** `manual` 模式下结果在发布时
  才变得可见，其 `completedAt` 早于可见时刻；迟到的绑定同理。按 `completedSince`
  做增量拉取会漏掉这类结果，分页期间新变得可见的结果也不保证出现在同一次拉取
  里。可靠同步只有两种形态：**(a) 消费 Webhook 并以
  `(externalSubject, attemptNo, resultVersion)` 幂等合并，且按固定周期调用 Pull
  全量对账（不依赖是否收到绑定变更通知）**；**(b) 完全不订阅 Webhook，只用 Pull 按
  `externalExamKey` 全量对账**（以同一组键幂等合并，并周期性重复）。"只消费
  Webhook、从不调用 Pull"不是可靠同步：绑定在入队后被撤销重建或改绑时，
  Webhook 可能以新的关联键重复投递同一结果，`jti` 去重挡不住这种重复。
  集成方文档必须写明这一点。
- **ceiling。** 端点**不做 ceiling 判定**：撤回 `admission.federated` 后，已存在
  的签发方与结果仍可拉取（R2 纪律，D11.1）。未追加过该能力的部署不存在任何
  签发方（创建签发方需要该能力），因此一切调用同形 401——这是"没有可匹配的
  主体"，不是 ceiling 拒绝。它不要求 `integration.external_result`：Pull 是独立
  于 Webhook 的补拉通道。
- **读取审计。** 每次成功调用写一行 `integration.result.pull`（actor
  `issuer:<issuerId>`，target 为 `external_issuers` 行，metadata 含 `issuerId`、
  `externalExamKey`、`externalSubject`（如给出）、返回条数与是否分页；**不含任何
  结果内容**），与读取同一事务。泄露的 API key 因此不能无痕拉取成绩。
- **失败行为。** 未知、已禁用签发方、密钥不匹配或摘要多行命中一律 401
  `INTEGRATION_UNAUTHORIZED`，同形；参数不合法 400。沿用全局限流，不新增限流维度。
- **与 Webhook 的关系。** Pull 是权威补拉通道：两条通道输出同一投影，任何一条
  失败都不影响另一条，也不影响考试。

### D9 — 连续性、重连与撤销矩阵

**三种寿命互不推导。** 账号会话是登录签发的固定 24h HS256 JWT
（`packages/auth/src/session.ts:44-54`）；LaunchGrant 是不超过 300 秒的一次性入场
凭证（D4.1）；准入会话的寿命由 `ExamSessionPolicy` 决定
（`apps/api/src/lib/examSessionPolicy.ts:43-52`、
`apps/api/src/lib/examSessionPolicy.ts:59-73`）。Mode C 的临时票据与它兑换出的
会话同理（SI3）。本 ADR 不改账号会话的寿命——账号入场归 ADR-030。

**与 ADR-030 等待期矩阵的关系。** ADR-030 D3 的等待期行为矩阵按四个阶段
（该文的阶段标签：S0 兑换前、S1 已兑换未排队、S2 排队中、S3 attempt 已创建；
与本文的会话不变量 SI1–SI7 无关）定义名册路径的场景行为。四个阶段的划分对
Mode C / Mode D 原样适用；各阶段的连续性与撤销语义（撤销不是交卷、恢复授权须经
获授权人员重签等）对三种准入会话来源一视同仁（SI3、SI4）。下表因此只写 Mode C /
Mode D 在每个场景上的取值，以及它们与名册路径的差异；未列出的场景行为与名册
路径相同。每格都是规范性定义。

自然过期与显式安全撤销是两件事：前者只影响**新的入场**，后者立即生效。

| 场景 | Mode C 临时 | Mode D 联邦 |
| --- | --- | --- |
| 浏览器刷新、短时或长时断网 | 会话与租约 Cookie 仍在浏览器，会话行在 PostgreSQL；刷新后经 `/auth/me` 恢复。不要求重录任何凭据。断线期间的答案按 EXSEM-007 的版本与冲突协议处理，与准入机制无关 | 同左 |
| 浏览器进程退出 / 重启 | 会话 Cookie 丢失（不设 `Max-Age`）；票据已消费，仍是恢复 selector：持票经 D2.7 重签；在此之前 attempt 保持 `in_progress` 至截止。票据也丢失时无恢复路径，只能另签新票据（D2.7） | 会话 Cookie 丢失，但授权来源仍在签发方：无在考 attempt 时回到上游再次启动即签发新会话并接续（D7）；**有在考 attempt 时重新启动被同形 401 拒绝**（不静默取代），改走 D7.1 的两段式人工恢复 |
| 同设备重连 | 持 Cookie 即继续；无 Cookie 同上一行 | 持 Cookie 即继续；无 Cookie 则按上一行处理 |
| 第二台设备 | 无 Cookie 也无票据：拒绝；持票则只能发起恢复请求（D2.7），会话仍须考务审批 | 无在考 attempt 时可在第二台设备重新启动（新会话签发，旧会话被取代，旧端 401 `ADMISSION_SESSION_ENDED`）；有在考 attempt 时被同形拒绝，须先经 D7.1 人工恢复。能否作答由考试的单端策略决定：关闭则直接继续；开启则须按 ADR-030 D8 办理授权换机 |
| 通用账号令牌到期而 attempt 在途 | 不适用：临时会话不是账号令牌；同浏览器的账号会话按双主体互斥处理 | 同左。LaunchGrant 的 `exp` 在兑换后不再起作用 |
| 外部 LaunchGrant 在入场后到期 | 不适用 | 无影响：LaunchGrant 是一次性入场凭证，与会话寿命无关 |
| 考试期间外部系统不可达 | 不适用 | 已持 Cookie 的会话无影响：LaunchGrant 只用本地公钥验证，不调用签发方任何在线接口。受影响的只有结果投递（D8.4 的重试与死信）与**新入场 / 丢 Cookie 后的正常恢复**：上游恢复前这两条路径不可用，在考 attempt 的恢复走 D7.1 的人工通道 |
| 启动链接在 300 秒窗口内被窃取 | 不适用 | 见 D7 的显式风险接受：无在考 attempt 时可被抢先入场（一次性、300 秒、审计与 https 交付是控制）；**有在考 attempt 时不会被静默接管**（同形 401，恢复须人工核验） |
| 服务器重启 | 会话、租约、attempt 均在 PostgreSQL；持 Cookie 即恢复 | 同左 |
| 自然过期 | 票据 TTL 到期只阻止新兑换；会话 `expiresAt` 只结束未绑定 attempt 或绑定终态 attempt 的会话；在考会话以 attempt 截止为连续性权威 | LaunchGrant TTL 到期只阻止新启动；其余同左 |
| 显式安全撤销 | 撤销未兑换票据只阻止新兑换；撤销会话或租约立即拒绝受保护访问但不是交卷（SI4） | 同左；另有禁用签发方（事务内吊销其全部会话，D3.3）与撤销绑定 / 解绑身份（阻止此后的启动，不追溯已入场会话） |

"不得靠静默接受已过期凭据来解决连续性"：任何恢复操作都必须证明调用者此刻仍
持有会话授权（以及按考试策略的租约代际）。

### D10 — 归属规则（waiting / start / save / heartbeat / restore / submit / result）

Mode C 与 Mode D 会话产生的主体完全相同：`examScope = single`、
`eligibilityMode = session_scoped`、`sessionRef = admission_session`、
`auditActorId = candidate:<candidateId>`、固定能力子集。归属判定仍是那唯一的一条
谓词（`apps/api/src/authz/ownAttemptCapability.ts:147-154`）：
`ownership.candidateId === actor.candidateId ∧ examScopeAllows(actor.examScope, ownership.examId)`。

| 操作 | 归属规则（规范性） |
| --- | --- |
| 等待（考试详情、排队状态、`POST /attempts/:examId/queue`） | 必须经 `authenticateCandidateRuntime` 得到 `CandidateActor`；只可达本会话 `examId` 的资源。`requireQueue` 考试的 START 准入仍只由 `exam_admissions` 决定，会话不绕过排队 |
| start | 新建、`in_progress` 接续、`disrupted` 恢复三个分支都走既有归属判定；新建分支在同一创建事务内铸租约并经 `onAttemptCreated` 回填 `bound_attempt_id`（`apps/api/src/routes/attempts.candidate.ts:863-881`）；接续与恢复分支直接接上原 attempt，使重新入场得以续答 |
| save | 持有证明的唯一落点仍是 `saveAnswer` 的持久化分支；EXSEM-007 的版本、幂等与冲突协议不变 |
| heartbeat | 经 `AttemptExecutionGate` 复用单一持有者判定；不新增任何按来源的谓词 |
| restore | 必须证明调用者此刻仍持有会话授权；单端考试另核对租约代际。恢复不创建会话，也不延伸会话寿命 |
| submit | 同上；重复交卷不得重建已冻结事实；截止收卷以系统身份执行，与考生授权状态无关 |
| result | 交卷确认对本次会话可见；会话绑定终态 attempt 后按结束态处理。自助查分不开放（固定能力子集不含 `ScoreOwnView`）。成绩由考务在发布门后导出；Mode D 另按 D8 投递给签发方 |

### D11 — 产品能力、模块边界与静态守卫

#### D11.1 产品能力登记（ADR-022 义务）

"正交"不等于"无需登记"。获准后登记三个能力 id，进入目录与追加清单词表，**不进入
任何预设默认值**：

| 能力 id | 约束的新承诺 | 追加规则 |
| --- | --- | --- |
| `admission.provisional` | 签发临时票据 | 可单独追加 |
| `admission.federated` | 创建 / 启用签发方、创建考试绑定、兑换 LaunchGrant | 可单独追加 |
| `integration.external_result` | 为签发方配置 Webhook 地址并入队投递 | 依赖 `admission.federated`：最终能力集不得含前者而不含后者 |

- 现状的配对校验对**整个追加清单词表**计算：清单非空时，词表内的每一项都必须
  出现（`packages/domain/src/productCapabilities.ts:218-227`）；今天词表恰为名册对
  的两项（`packages/domain/src/productCapabilities.ts:158-161`），所以它表现为
  "名册对必须同时声明"。获准后配对必须改为**按组**：名册对只在其中一项出现时
  才要求另一项，其余能力各自独立。**禁止只扩词表而不改配对规则**——那样任何
  非空清单都会被迫包含全部词表项。改写必须以独立期望值回归证明：未追加这些能力
  的部署，其有效能力与升级前完全一致。
- `integration.external_result` 对 `admission.federated` 的依赖按既有先例在
  **合并后的最终能力集**上判定，缺失即启动失败并点名缺失项
  （`packages/domain/src/productCapabilities.ts:306-313`）。
- 目录、预设与漂移 oracle 同步更新；产品组合文档中 provisional / federated 的
  FUTURE/DEFERRED 表述随实现切片改写
  （`docs/architecture/product-capability-composition.md:176-182`）。
- ceiling 只挡**新增承诺**：签发票据、创建 / 启用签发方、创建考试绑定、配置
  Webhook 地址、兑换入场。撤销、禁用、解绑、更正、重签与 Pull 读取不受 ceiling
  限制（R2 纪律）。认证路径不读 ceiling。

#### D11.2 模块图

```text
account-session ──────┐
roster-admission ─────┤
provisional-admission ┤（与 roster-admission 同一模块、同一条写路径）
federated-admission ──┴──▶ candidate-runtime ──▶ attempt-lease

PostgreSQL 的权威事实 ──只读──▶ external-result ──▶ 签发方 Webhook / Pull API

federated-admission  ─X▶  exam-engine 的 attempt / exam 命令
candidate-runtime    ─X▶  任一 admission 模块与 external-result
attempt-lease        ─X▶  任一 admission 模块
external-result      ─X▶  任一 admission 模块与 candidate-runtime
```

- **Mode C 不新增模块。** 临时票据的签发、兑换与恢复落在既有 credential-admission
  文件内，是同一条写路径按 `roster_entry_id` 的空/非空分支；逻辑模块 `roster-admission` 的职责据此
  扩为"名册 + 临时"。
- **`federated-admission`**（获准后新增）：公开的 Launch 兑换、签发方与绑定的管理
  命令、LaunchGrant 验证编排、联邦会话离线恢复的提议/复核。它只读取考试行，只写
  签发方、绑定、LaunchGrant、`candidate_profiles`（E0 bind 与 JIT 的档案）、
  enrollment、恢复请求与准入会话；**禁止** import 或调用 exam-engine 的
  attempt / exam 命令，也禁止调用 `examRepo` 的写方法——这是"启动断言不能覆盖
  已冻结 Exam / Attempt 事实"的静态表达。
- **`external-result`**（获准后新增）：结果投影、Outbox、Webhook 投送、Pull API、
  投递循环。它只读考试事实，只写自己的 Outbox 表与自己的审计行（dead / requeue /
  cancel / pull）。
- **签名验证漏斗**：LaunchGrant 验证函数 `verifyLaunchGrant` 只允许在
  `federated-admission` 内被调用，外部结果签发函数 `signExternalResult` 只允许在
  `external-result` 内被调用；认证插件与其他路由不得各自验证或签发。两个函数名
  是 D11.3 `SIGNATURE_VERIFICATION_FUNNEL` 的锚点。
- 依赖方向不变且单向：准入模块产出会话，candidate-runtime 只消费 `CandidateActor`。

#### D11.3 `MODULE_BOUNDARY_RULES` 扩展规划

现状有三条规则（`config/architecture-policy.mjs:379-451`），被禁仓储名集中在
一个正则备选串（`config/architecture-policy.mjs:376-377`）。获准后按下表扩展；
每条新增或改写的模式都必须在 witness 测试里补反证用例
（`scripts/check-architecture.module-boundaries.test.mjs:5-8`）。

| 规则 | 变化 | roots | 要点 |
| --- | --- | --- | --- |
| `CANDIDATE_RUNTIME_ROSTER_ISOLATION` | 改写 | 不变 | 备选串加入 `externalIssuerRepo`、`externalIdentityBindingRepo`、`externalExamBindingRepo`、`launchGrantRepo`、`externalResultOutboxRepo`；新增禁止 import `@exam/auth` 的 LaunchGrant / 结果签名子路径与 `lib/externalResult`、`lib/federation` |
| `ATTEMPT_LEASE_ROSTER_ISOLATION` | 改写 | 不变 | 同一备选串扩展；attempt-lease 永不感知签发方与结果投递 |
| `ACCOUNT_ROUTES_ROSTER_ISOLATION` | 改写 | 不变 | allow 清单加入 `federation.ts`、`integrationAdmin.ts`、`integrationResults.ts`；其余 account-only 路由不得 import 新仓储 |
| `FEDERATED_ADMISSION_NO_EXAM_MUTATION`（新） | 新增 | `apps/api/src/routes/federation.ts`、`apps/api/src/routes/integrationAdmin.ts`、`apps/api/src/lib/federation` | 禁止 `from "@exam/exam-engine"`，并禁止 `examRepo` 的写方法形状（同一行 `examRepo` 与 `.update(` / `.delete(` 同时出现的成员调用；跨行写法由评审负责）：联邦模块不得改动考试或 attempt |
| `EXTERNAL_RESULT_ISOLATION`（新） | 新增 | `apps/api/src/lib/externalResult`、`apps/api/src/plugins/externalResultLoop.ts`、`apps/api/src/routes/integrationResults.ts` | 禁止 import 任一 admission 仓储与 candidate-runtime 模块；投递与 Pull 代码永不进入考生请求路径 |
| `SIGNATURE_VERIFICATION_FUNNEL`（新） | 新增 | `apps/api/src` | 以成员调用形状 `verifyLaunchGrant(` 与 `signExternalResult(` 锚定；allow 必须按**文件**枚举 owner 实现**与合法调用方**（例如调用 `verifyLaunchGrant` 的联邦路由、调用 `signExternalResult` 的投递循环；检查器的 allow 是文件精确匹配，`scripts/check-architecture.mjs:191`），不得写成目录；两条 pattern 各配一个正例与一个反证 witness |

表中 roots 是设计落点而不是建议路径：检查器对每条规则的每个 root 先做存在性
检查，root 不存在时记一条违规而不是静默跳过（`scripts/check-architecture.mjs:177-183`）；
allow 清单按文件精确匹配豁免，测试文件一律不扫
（`scripts/check-architecture.mjs:188-191`）。

`pnpm lint:arch` 仍是命名文本禁令的执行者，不构成依赖 allow-list；未被规则覆盖的
形态（计算后的 specifier、间接加载）仍由评审负责。

**裁决（Owner 2026-12-14，随 PR-4 修订）。** 本节的扩展按实现切片拆分：
`ACCOUNT_ROUTES_ROSTER_ISOLATION` 的 allow 增补随各自路由文件落地
（`federation.ts`、`integrationAdmin.ts` 随 Mode D 的对应提交，
`integrationResults.ts` 随 external-result 切片，避免死文本）；两条 isolation
改写的备选串扩展、`FEDERATED_ADMISSION_NO_EXAM_MUTATION` 全条与
`SIGNATURE_VERIFICATION_FUNNEL` 的 `verifyLaunchGrant(` 半条随 Mode D 管理面
收口提交落地，`signExternalResult(` 半条与 `EXTERNAL_RESULT_ISOLATION` 整条随
external-result 切片落地（其 root 文件在该切片之前不存在，提前写即记违规）。
R7 草稿 PATCH 清场缝的统一决定为**保留组合层端口**并按同一裁决把
`admissionClearancePortPlugin` 注册进测试组装（`testHelpers.ts` 的
`buildTestApp`，测试应用不再各自手工注册）；`exam.ts` 不进入
`ACCOUNT_ROUTES_ROSTER_ISOLATION` 的 allow 清单——allow 是按文件的整条豁免，
纳入 `exam.ts` 会连名册仓储禁令一起豁免，比端口缝更宽。

### D12 — 审计主体、审计动作与日志

**审计主体。**

- 考生自述动作（入场、兑换、作答）的 actor 仍是 `candidate:<candidateId>`。
- 签发方是**第二个非 `users` 主体**：`issuer:<issuerId>` 与 `candidate:` 同构地
  实现为品牌类型、唯一构造器与带机构断言的解析器，越界即抛。它出现在
  `integration.jit.provision`（JIT 建立的执行者）与 `integration.result.pull`
  （Pull 读取的执行者），并作为 Pull 仓储上下文的 `auditActorId`（D8.6）；禁止用
  考生自述或工作人员身份伪装这两类动作。
- **审计读面必须能渲染 `issuer:` 主体。** 与 ADR-030 D4 对 `candidate:` 的展示
  纪律相同：读面把 `issuer:<issuerId>` 投影为签发方的 `display_name`（取不到时
  显式占位），不得因 actor 名解析为空而丢行；`issuer:` 行不得原样暴露内部 UUID
  作为展示名。
- 两段式命令的复核者是复核事务的当前操作员账号；审计同时记录请求行 id 与
  `requested_by`，使"谁请求、谁复核"可从审计独立重建。
- 工作人员对考生、签发方或绑定执行的动作，actor 是该工作人员，target 指向对象；
  禁止把工作人员动作记成考生或签发方的自述。
- 投递循环把一行置入死信时没有人员执行者，actor 是系统合成身份：在闭集
  `SYSTEM_ACTOR_IDS` 中新增 `system:external-result-delivery` 一项
  （`packages/authz/src/systemActor.ts:20-26`），越界即抛的既有纪律不变
  （`packages/authz/src/systemActor.ts:43-51`）。禁止把死信记成某个工作人员或
  考生；重排是工作人员命令，actor 是操作员。

**新增审计动作（登记到 `AuditAction` 闭集与 auditPolicy；事务内动作者登记为
atomic）：**

| 动作 | actor | target | 关键 metadata |
| --- | --- | --- | --- |
| `integration.issuer.create` / `.update` / `.enable` / `.disable` | 操作员 | 签发方 | JIT 变更前后值；禁用时被吊销的会话数与被记录的 `disabled_key_fingerprint`；**不含** API key 或其摘要 |
| `integration.issuer.key_rotate` | 操作员 | 签发方 | 前后 `key_fingerprint`、`overlapSeconds`；**不含**私钥 |
| `integration.pull_key.rotate` | 操作员 | 签发方 | 轮换时间；**不含** API key 或其摘要 |
| `integration.candidate.provision` | 操作员 | 新建档案 | `source = 'federated'`、`user_id = NULL`；不得含 `fields` |
| `integration.exam_binding.create` / `.update` / `.revoke` | 操作员 | 考试绑定 | `examId`、`issuerId`、JIT 变更前后值 |
| `integration.identity_binding.bind` / `.unbind` | 操作员 | 身份绑定 | 依据、前后指向的档案 |
| `integration.identity_binding.rebind.request` / `.rebind.cancel` / `.rebind.approve` / `.rebind` | 请求者 / 取消者 / 复核者 | 改绑请求 → 身份绑定 | 请求行 id、`requested_by`、前后档案；`to` 为临时档案时 `.rebind.approve` 与 `.rebind` 两条审计另含持票核验的 `credentialId`（D2.6） |
| `integration.launch.redeem` | `candidate:<candidateId>` | LaunchGrant 行 | `issuerId`、`examId`、`sessionId`、是否取代了旧会话；**不含**令牌 |
| `integration.jit.provision` | `issuer:<issuerId>` | 新建档案 | 建立了哪些对象、`launchGrantId` |
| `integration.result_delivery.dead` / `.cancel` / `.requeue` | 死信与失效为系统合成身份；重排为操作员 | 投递行 | `attemptCount`、错误类别或 `cancel_reason`；**不含**上游响应体 |
| `integration.result.pull` | `issuer:<issuerId>` | 签发方 | `externalExamKey`、条数、是否分页；**不含**结果内容 |
| `admission.session.recover.propose` / `.approve` | 提议者 / 复核者 | 恢复请求行 | 请求行 id、`requested_by`、`verificationBasis` |

沿用既有动作：`admission.credential.issue` / `.revoke` / `.redeem` 与
`admission.session.revoke` / `.reissue`，以 metadata 的 `credentialKind` 区分临时票据；禁止为
临时票据另立一套动作名。

**载荷与日志红线（规范性）：**

- 审计 metadata、应用日志、错误响应、`last_error` **禁止**出现：票据明文或摘要、
  会话 / 租约令牌或摘要、LaunchGrant 本体或片段、API key 或摘要、签名私钥、
  `handoffCode`、`candidate_profiles.fields`、LaunchGrant 的展示声明、上游响应体。
- Pino 脱敏路径清单（现状见 `apps/api/src/lib/logRedaction.ts:15-33`）必须补上
  本 ADR 引入的凭据字段名：LaunchGrant、API key、`handoffCode`，以及恢复请求
  里作为 selector 的已消费票据（`req.body.token`；现状清单只有顶层 `token`，
  不覆盖请求体路径）。
- `ADMISSION_SESSION_ENDED` / `ADMISSION_SESSION_ACTIVE` 的文案必须去掉"名册"
  字样，改为对三种来源都成立的表述（现状见
  `packages/contracts/src/messageRegistry.ts:79-81`）。

### D13 — 迁移兼容与回退

**Schema 变更清单（获准后，按序独立可验证）：**

1. `candidate_profiles_source_check` 扩为四值；存量全为 `account` / `roster`，无回填。
2. `admission_credentials`：`roster_entry_id` 放宽为可空（**不新增判别列**，
   D2.2）；幂等唯一索引保持 `(organization_id, operation_id)`（现状见
   `packages/db/src/schema/pg.ts:2818-2821`），签发命令增加既有行 `examId` 与
   形态的比对（D2.3）。
3. `admission_sessions`：两个来源列放宽为可空；加 `launch_grant_id` 与来源 CHECK；
   加部分唯一索引 `(organization_id, exam_id, candidate_profile_id) WHERE launch_grant_id IS NOT NULL AND revoked_at IS NULL`（联邦会话单活跃，D7）。
   存量行全部满足名册分支。
4. `admission_session_recovery_requests`：三个定位列放宽为可空并加配对 CHECK；
   增加 `requested_by`（**可空**：设备发起的名册/临时形态为 NULL，D7.1 的
   工作人员提议才写）、`handoff_code_digest`（D7.1，加 `UNIQUE`）与
   `verification_basis`；`device_token_digest` 在提议阶段可为空、在设备发起时
   写定。
5. 新表：`external_issuers`、`external_identity_bindings`、`external_exam_bindings`、
   `external_identity_rebind_requests`（到绑定与两个候选均为机构复合外键，D5.1；含 `(organization_id, identity_binding_id) WHERE status = 'pending'` 部分唯一）、
   `launch_grants`（只增不删，容量口径见 D7）、`external_result_outbox`。
6. `exam_attempts`、`exam_enrollments`、答案、评分、租约：**零变更**。
7. 机构复合外键的靶索引：`candidate_profiles (organization_id, id)`（现状只有
   `(organization_id, user_id)` 唯一索引，`packages/db/src/schema/pg.ts:200-204`），
   以及 `external_issuers`、`external_identity_bindings`、`external_exam_bindings`、
   `external_identity_rebind_requests`、`launch_grants` 各自的
   `(organization_id, id)` 唯一索引（沿用仓库既有的 `<table>_org_id_unique`
   惯例）。`exams` 与 `admission_sessions` 的靶已存在
   （`packages/db/src/schema/pg.ts:404`、
   `packages/db/src/schema/pg.ts:2895-2898`）。
8. `@exam/domain` 的 `CandidateBindingState.source` 联合扩为四个来源值
   （`packages/domain/src/admission.ts:81-84`）；`claim` 只限名册来源的分支不变
   （`packages/domain/src/admission.ts:124-131`）。这是类型面变更，不产生迁移。

**命令级行为变更（无 Schema 迁移）：** 撤销命令的谓词收紧为
`consumed_at IS NULL`（现状 `packages/db/src/repository/admissionCredentialRepo.ts:218-235`
只检查 `revoked_at IS NULL`，D2.2）；签发命令增加既有行 `examId` 与形态的比对
（D2.3）；启用命令在清场条件不满足时 409（D2.5）；恢复的审批与领取各自重做
授权判定（D2.7、D7.1）；密钥命令在重叠窗口内拒绝改变算法（D3.4）；绑定命令与
改绑复核在目标为临时档案时要求持票核验（D2.6、D5.1）。

**施工前置条件。** ADR-030 D6 的四类无账号障碍必须先以 `user_id` 判据全库重扫
落地，并修正 D2.5 点名的三处现网位置（`recoveryRepo` 的 `"-"` 回退、审计 actor
名的名册水合）；这是 Mode C / D 任何实现切片的起点，不随切片另立口径。

**账号路径零影响。** 账号认证边界、账号会话、own-scope 授权判据与账号考生的
读写面不改动。未追加新能力的部署里，新增的工作人员命令一律被 ceiling guard
拒绝，临时票据与 LaunchGrant 在入场端点一律得到同形失败；名册路径与账号路径
照常。唯一的例外是签发命令对既有行 `examId` 与形态的比对（第 2 项）——它是
对既有跨考试 `operationId` 冲突缺陷的修复，不改变名册签发的成功路径。

**切片解耦。** D8（`external_result_outbox`、投递循环、签名 Webhook 与 Pull）与
Mode C / Mode D 的入场互不依赖，可以作为独立的后置切片交付：入场只写
`launch_grants`、票据行（兑换置已消费，D2.2）、档案、绑定、enrollment、会话与
各自的审计行（D12），不调用任何在线接口、不读
Outbox；D8 只读取已持久的 attempt 终态与绑定，入队不写进评分或发布事务
（D8.3）。D8 依赖签发方与绑定模型（D3、D5），但不依赖 D7 的启动事务。反过来，
`integration.external_result` 依赖 `admission.federated`（D11.1），所以 D8 不能
先于 Mode D 的能力登记单独启用。本 ADR 不规定切片顺序与批次，实现计划另行
决定。

**契约兼容。** 名册形态的签发请求与恢复请求线格式不变：签发请求与恢复请求扩为
判别联合，名册分支就是现状形状（`packages/contracts/src/admission.ts:82-86`、
`packages/contracts/src/admission.ts:162-167`）。**四处既有响应必须同步放宽**，
否则临时/联邦行会让 Zod 序列化抛错、以 500 失败：`IssuedAdmissionCredentialSchema`
的 `rosterEntryId`（`packages/contracts/src/admission.ts:92-104`）、
`AdmissionConsoleCredentialSchema`（`packages/contracts/src/admission.ts:248-257`）
与 `AdmissionConsoleSessionSchema`（`packages/contracts/src/admission.ts:270-280`）
的同一列，以及 `CandidateBindingResponseSchema` 的 `source`——现状枚举只有
`account` / `roster`（`packages/contracts/src/admission.ts:150`），路由原样回传
档案的 `source`（`apps/api/src/routes/candidateBinding.ts:257`），必须扩为四个
来源值，与 Schema 清单第 8 项的 `CandidateBindingState.source` 同步。as-built
的 `apps/web` 尚无消费该响应的代码；后续引入消费时，其类型与分支必须一次覆盖
四个来源值。`AdmissionConsoleCredentialSchema` 与
`AdmissionConsoleSessionSchema` 还必须增加来源判别，供 D2.7 的控制台展示与审批
使用；`AdmissionConsoleSessionSchema` 另增**可空的 `credentialId`**（会话行的
`created_by_credential_id`：名册 / 临时会话指向各自的授予凭据，联邦会话为空）
及对应的只读投影。现状凭据行不带任何档案 / 会话定位，会话行也不回传凭据，考务
无法从一张已消费票据找到它兑出的考生；有了它，控制台才具备"票据 → 会话 →
考生"的直接链路（D2.5 的单人处置）。列表查询本身不按来源过滤（现状
`listByExam` 返回全量行，
`packages/db/src/repository/admissionCredentialRepo.ts:133-151`、
`packages/db/src/repository/admissionSessionRepo.ts:149-164`），签发响应字段见
`apps/api/src/routes/admissionRoster.ts:536-543`。`/auth/me` 会话分支的合成
`username` 按来源区分（D2.5），线格式不变。

新增请求 / 响应 Schema（Launch 兑换、三种恢复形态、恢复提议/复核与审批体、
provision、两段式改绑、启用命令的 `expectedKeyFingerprint`、绑定命令与改绑复核在
目标为临时档案时的持票证明字段（D2.6、D5.1；票据明文只经请求体提交，字段须落入
D12 的 `req.body.token`
脱敏路径）、Pull 读取）与三个
错误码（`LAUNCH_GRANT_INVALID`、`EXTERNAL_IDENTITY_CONFLICT`、
`INTEGRATION_UNAUTHORIZED`）登记到
`@exam/contracts` 与 OpenAPI；未登记即视为未实现。`PrincipalScope` 的新取值 `integration` 与 `/federation/launch` 的公开
登记**不在 contracts**，而在 `apps/api/src/authz/routeRegistry.ts:68-72` 与
会话面清单 `apps/api/src/authz/routeRegistry.ts:2010-2035`；两个封闭集合测试
必须同步更新：`apps/api/src/authz/routeRegistryPrincipalScope.test.ts:61-83`
（同时固定 PrincipalScope 与公开/生命周期路由清单）与
`apps/api/src/authz/routeRegistryConformanceWholeApp.test.ts:320-361`。

**两段回退（与 ADR-030 D7 的 R1 / R2 同构）：**

- **R1（首位临时或联邦考生出现前）**：从追加清单撤回能力即可整体关闭新入口，
  没有需要保留的新事实。已落地的 Schema 变更保持不动：可空列、CHECK 与新表在
  没有相应能力时是惰性的，不需要 down 迁移。
- **R2（出现之后）**：可以关闭新入场（撤回能力、禁用签发方、停止签发票据），但
  **必须保留**已入场人员的等待、作答、恢复（含 D7.1 的联邦人工恢复）、交卷、
  阅卷与成绩交付——关闭入口不是撤销已接受的履约义务。已入场的会话继续可认证
  （认证路径不读 ceiling）；临时/联邦会话的重签、撤销、解绑与 Pull 读取不受
  ceiling 限制（D11.1）。撤回 `integration.external_result` 只停止新的入队与
  投送：已入队的投递行保持原状态（不进入死信），重新追加后恢复。Pull 读取按
  D8.6 不做 ceiling 判定：两个能力的撤回都不影响既有签发方的拉取；未追加过
  `admission.federated` 的部署没有签发方，自然同形 401。回退不删除任何已提交
  事实。

### D14 — 性能包络与测试计划

**包络分离。** 准入模式与性能包络必须保持分离；本 ADR 不冻结任何性能数字，实现
切片须以真实 PostgreSQL 测量并记录。

| 包络 | 主导成本 | 明确不包含 |
| --- | --- | --- |
| ACCOUNT_LOGIN（Mode A；#587 唯一权威，含 #900 / #1021 / #1035 既有容量基线） | Argon2 CPU | 不因本 ADR 改变；不另起独立压测或数字冻结 |
| ROSTER_ADMISSION（Mode B） | 一次摘要查找 + 一个事务（CAS、名册行锁、档案物化、enrollment、会话、审计）+ start 时的 attempt 创建/准入 | 与 Mode C 同级无 Argon2 包络，由 `apps/api/src/routes/roster/roster-admission-envelope.test.ts` 钉定 0 次 Argon2；本 ADR 不另立重型包络章节或数字冻结 |
| PROVISIONAL_ADMISSION | 一次摘要预读 + 一个事务（CAS、档案、enrollment、会话、审计各一次写）+ start 时的 attempt 创建/准入 | Argon2 |
| FEDERATED_LAUNCH | 一次非对称签名验证 + 若干按键索引读 + 一个事务（含可选 JIT 写）+ start 时的 attempt 创建/准入；不调用任何在线接口 | Argon2、出站网络往返 |
| EXTERNAL_RESULT_DELIVERY | 后台循环：批量收敛查询 + 每次投递一次有界超时的出站请求 | 与考生请求路径的任何共享成本 |

**账号/名册包络权威（2026-12-18，#1097 裁决）。** Mode A 的性能包络以
[#587](https://github.com/jnhu76/exam/issues/587)（及 `#900` / `#1021` / `#1035`
既有实测基线）为唯一权威，本 ADR 不另起独立压测或冻结数字；Mode B 复用本 ADR
D14 与 Mode C 同级的无 Argon2 性能包络，由
`apps/api/src/routes/roster/roster-admission-envelope.test.ts` 钉定 0 次 Argon2。

反过来，#587 不得假设每位考生在 T=0 都要付一次 Argon2 验证：临时与联邦路径不
经过口令验证。

**测试计划（按最接近被证契约的层级）：**

- **领域 / 纯函数**：LaunchGrant 验证顺序的每个拒绝分支（`alg`、`typ`、`iss`、
  `aud`、`iat`、`exp`、`jti`、`exam_key`）；跨协议令牌互投（账号令牌当
  LaunchGrant、LaunchGrant 当账号令牌、Webhook JWS 当 LaunchGrant）一律拒绝；
  JIT 双授权判定与 D6 冲突表逐行；外部身份绑定状态机与两段式改绑的合法/非法
  转换（同一账号复核自己、请求过期）；结果投影不含内部 UUID 与 PII；票据 TTL
  上限与 `admissionSessionExpiry` 同源。
- **真实 PostgreSQL**：票据 CAS 并发一票一胜；`(issuer_id, jti)` 并发唯一；
  身份绑定两个方向唯一约束；`(organization_id, issuer_id, exam_id)` active 唯一；
  `result_api_key_digest` 唯一；**已消费 grant 的重放先于 Cookie 门返回同形
  401**（用有效 `admission-session` 重放已消费 grant，断言不是 409）；首启插入
  `launch_grants` 后写定 `candidate_profile_id` 的事务原子性；Outbox 并发领取
  恰一持有者、超时回收、围栏丢失无副作用、领取时重查绑定与签发方、`cancelled`
  的失效与重新武装；收敛扫描的查询计划从绑定出发，不以 `exam_attempts` 为主
  扫描对象；跨考试 `operationId` 冲突被 409 拒绝且不泄露既有凭据。
- **API 集成（真实 PostgreSQL）**：兑换同形拒绝矩阵（含
  `requireRosterAdmission` 为真与 `canceled` / `archived`，以及 cancel 与兑换
  并发时锁下复核生效）；双主体 409 与 fail-closed 503；LaunchGrant 同形失败
  矩阵；禁用签发方的事务内批量吊销；E0 / E1 冲突表（provision 建无账号档案 +
  bind 只绑既有档案）；重新启动接续、且**有在考 attempt 时不静默取代**（含无
  活跃会话但有在考 attempt 的情形）；临时会话恢复由票据绑定、**已消费票据在
  TTL 过后仍可发起**、审批不接受 `sessionId` 且 404/409 二分；联邦离线恢复的
  提议/复核分离、`handoffCode` 唯一与过期、复核时重新检查 issuer/绑定/来源；
  改绑复核在绑定已变化时 409；Pull API 鉴权、密钥轮换后旧密钥失效、摘要多行
  命中同形 401、跨签发方范围隔离、成功读取写 `integration.result.pull`、`limit`
  默认 100 / 硬上限 500 与 cursor 分页契约；已消费凭据的撤销返回同形 409 且
  不写 `revoked_at`；临时恢复审批在考试开启 `requireRosterAdmission` 后 409；
  审批之后开启名册准入 / 禁用签发方 / 撤销绑定 / 取消考试时领取一律 409；改绑
  请求与复核在 `to` 候选上缺少 bind 权限时 403/404；**锁序并发矩阵**：D7 launch ×
  D7.1 复核、D7 launch × D7.1 领取、D7.1 复核 × 禁用签发方、D7.1 领取 × 禁用
  签发方、改绑复核 × D7 launch、bind / unbind × D7 launch、考试绑定创建 / 更新 ×
  清场、考试绑定创建 / 更新 × D7 launch、考试绑定撤销 × 清场、考试绑定撤销 ×
  D7 launch、清场 × D7 launch、清场 × 临时兑换、清场 × 临时恢复领取，全部按
  统一锁序串行、无死锁
  （结果只会是成功或同形 409/200，不得出现 500 / 死锁超时）；**领取 × 引擎
  路径**（D7「锁序的两个边界」第 1 条）：D2.7 领取、D7.1 领取分别对截止扫描、
  租约接管执行、操作员授权、中断恢复（考试行 `FOR UPDATE`）与考生保存 / 恢复
  路径上的截止对账、终态评分（考试行 `FOR SHARE`）各一对，用确定性屏障把两侧
  分别停在"已持考试行锁、未插入会话行"与"已持 attempt 行锁、未请求考试行锁"
  的点上再放行，断言成环一侧被 `40P01` 中止并重试后收敛——领取一侧以成功或
  同形 409 结束，引擎一侧以成功或同形 409/200 结束且不出现 500（截止扫描是
  后台轮次，没有 HTTP 状态：该 attempt 的这一轮以完成或 no-op 结束、不计入单
  考生失败），请求行恰被消费一次、恰多出一行会话、审计不重复；
  密钥命令在
  重叠窗口内改变算法 409；http origin 追加 `admission.federated` 启动失败；三种
  发布模式下的入队门与迟到绑定入队；ceiling 撤回后已入场会话仍可认证、Pull
  仍可读；**R2 回退链路**（临时、联邦各一遍）：入场后撤回对应能力，逐路径验证
  已入场考生的等待、作答、凭现有会话的重连、恢复（D2.7 / D7.1）、交卷、阅卷
  与成绩交付全部不受影响，同时新入场（含"回到上游再次启动"）被同形拒绝、已
  入队的投递行保持原状态；签发方密钥轮换
  （默认立即切换、显式重叠窗口、重新启用要求密钥已
  轮换）；四处既有响应在临时/联邦行下不再 500；跨考试 `operationId` 同形 409。
- **投递循环（本地 HTTP 见证服务）**：2xx / 5xx / 4xx / 3xx 的状态映射；超时与
  退避；不跟随重定向；重试签出**声明相同**的 JWS（同一 `jti`、同一 `iat`；
  `ES256` 下不比较字节）；上游响应体不出现在日志与 `last_error`；loopback /
  链路本地 / 未放行私网目标被拒绝（SSRF）；领取后、发送前撤销绑定则不发送；
  循环内失败不影响 API 进程与考生请求。
- **静态守卫**：`MODULE_BOUNDARY_RULES` 各新规则的反证 witness，含
  `verifyLaunchGrant(`、`signExternalResult(` 与联邦模块的 `examRepo` 写方法
  形状。
- **真实浏览器 E2E**：`/launch#grant=` 与 `/admission/redeem#code=` 的片段读取与
  地址栏抹除；整页跳转后进入正确的考试；浏览器重启后的恢复路径（临时持票重签、
  联邦重新启动、上游不可用时的联邦人工恢复）。
- 任何准入路径都不得以另一条路径（尤其口令路径）的指标作为门禁，反之亦然。

## Independent boundaries（本 ADR 不吸收、不授权）

1. **完整的标准联邦协议。** OIDC / OAuth 的 discovery、userinfo、introspection、
   单点登出、动态客户端注册不在本 ADR 内；Exam 不因本 ADR 调用任何上游在线接口。
2. **入站的上游命令或撤回推送。** "上游撤回"只经 Exam 侧的工作人员命令生效
   （D3.4）；由上游驱动的撤回或业务命令接口是独立设计与安全评审单元。
3. **档案归并与自助认领。** 两个档案的归并、联系方式验证码认领沿用 ADR-030
   Independent boundaries 第 7 项；本 ADR 只规定冲突必须拒绝。
4. **结果更正与重评。** 当前没有终态重评能力（EXSEM-009）；`resultVersion` 只是
  为未来的显式决策预留的语义位，不得据此声称更正已受支持（EXSEM-019）。
5. **考试级共享票据 / 公开链接。** 见 Q1；默认方案不提供。
6. **对称密钥签名。** 见 Q2；默认方案只采用非对称签名。
7. **发布门之外的集成投影。** 见 Q3；默认方案让外部结果服从发布门。
8. **Mode A / Mode B 的任何条款。** 归 ADR-030；本文的 `amends` 只限 Relationships
   列出的具名范围。
9. **密钥托管与 HSM。** 结果签名私钥与签发方公钥的硬件托管、自动轮换与
   在线分发不在本 ADR 内；本 ADR 只规定配置注入、`kid`、指纹审计与手动轮换
   流程（D3.4、D8.5）。
10. **启动链接的分发渠道。** 上游如何把启动 URL 安全送达用户浏览器（https、
    一次性、不落日志/聊天）是集成方义务；本 ADR 只规定 Exam 侧的接收、拒绝与
    风险接受（D7）。
11. **Mode A 的通用账号会话到期与考试在途连续性（2026-12-18 #1097 裁决已定界）。**
    账号 JWT 保持固定 24h、无滑动刷新 / refresh token / 考中续期。令牌在等待/
    作答中途自然到期时不作废在途 `exam_attempts` 与已保存答案；受保护请求返回
    `401 AUTH_REQUIRED`；重新登录后恢复同一未交卷 attempt 继续作答（受考试截止
    时间与既有交卷规则约束）。机制细节与登录清退边界见 ADR-030 的 2026-12-18
    修订；回归测试见 `apps/api/src/routes/attempts/mode-a-expiry-recovery.test.ts`。

## Open questions（Owner 已于 2026-12-12 逐项裁决；裁决已随 ACCEPTED 生效）

**Owner 裁决（2026-12-12）：Q1 = a，Q2 = a，Q3 = a**——均取下表的默认推荐
方案，记录见 PR `#1096` 的 Owner 确认评论
（https://github.com/jnhu76/exam/pull/1096#issuecomment-7653167815）。下表的
选项与后果原文保留，作为裁决依据。

| # | 待裁决项 | 选项与后果 | 默认推荐 |
| --- | --- | --- | --- |
| Q1 | 临时票据的形态 | **a. 一票一人（一次性票据）**：每张票据兑换出恰一名考生；签发是工作人员的显式行为，可审计、可撤销；系统不提供"公开链接"。**b. 考试级共享能力（公开链接，带兑换上限）**：分发成本低，但持链接者可无限制造考生与 attempt，按 `candidateId` 计的重考策略被绕过，档案数量只受上限约束，考务无法掌握到场名单。 | **a**。临时准入的安全边界来自"票据即证明、一票一人"；b 的滥用面需要独立的滥用防护设计（速率、上限、处置），不应随本 ADR 默认带入。需要 b 时以独立决策追加。落点：D2.1、D2.2 |
| Q2 | 签名算法族（入向 LaunchGrant 与出向 Webhook） | **a. 仅非对称（`RS256` / `ES256`）**：Exam 只存公钥、不需要保存任何对称密钥；集成方需具备非对称 JWT 能力。**b. 另加有界 `HS256`**：对只会 HMAC 的上游更易接入，但 Exam 必须可恢复地保存签发方共享密钥（仓库目前没有静态加密设施），并与账号 JWT secret 做严格的密钥隔离，否则引入跨协议密钥混淆面。 | **a**。首轮以最小密钥面换取明确的信任模型；b 在出现真实集成需求且具备密钥保管设计后另裁。落点：D3.1、D4.1、D8.5 |
| Q3 | 外部结果是否服从考试的发布门 | **a. 服从**：只有对该考生可见的结果才投递 / 可拉取（`manual` 模式发布后才流出）。上游拿到结果的时刻不早于考生；人工复核期不会被集成通道绕过。**b. 独立的集成投影**：评分完成即流出，不论是否已对考生发布。上游自动化更快，但未发布结果会经集成通道泄露，且可能在机构复核前触发业务副作用。 | **a**。成绩事实的可见性只有一个权威；b 等于为集成方开一条绕门通道，与 EXSEM-018 的"不得绕门泄露结果"相抵触。落点：D8.3 |

## Consequences

### Positive

- Mode C 与 Mode D 以正面、显式的考生档案进入同一条作答路径：`candidateId` 永不
  为 NULL，不产生 `candidateId = NULL` 的隐藏双语义，不产生第二套评分或作答权威。
- 两种新入场都复用准入凭据、准入会话、`ExamSessionPolicy` 与 `CandidateActor`：
  连续性、撤销二分、单浏览器单会话与审计主体对四种机制完全一致。
- 外部系统只经 `(issuerKey, externalSubject)` 与 `(issuerKey, externalExamKey)` 寻址；
  Exam 内部 UUID 不进入任何对外协议。
- 身份与报考资格被结构性地分开：没有双授权，签名有效的启动也进不了考试。
- 外部结果投递以 PostgreSQL 为唯一权威，与考试关键路径隔离；上游宕机只降级
  投递与 Mode D 的新入场/正常恢复（D8.4、D9），已持 Cookie 的考试不受影响。

### Costs / risks

- 六个新表、四张既有表的约束放宽、二十四个新审计动作、一组新权限与三个新
  产品能力；迁移须按 D13 的顺序，不得先开入口再补约束。
- `admission_credentials` / `admission_sessions` 由"名册专用"变为多来源共用，来源
  正确性依赖 CHECK 与仓储行映射；任何绕过仓储的写入都可能造出来源不合法的行。
- 非对称验证引入密钥轮换的运维义务（D3.4）：默认立即切换、重叠窗口必须显式且
  ≤24 小时、重新启用必须核对指纹；部署必须与上游保持时钟同步，LaunchGrant
  只有 300 秒窗口且 `exp` 没有宽限。
- 首个出站 HTTP 通道带来新的网络与防火墙要求（Exam 主动访问上游 Webhook 地址）；
  私网目标必须显式列入部署允许网段（D3.1、D8.4）。
- **启动链接在 300 秒窗口内被窃取**的残余风险被显式接受：无在考 attempt 时可被
  抢先入场（D7）；在考 attempt 不会被静默接管，但恢复须经人工核验（D7.1）。
- 联邦会话的人工恢复依赖两名工作人员的当面核验（D7.1）；它是一条运维流程，
  不是自动化能力。
- **Mode D 只在 https origin 启用**（D3.1）：runbook 支持的 HTTP LAN 部署不能
  追加 `admission.federated`（账号 / 名册 / 临时准入不受影响）。这是有意的范围
  收窄：LaunchGrant 是 bearer，明文 LAN 传输不接受。
- **`operationId` 是部署级幂等键**：知道某考试已用过的 `operationId` 的人可以
  让另一场考试的同 `operationId` 签发请求得到同形 409（可用性副作用，非数据
  泄漏——既有行的 `examId` / 形态会比对，不返回任何凭据）。
- 临时身份无法表达"同一自然人"，按人限制重考的考试不能使用临时准入（D2.1）。
- 外部结果至少一次投递：上游必须按 `jti` 去重，这是对集成方的硬性要求。

## Rejected alternatives

- **`candidateId = NULL` 或"考试范围参与者 + candidateId 降为映射"。** 前者把双语义
  藏进所有权、心跳、恢复、提交、评分的每一处判断；后者已被 ADR-030 Q1 否决，
  且会拆掉 `candidate_id NOT NULL` 这一数据库事实。
- **为临时 / 联邦考生另建会话表或另写一套会话策略。** 第二套连续性与撤销语义必然
  与 ADR-030 漂移；统一到 `admission_sessions` 后认证边界只有一条查找路径。
- **考试级共享票据 / 公开链接。** 见 Q1。
- **为临时或联邦准入新增冻结 control flag。** 两者都没有考试引擎侧的后果（不蕴含
  单端作答、不约束试卷附件），准入的事实就是凭据与绑定的存在；新增 flag 只会
  扩大契约面而无对应守卫。
- **`Argon2(学号 + 考试 + 座位)` 之类的伪口令，或对高熵票据使用口令硬化。** 可预测
  标识不因哈希硬化成为秘密；高熵令牌用快速摘要查找才是正确机制。
- **把 URL 参数（`?officeId=…&examId=…` 或 `?grant=…`）当作授权或凭据载体。**
  查询串进入浏览器历史、可复制的地址栏与客户自有的中间代理日志；可预测标识更不是
  证明。#645 D1 明令其不足以建立身份、考试绑定、资格或会话归属。
- **跨站 `form_post` 直投 API。** 与生产环境的同源强制相抵触；为其开豁免等于给一个
  会签发会话的端点开会话替换缺口。
- **令牌自述算法或由令牌携带报考授权。** 前者是 `alg` 混淆的入口；后者把身份与
  资格合并（#645 D5）。
- **仅预置（不提供 JIT），或仅 JIT（不要求预置）。** 只提供前者会让轻量部署被迫
  自建一套外部名册同步；只提供后者把报考建立权默认交给每个通过了身份验证的
  签发方。双授权让两者成为同一数据的两种配置。
- **JIT 建立考试范围的临时参与者。** 与 EXSEM-015 的稳定归属相悖，且为匿名档案
  另起一套生命周期。
- **把 JIT 授权做成 LaunchGrant 的声明。** 签发方就能自行授予自己建立报考关系的
  权力。
- **Exam 在启动时调用上游（introspection / userinfo）以支持即时撤回。** 违反 LAN /
  离线可用；且把考试入场的可用性绑在上游可达性上。
- **重新启动时自动转移租约。** 设备接管必须经 ADR-030 D8 的授权换机；签名有效的
  启动是身份证明，不是换机授权。
- **事务内入队外部结果。** 需要在交卷评分、人工阅卷完成、发布结果与事后绑定四处
  各写入队逻辑，并把集成写操作带进考试关键路径；收敛扫描以一条定义覆盖全部情形。
- **用 Redis / MQ 承载投递或重放控制。** 违反 I5 与 ADR-003 的分类政策。
- **共享密钥 HMAC 签名的 Webhook。** 见 Q2。
- **对外投影携带内部 UUID。** 把内部主键变成持久协议标识，剥夺 Schema 演进自由。
- **成绩完成即向集成方流出（绕过发布门）。** 见 Q3。
- **Exam 接受上游的"结果回执"或业务确认并据此改写成绩。** 成绩事实只能来自评分
  工作集。
- **`Simple == 联邦启动`、`General == 账号登录`。** 准入机制与 Deployment Product
  Profile 是正交轴；任何获准机制在任一预设下都只由显式追加的能力决定。
- **临时恢复由考务从会话列表里盲选会话。** 匿名考生与 Exam 之间没有其他共享
  selector；让操作员自由选择会把"签给谁"变成纯人工判断，并把请求与设备解耦。
  改为"已消费票据作为恢复 selector"（D2.7），操作员只能确认、不能改指。
- **在考 attempt 的活跃会话被新启动静默取代。** 对偷到启动链接的人是完美接管；
  改为同形 401 + D7.1 人工通道（D7 表第二行）。
- **准入凭据落库 `kind` 判别列。** 该列与 `roster_entry_id` 的空/非空完全等价，
  是为同一事实建第二真相源，也与 SI6 冲突；改为派生（D2.2）。
- **结果 Outbox 用哈希 `dedupe_key`。** 六个归属列本身就是完整身份，哈希再加一层
  无法核对的编码；改为六列唯一（D8.4）。
- **Pull 读取受 ceiling 约束。** 撤回能力会把已接受的交付义务一并撤回，违反 R2；
  Pull 只要求存在可匹配的签发方（D8.6）。
- **Webhook 出站允许任意私网目标。** 等于把签名结果 POST 到内部服务的通道交给
  配置权限；改为默认拒绝、显式网段放行并固定解析地址（D3.1、D8.4）。

## Acceptance / stop conditions

**实现前约束（EXSEM-019）：**

- 临时票据、LaunchGrant、签发方、外部绑定、外部结果 Outbox 与投递循环在产品代码
  中零写入、零 Schema 变更；
- 三个产品能力只允许出现在目录登记讨论中，不得进入任何部署的有效配置，不得以
  任何保留值声称"已支持"（EXSEM-019）。

**实现切片必须以真实 PostgreSQL 与最接近契约的层级逐条证明：**

1. 临时票据：两台设备并发兑换同一票据恰一台成功；同形拒绝不可区分；一次兑换恰
   创建一行档案、一行 enrollment、一行会话与一行审计；对已消费票据的撤销返回
   同形 409 且不写 `revoked_at`。
2. 临时考生的 `candidateId` 非空且外键指向其档案；其 attempt 出现在成绩列表与
   发布门后的成绩交付导出中，行数与统计一致。
3. 绑定单调：普通路径不能把 `BOUND(A)` 变成 `BOUND(B)`；外部身份更正要求复核者
   不同于操作者；每次绑定 / 解绑 / 更正都有同事务审计。
4. LaunchGrant：`alg` 与配置不符、`typ` 不符、未知或禁用签发方、`aud` 不符、过期、
   超出 TTL 上界、签名错误、重放，全部返回同一个 `401 LAUNCH_GRANT_INVALID`。
5. `(issuer_id, jti)` 并发重复提交恰一个成功；LaunchGrant 本体不出现在任何日志、
   审计行或 `launch_grants` 之外的表。
6. 身份 ≠ 资格：无绑定且未双授权的签名有效启动被拒；仅有 revoked 绑定时即使双授权
   也被拒；JIT 建立档案 / 绑定 / enrollment 时审计 actor 为 `issuer:<issuerId>`。
7. 连续性：兑换后 LaunchGrant 过期不影响会话；在考会话不因 `expiresAt` 被 401；
   无在考 attempt 时重新启动接续原 attempt、已确认答案与原截止；**有在考 attempt
   时重新启动被同形 401 拒绝，恢复经 D7.1 的人工通道**；单端考试的新会话未经
   授权换机不能作答。
8. 禁用签发方后，其会话的下一个受保护请求得到 `401 ADMISSION_SESSION_ENDED`，
   attempt 保持 `in_progress` 且未被交卷。
9. 签发方 A 的 API key 读不到签发方 B 的任何结果；`manual` 模式未发布的结果既不
   投递也不可拉取；投影不含内部 UUID 与 PII。
10. Outbox：并发 worker 对同一行恰一个持有者；上游不可达时行进入重试并在上限后
    死信，API 进程不退出，考生的保存 / 提交不受影响；重排发送同一投递标识。
11. 静态守卫：各条新 `MODULE_BOUNDARY_RULES` 规则对反证 witness 报违规、对合规
    写法保持通过。
12. 默认部署（未追加新能力）回归：账号与名册路径的入场、作答、恢复、提交、查分、
    导出与升级前逐字段一致。
13. 重放先于 Cookie 门：携带有效 `admission-session` 重放一个已消费 grant 得到
    同形 401，不是 409；任何已消费 grant 在 Cookie 门之前结束。
14. 两段式改绑：同一账号复核自己的请求得到 403；复核者取自请求上下文；请求
    过期、目标档案冲突、或请求与复核之间绑定已不再是 `from`（解绑/另一次改绑）
    时被拒且旧绑定不变；请求与复核在 `to` 候选上缺少 `IntegrationIdentityBindingBind`
    时 403/404。
15. 恢复：临时恢复由票据绑定会话、审批不接受 `sessionId`、审批在考试开启
    `requireRosterAdmission` 时 409；**已消费票据在 TTL 过后仍能发起恢复**
    （过期只影响兑换）；联邦离线恢复的提议与复核是两个账号，`handoffCode`
    一次性、只存摘要、摘要唯一、过期即弃；复核时签发方已禁用或绑定已撤销则
    409。
16. 密钥：默认立即切换；显式重叠窗口 ≤24 小时且可提前终止；重新启用要求密钥
    已轮换（新指纹 ≠ `disabled_key_fingerprint`）且 `expectedKeyFingerprint` 相符，
    否则 409；`.key_rotate` 审计记录前后指纹、不含密钥。
17. 投递越权：身份解绑或绑定撤销后，已入队行进入 `cancelled` 且不再投递；重新
    绑定后重新武装为 `pending`，载荷与 `deliveryId` 不变；签发方禁用只暂停、不
    取消；领取与发送之间撤销时，发送前复核阻止投递。
18. 契约：临时/联邦行在签发响应、考务凭据/会话列表与绑定命令响应里不再触发
    Zod 序列化抛错；
    `requireRosterAdmission` 考试拒绝临时签发、临时兑换与联邦绑定创建，且在该
    考试上开启该标志前必须清场。
19. Pull：成功读取写 `integration.result.pull`；摘要多行命中或旧密钥轮换后一律
    同形 401；撤回任一能力后既有签发方仍可拉取，未追加过 `admission.federated`
    的部署因无签发方而 401；`limit` 超过 500 返回 400（不截断），分页游标可续。
20. 出站：loopback、链路本地与未放行私网目标被拒绝；DNS 解析结果被固定到本次
    连接；重定向不跟随。
21. E0 供给：`integration.candidate.provision` 新建无账号档案并审计；bind 只
    接受既有档案，只持有绑定的工作人员不能借此创建档案。
22. 跨考试 `operationId`：第二个请求被同形 409 拒绝，既有凭据的 `examId` /
    `rosterEntryId` 不出现在响应或审计中。
23. 恢复的审批—领取 TOCTOU：审批后开启名册准入、禁用签发方、撤销绑定或取消
    考试，领取一律同形 409，不铸造临时/联邦会话。
24. 部署前提：非 loopback 的 http origin 追加 `admission.federated` 启动
    失败（fail-closed）；纯 loopback origin（本地/CI 交付面）与 https origin
    正常启动。
25. 锁序：D7 launch、D7.1 复核/领取、D2.7 复核/领取、禁用签发方、bind/unbind、
    改绑复核、考试绑定创建/更新/撤销、清场在任意两两并发下按统一锁序串行，不出现
    死锁超时或非映射的 500；清场与 D2.4/D2.7/D7.1/D5.2 经考试行锁互斥（清场
    提交后，并发的兑换/审批/领取/绑定创建看到已开启的 flag 并同形 409）。矩阵
    还须包含考试绑定撤销 × 清场 / D7 launch 两对，以及**领取 × 引擎路径**：
    D2.7 领取、D7.1 领取分别对截止扫描、租约接管执行、操作员授权、中断恢复
    （考试行 `FOR UPDATE`）与考生保存 / 恢复路径上的截止对账、终态评分（考试行
    `FOR SHARE`）（D14 的屏障用法）——成环一侧被 `40P01` 中止并重试后收敛，
    领取以成功或同形 409 结束，引擎一侧以成功或同形 409/200 结束且不出现 500
    （后台轮次以完成或 no-op 结束），请求行恰被消费一次、恰多出一行会话、审计
    不重复（D7「锁序的两个边界」第 1 条；领取事务幂等）。
26. R2 回退链路：临时与联邦考生入场后分别撤回对应能力（`admission.provisional`、
    `admission.federated`、`integration.external_result`），逐路径验证已入场考生
    的等待、作答（保存 / 心跳）、凭现有会话的重连、恢复（D2.7 持票重签、D7.1
    人工恢复）、交卷、阅卷与发布门后的成绩交付导出全部不受影响；同时新入场被
    同形拒绝，其中包括"回到上游再次启动"与新票据兑换——丢 Cookie 的联邦考生
    此后只能走 D7.1。撤回 `integration.external_result` 时已入队的投递行保持原
    状态（不进入死信），重新追加后恢复投递（D13 的 R2）。

以上任何一条要求修改 EXSEM 冻结语义或 Accepted ADR 时，停止并走显式
superseding / amending 决策；Relationships 已具名声明的 `amends ADR-030`、
`amends ADR-010` 与 `specializes ADR-021` 已随本 ADR 的 ACCEPTED 文本生效，
不在此停止条件内。

---

## 独立安全威胁分析矩阵

**来源与转写规则。** 本表是独立安全评审员对 ADR-031 设计稿产出的威胁分析，按评审输出**原样转写**：威胁类别、攻击、设计控制、剩余风险与接受的边界、严重度、是否要求改设计六列均取自评审员原文；不删行、不弱化、不改写结论（表中 `|` 已转义）。主笔的补充只写在表后的「主笔说明」段，不混入评审员原文。评审过程与各轮结论见[独立评审记录（已归档）](../archive/audits/ADR-031-INDEPENDENT-REVIEW-RECORD.md)。

| # | 威胁类别 | 攻击（评审员原文） | 设计控制（评审员原文） | 剩余风险与接受的边界（评审员原文） | 严重度 | designChangeRequired（评审员原文） |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | ① 标识符伪造 | 持有名册 selector（学号、注册键、座位号）的旁观者或同场考生把这些可预测值当作入场凭据，冒充另一名名册考生。 | ADR-030 D3「学号/座位/注册键是 admission selector；admission proof 只能是一次性高熵凭证」；D2.1「票据不承载身份...票据本身既是唯一 locator 也是唯一 proof」；D2.2「generateToken() 产生 256-bit CSPRNG 令牌；只持久化其 SHA-256 摘要」；D2.7「已消费的票据仍是恢复 selector，但不再是入场 proof」。 | selector 可打印、可拍照；临时票据在兑换前泄露仍是 bearer；D2.7 的恢复 selector 仍是 bearer，只靠考务当面核验。 | medium | `false` |
| 2 | ① 标识符伪造 | 攻击者自签或篡改 JWS，把 sub 改成受害者、exam_key 改成目标考试，或伪造 iss 冒充另一签发方。 | D4.1 iss 必须精确等于已启用签发方的 issuer_key、sub 1–255 字符精确匹配；D4.2 第 3 步「由 iss 精确查找签发方：必须存在且 status = enabled」、第 4 步「先定签发方，再比算法」、第 5 步固定算法验签；D5「绑定查找永远带 issuer_id，签发方 A 的 subject 不会命中签发方 B 的绑定」。 | 签发方私钥泄露时可在其命名空间内断言任何 subject；sub 大小写敏感、无规范化，可能产生同人双档。 | high | `false` |
| 3 | roster identity claims（#645 设计产出第 12 项） | 用已知 studentId、seat、registrationKey 冒充名册身份，或把 D2.7 的已消费票据 selector 误当 proof。 | ADR-030 D3「学号/座位/注册键是 admission selector；admission proof 只能是一次性高熵凭证」；ADR-031 D2.6「claim 仍只限名册来源」；D2.7「已消费的票据仍是恢复 selector，但不再是入场 proof」。 | D2.7 的票据 selector 仍是 bearer，依赖考务核验；D5.2 创建与 D2.5 清场的串行化见 ⑥ 行。 | medium | `false` |
| 4 | ② URL / Referer / 日志泄露 | 攻击者从 URL、Referer、API/nginx 日志、错误响应或审计 metadata 中取得 ticket、LaunchGrant 或 session token。 | I4「任何凭据不得出现在 URL 查询串...凭据不得写入应用日志、审计行或错误响应」；D2.4「会话令牌只以 HttpOnly + SameSite=Strict Cookie 下发...禁止进入响应体、URL 或日志」；D7「禁止把 LaunchGrant 放进查询串...禁止写入日志、审计或 launch_grants 以外的任何表」；D12 Pino 清单明确补 `req.body.token`。 | fragment 在 replaceState 前短暂在地址栏；截图、复制、浏览器扩展无法防；HTTP LAN 见下一行。 | medium | `false` |
| 5 | ② URL / Referer / 日志泄露 | 同一 LAN 的 on-path 攻击者嗅探 HTTP 请求，抓取 admission-session Cookie 或 POST body 中的 LaunchGrant。 | D3.1「admission.federated 的部署前提：publicWebOrigin 必须是 https，否则启动失败（fail-closed）」；D2.4「Cookie 的 Secure 随 publicWebOrigin 是否 https 决定...HTTP LAN 部署下 Cookie 以明文传输，这是 runbook 第 158–175 行显式接受的部署风险」；D3.1 明确 runbook 的传输 Mode A/B 与准入 Mode A/B/C 是两套标签。 | Mode A/B/C 的 HTTP LAN 仍明文传输 cookie；federated 部署被 https 前提排除，这是显式策略。 | high | `false` |
| 6 | ③ alg 混淆 | 攻击者构造 alg=none，或把签发方 RSA 公钥当 HMAC 密钥签 HS256，或让库按令牌自述算法选密钥。 | D3.1「algorithm RS256 \| ES256（闭集 CHECK）；服务端固定，不由令牌选择」；D4.1「alg 必须等于签发方行的 algorithm；none 与任何未配置算法一律拒绝」；D4.2 第 4 步「绝不以令牌自述的算法挑选密钥」；D4.1 跨协议互投拒绝；D11.2 签名验证漏斗。 | 实现必须显式传算法 allowlist，ADR 未点名库/API；重复 JSON header key 未讨论。 | high | `false` |
| 7 | ③ alg 混淆 | 被禁用签发方的公钥若未轮换，管理员带当前指纹重新启用，旧（可能已泄露）密钥继续被信任。 | D3.1「disabled_key_fingerprint 可空；禁用当时的 key_fingerprint（重新启用要求密钥已轮换）」；D3.4「启用被禁用的签发方...要求当前 key_fingerprint 与 disabled_key_fingerprint 不同（即禁用之后已执行过 key_rotate），并在请求中携带 expectedKeyFingerprint 供操作员二次核对；任一不满足即 409」。 | 密钥轮换只能换同算法公钥；换算法需先清空 previous_public_key，旧算法令牌无重叠窗口（D3.4 明示）。 | high | `false` |
| 8 | ④ 重放 | 攻击者重放截获的 LaunchGrant，或并发重复提交同一 grant，制造第二个会话。 | D4.1 jti 16–128 字符、每个签发方内唯一、单次消费；D7 第 4 步「插入 launch_grants：(issuer_id, jti) 唯一冲突即重放，整事务回滚」且该步先于 admission-session 门；「行一经写入不再更新，永不删除」。 | 首次使用前被窃取仍是 bearer；D7.1 人工恢复不经过 jti。 | high | `false` |
| 9 | ④ 重放 | 截获或复制临时票据后重复兑换，或两台设备并发兑换同一票据。 | D2.2「单语句 CAS（consumed_at IS NULL ∧ revoked_at IS NULL ∧ expires_at > now）；并发兑换恰有一个胜者」；D2.4 第 1 步 CAS 消费；D2.2「一次性、一票一人」；D2.2 撤销命令以 consumed_at IS NULL 为前提。 | 兑换前被复制/拍照；D2.7 已消费票据恢复仍需考务审批。 | medium | `false` |
| 10 | ④ 重放 | 截获 Webhook JWS 后重放给上游，重复触发开门、发证等业务副作用。 | D8.5「至少一次...上游必须以 jti 去重」；jti = deliveryId；iat = created_at；重试与重排声明相同，接收方不得以 iat 拒绝。 | 不设 exp；上游 dedupe 保留期是唯一防线；HTTP 目标可被窃听。 | medium | `false` |
| 11 | ⑤ 跨组织 / 跨 issuer 越权 | 签发方 A 用 exam_key 或 subject 命中签发方 B 的考试或考生，或工作人员跨机构创建签发方/考试绑定。 | D3.1「机构锚点来自签发方行的 organization_id...禁止从令牌或请求参数读取机构标识」；D5「绑定查找永远带 issuer_id」；D5.1 两个 partial unique；D5.2 机构复合外键；D8.6「跨签发方、跨机构的结果一律不可达（空结果，不泄露存在性）」。 | issuer_key 部署内唯一，一个机构可先占别家的 key 造成可用性阻断；工作人员 bind 是信任模型；operationId 的跨考试唯一性仍可造成可用性阻断（见 ⑤ 行末 minor）。 | high | `false` |
| 12 | ⑤ 跨组织 / 跨 issuer 越权 | 持有集成管理权限的人轮换 Pull API 密钥，取得一次明文后调用 Pull 读取该签发方全部结果。 | D3.2 表「生成 / 轮换 Pull API 密钥 \| IntegrationPullKeyManage（integration.pull_key.manage），Scope.Organization」；D3.2「JIT 的两重授予、密钥材料、Pull 密钥、联邦档案供给各自使用独立权限」。 | IntegrationPullKeyManage 仍是结果数据访问权限；持有者取得一次明文即可拉取；与别的集成维护权限分离，但仍是高影响权限。 | high | `false` |
| 13 | ⑥ JIT 提权 | 签发方在 LaunchGrant 里加 enroll、role、eligibility，或只满足一重授权就试图建立 enrollment；或对未绑定考试发起启动。 | D4.1「不设任何授权类声明...role、eligibility、enroll、admission 即使出现也必须被忽略」；D6「双授权 = external_issuers.allow_jit ∧ external_exam_bindings.allow_jit_enrollment」「JIT 权限禁止来自令牌声明、签发方自述或任何默认值」「签发方只能对已映射且显式授权的考试建立报考」；D6 冲突表逐行拒绝。 | 两个开关可由同一 IntegrationJitGrantManage 持有者打开；被侵入签发方可对绑定考试无限 JIT 任意 subject；关闭授权不自动回收。 | high | `false` |
| 14 | ⑥ JIT 提权 | 考务为已开启 requireRosterAdmission 的考试签发临时票或创建联邦绑定；或该考试开启名册准入后，联邦绑定仍被创建，随后 D7.1 批准联邦恢复。 | D2.3/D2.4 拒绝临时签发与兑换；D2.5「开启命令在事务内先 findByIdForUpdate 锁考试行...没有 active 的联邦考试绑定...否则 409」；D5.2「考试绑定命令先锁考试行...创建/更新/撤销都必须在事务内先 findByIdForUpdate 锁考试行...清场之后并发创建的绑定也会在锁释放后看到 requireRosterAdmission 为真而 409」；D7.1 第 3/4 步要求考试未开启 requireRosterAdmission。 | D5.2 锁序表的「（撤销时）绑定行」与正文「创建/更新/撤销都取绑定行」措辞不一致（minor，update 写绑定行时自然持行锁）；D3.2 创建绑定未明确要求签发方 enabled（disabled 签发方的绑定是惰性的，启动/投递都会拒绝）。 | high | `false` |
| 15 | ⑦ 绑定劫持 | 考务或攻击者把外部 subject 绑到别人的档案，或把 BOUND(A) 改为 BOUND(B) 接管历史数据。 | D2.6「普通路径只允许 UNBOUND → BOUND...禁止经普通考生路径把 BOUND(A) 变成 BOUND(B)」；D5.1 两段式 `...rebind.request` → `...rebind.approve`，复核者由服务器从请求上下文解析、必须不同于请求者；请求/复核/绑定三列机构复合外键；请求与复核都必须在 to 候选上通过 IntegrationIdentityBindingBind 资源检查；复核事务「锁下重读绑定行并要求 status = active 且 candidate_profile_id 仍等于 from_candidate_profile_id」。 | D7 锁序表已拆清 D5.1 bind「签发方 → 身份绑定 → 目标档案（总是锁档案）」与 unbind「签发方 → 身份绑定（不触碰档案）」；D5.1 to 候选仍只做同机构数据校验，新的 bind 资源检查是额外门槛。 | high | `false` |
| 16 | ⑦ 绑定劫持 | E0 的 bind 命令在同一事务新建 candidate_profiles，但权限是 Scope.Candidate；持某候选权限者可创建并绑定另一个档案。 | D5.1「无账号联邦档案由独立命令 integration.candidate.provision（IntegrationFederatedCandidateProvision，Scope.Organization）创建...外部身份 bind 的目标永远是既有档案（Scope.Candidate），不再隐式新建」；D3.2 两行权限分离。 | provision 可无限创建无账号档案；Admin-only，数据污染面需运维约束。 | medium | `false` |
| 17 | ⑦ 绑定劫持 | 攻击者为某临时会话创建恢复请求；考务批准后攻击者 claim，取得该考生会话。 | D2.7 已消费票据 selector、请求行绑定 candidate/previous session、审批不接受 sessionId；第 3 步 claim 按统一锁序先锁考试行、再锁档案行、再检查会话，要求请求仍已批准未消费未过期、考试不是 canceled/archived、未开启 requireRosterAdmission、无其它未吊销会话；「票据的 expires_at 不参与这里...已消费票据在 TTL 之后仍是有效 selector」。 | 票据仍是 bearer；考务需当面核验；临时路径不触及 issuer/绑定，统一锁序中跳过这些资源。 | high | `false` |
| 18 | ⑦ 绑定劫持 | 攻击者窃取 LaunchGrant，在自己的浏览器兑换；D7 无 Cookie 路径会吊销受害者会话并签发新会话。 | D7 表「无，且该考生该场考试存在处于 in_progress / disrupted 的 attempt（无论是否还有活跃会话，例如原会话被注销、撤销或自然过期） \| 同形 401，不消费 LaunchGrant、不签发会话；恢复走 D7.1」；D7「在考 attempt 不会被静默接管（上表第二行）」；D3.1 Mode D 仅 https。 | 无在考 attempt 时被窃取仍可抢先入场，显式接受；D7.1 依赖两名工作人员。 | high | `false` |
| 19 | ⑦ 绑定劫持 | 签发方被禁用或考试绑定被撤销后，考务用已批准的 D7.1 请求在 claim 阶段生成新联邦会话；或 D7.1 approval/claim 与 D7 launch/disable 并发时锁序冲突。 | D7 跨路径锁序表「D7.1 复核（approval） 考试行 → 签发方 → 考试绑定 → 身份绑定 → 档案 → 会话」「D7.1 领取（claim） 同 approval」「D3.3 禁用签发方 签发方 → 其会话」；D7.1 第 3 步「先锁考试行，再锁签发方行、考试绑定与身份绑定，再锁档案、该会话与其余会话」；第 4 步按同一顺序重做，并要求考试未开启 requireRosterAdmission；D3.3「已批准但未领取的联邦恢复请求不会因此复活：领取事务重查签发方 enabled」。 | D5.1 to 候选只做同机构数据校验；D7.1 两名工作人员仍是运维依赖。 | high | `false` |
| 20 | ⑧ Webhook 伪造与重放 | 攻击者取得部署外部结果签名私钥，伪造 exam-result+jwt（passed=true 或分数）发给上游。 | D8.5「由 Exam 用部署的外部结果签名私钥签发」「aud = 目标签发方的 issuer_key（恰好一个）」「kid = 部署结果签名密钥的标识」；D8.5 密钥轮换与 kid；D8.4 目标只取自签发方行。 | 私钥保管只到环境变量/密钥管理，无 HSM；无 exp；HTTP 目标可窃听。 | high | `false` |
| 21 | ⑧ Webhook 伪造与重放 | 攻击者截获 Webhook 后重放，或在上游 dedupe 存储过期后重放旧 JWS。 | D8.5「上游必须以 jti 去重」「不设 exp（它是事件，不是凭据）」；D8.4 重排发送同一投递标识。 | 上游 dedupe 保留期是唯一防线；接收方不得以 iat 判断新鲜度。 | medium | `false` |
| 22 | ⑧ Webhook 伪造与重放 | 已入队的投递行在身份解绑/绑定撤销/签发方禁用/能力撤回/Webhook 地址清空后仍被 worker 发送。 | D8.4「领取查询同时重查：签发方 enabled、考试绑定 active、身份绑定 active、webhook_endpoint_url 非空、部署仍允许 integration.external_result」；D8.4「发送前复核（围栏内）...再查一次授权依据...依据已消失则...不发送。结果可见性一旦为真不会回退...因此不复查」；D8.3「绑定被撤销、身份被解绑、签发方被禁用之后...不得继续投递」。 | 发送前复核与真正 HTTP 请求之间仍有小窗口；结果可见性不复查依赖发布/评分不可逆，若未来出现撤销发布或终态重评则需重审。 | medium | `false` |
| 23 | ⑧ Webhook 伪造与重放 | 持有 IntegrationIssuerManage 的人把 webhook_endpoint_url 指向 loopback/私网/云 metadata，Exam 用其网络位置 POST 签名结果。 | D3.1「外部 Webhook 目标允许网段（默认空 = 只允许公网地址）」；D8.4「每次投送都重新解析目标并固定到本次连接...loopback、链路本地与云元数据网段一律拒绝...不跟随重定向」。 | 显式允许的私网网段仍是受信配置；IPv4-mapped/特殊地址实现细节需测试。 | medium | `false` |
| 24 | ⑨ 上游宕机隔离 | 签发方或 webhook 端点宕机、挂起；已持 Cookie 的考试不受影响，但新 federated 入场和丢 Cookie 的正常恢复依赖上游。 | D8.4「上游宕机不影响已经入场的考试...受影响的只有结果投递、以及 Mode D 的新入场与丢 Cookie 后的正常恢复（...用 D7.1 的人工通道）」；D9 场景表同义；D7.1 人工通道。 | 已有 Cookie 的会话可继续；无 Cookie 的联邦考生只能等上游恢复或走 D7.1 两名工作人员。 | medium | `false` |
| 25 | ⑨ 上游宕机隔离 | 恶意或故障 webhook 端点长时间挂起/返回大量错误，占满投递循环或连接。 | D8.4 单次超时 10 秒、有界指数退避、至多 24 次、死信、受监管进程内循环；D8.3 入队不写进评分/发布事务；D8.6 Pull 独立。 | 进程内循环共享 Node 事件循环/连接池；没有 per-issuer circuit breaker 或并发上限；DNS 解析挂起未讨论。 | medium | `false` |
| 26 | admission proofs（#645 设计产出第 12 项） | 攻击者伪造或猜测临时票据、名册凭证，或把 selector 当 proof。 | D2.2 256-bit CSPRNG + SHA-256 + 单语句 CAS；D2.4 单事务 CAS；ADR-030 D3；I3 禁止 Argon2；D2.2 撤销只写未消费票据。 | 票据泄露/响应丢失；D2.7 已消费票据恢复需考务。 | medium | `false` |
| 27 | signed launches（#645 设计产出第 12 项） | 攻击者伪造、重放或窃取 LaunchGrant，或替换签发方公钥后自签。 | D4.1 线格式与 alg/typ/iss/aud/iat/exp/jti/exam_key；D4.2 固定验证顺序与同形 401；D7 jti 唯一仲裁与 fragment 交付；D3.4 密钥分离。 | 首次使用前窃取（无在考 attempt 时）显式接受；有在考 attempt 时 401 + D7.1。 | high | `false` |
| 28 | URL leakage（#645 设计产出第 12 项） | 攻击者从 URL、Referer、日志、审计或错误响应中取得 ticket、LaunchGrant 或 session token。 | I4 禁止查询串、fragment + replaceState、禁止日志/审计/错误响应；D7 禁止 Location/日志/表外持久化；D12 红线并明确补 `req.body.token`。 | fragment 瞬时地址栏、截图、复制；HTTP LAN 的 Mode A/B/C cookie 见 ② 行。 | medium | `false` |

**主笔说明（不是评审员原文）。** 上表保留评审员给出的严重度与残余风险判断。表中 `designChangeRequired=false` 表示评审员认可现有控制；本 ADR 的「Consequences / Costs」与相应章节已显式接受这些残余风险（如启动链接在无在考 attempt 时被窃取、HTTP LAN 的 cookie 明文、上游 dedupe 保留期）。第 14、15、19 行“设计控制”列引用的条款与定稿正文一致；这三行“剩余风险”列里有三句话已被定稿正文取代，以正文为准：

- 第 14 行的 **D5.2 锁序部分**已修正（现行 D5.2 为“更新 / 撤销时绑定行（创建插入新行）”，锁序表同步）；同行的另一条残余“D3.2 创建绑定未要求签发方 `enabled`”**仍成立**，按已接受残余保留：被禁用签发方的绑定是惰性的，启动（D4.2 第 3 步）与入队（D8.3）都会拒绝。
- 第 15、19 行的“`to` 候选只做同机构数据校验”已过时：现行 D5.1 要求请求与复核两条命令都在 `to_candidate_profile_id` 上通过 `IntegrationIdentityBindingBind` 的资源检查。

**评审后补充的边界（Owner 裁决新增；未经第 9 轮评审员复核）。** 条款在正文，此处只做索引，并指出上表哪些残余因此收窄：

1. **公开入口的 Login CSRF / 会话固定**（`POST /admission-sessions/redeem`、`POST /federation/launch` 与 `POST /admission-sessions/recovery-claim`；恢复领取另需已审批的请求行与 `recovery-device` Cookie，不是单凭 bearer 凭据）：三个端点不得设 CSRF 豁免、只接受 JSON 请求体；请求携带的既有会话只被拒绝、不被静默替换；会话令牌只由服务器生成并只经 `Set-Cookie` 交付，请求带来的会话标识不被采纳。边界是同源校验现状只在生产模式启用。条款见 D7「为什么是 fragment」。
2. **`integration.candidate.provision` 的速率限制 / 配额**（第 16 行）：provision 是首轮 Admin-only 的认证命令、逐条审计，另设每路由限流（取值须容纳考前批量供给），只界定失控脚本或被劫持会话的创建速率；本 ADR **不设档案数量配额**。第 16 行“可无限创建无账号档案”因此收窄为“不设数量配额”，“Admin-only、数据污染面需运维约束”不变。条款见 D5.1「E0 的档案供给」。
3. **投递循环的按签发方并发上限**（第 25 行）：第 25 行残余里的“没有 per-issuer circuit breaker 或并发上限”，其中并发上限一项已由 D8.4 的按签发方上限取代；“没有 circuit breaker”与“DNS 解析挂起未讨论”两点不变。
4. **恢复领取与引擎路径的反向边**（第 17、19 行所涉的恢复领取）：领取先锁考试行、再经外键对在考 attempt 取 `FOR KEY SHARE`，与引擎“先 attempt 行、后考试行”互逆成环；处置是不改锁序、以 `40P01` 全局重试收敛（领取事务幂等）。第 17、19 行“设计控制”列引用的统一锁序不变。条款见 D7「锁序的两个边界」。
5. **临时档案绑定的持票核验**（第 15 行所涉的临时目标）：把账号或外部身份**首次**关联到临时档案的两条 bind 命令，以及两段式改绑把 `to` 指向临时档案时的复核，都必须出示该档案兑出的已消费票据（D2.6）；第 15 行“把外部 subject 绑到别人的档案”对临时目标因此收窄为“还须持有该档案的已消费票据”。条款见 D2.6、D5.1。

---

## #645 追溯表

**范围与状态。** 本表把 Issue #645 的 17 项必需设计产出与 21 条验收标准逐条映射到本 ADR 的章节。实现状态与落地证据见 Status（PR #1099 / #1101 / #1102）与 #1097 裁决；第 17 项与第 21 条（独立评审前不得施工）指向[独立评审记录（已归档）](../archive/audits/ADR-031-INDEPENDENT-REVIEW-RECORD.md)。原文摘要为英文条目要点，不改变 Issue 的规范含义。

**覆盖结论（2026-12-18 #1097 裁决后：21 条全部覆盖）。** 21 条验收标准的设计与权威口径由本 ADR（Mode C/D 与外部结果集成）、ADR-030（Mode A/B）与 #1097 裁决共同覆盖：Mode A 在途连续性已定界（固定 24h 账号 JWT、自然到期不作废在途 attempt 与已保存答案、受保护入口 401、重登恢复同一未交卷 attempt，受考试截止时间与既有交卷规则约束；ADR-030 2026-12-18 修订与 `apps/api/src/routes/attempts/mode-a-expiry-recovery.test.ts`）。设计产出中，第 9 项的 Mode A 部分随同一裁决覆盖（ADR-030 D3）；第 15 项由 D14 的账号/名册包络权威覆盖（Mode A 指向 #587 及 #900 / #1021 / #1035 既有容量基线；Mode B 对齐 Mode C 同级无 Argon2 包络，由 `apps/api/src/routes/roster/roster-admission-envelope.test.ts` 钉定）。第 12 项（威胁分析）由 28 行矩阵完整覆盖，第 14 项（迁移兼容）已由 PR #1099 / #1101 / #1102 落地验证。AC12 / AC14 的 Mode A 部分与设计产出第 9 / 15 项不再是未决 follow-up；实现证据见 PR #1099 / #1101 / #1102 与 #1097 的回归测试。

### Required design output（17 项）

| # | 原文摘要 | ADR-031 章节 | 如何满足 / 状态 |
| --- | --- | --- | --- |
| 1 | current identity/ownership dataflow for account candidates | Context「As-built 硬约束」第 1–3 条、D0、D10 | 账号路径的数据流与归属由 ADR-030 保持为权威；本文只补 Mode C / Mode D 的入口与同一 `CandidateActor` 汇合点。设计已覆盖（权威在 ADR-030）。 |
| 2 | exact participant/admission abstraction and minimum state | D0、D1、D10 | 四个入口产出同一 `CandidateActor`，不新增字段；本文用 SI1–SI7 与状态汇总表定义最小状态。设计已覆盖。 |
| 3 | state model for account / roster / provisional / federated launch admission | D1「状态模型汇总」、D2、D3、D6 | 准入凭据/会话/LaunchGrant/签发方/绑定的状态、转换与终态逐项冻结；Mode A/B 的模型仍归 ADR-030。设计已覆盖。 |
| 4 | external issuer trust/configuration model | D3.1、D3.2、D3.4 | 组织级白名单、服务端固定算法、指纹与轮换、禁用/重启用与审计。设计已覆盖。 |
| 5 | `ExternalIdentityBinding` semantics (or smaller equivalent) | D5.1 | 两向 active 唯一约束、两段式改绑、信任范围与 JIT 依据。设计已覆盖。 |
| 6 | `ExternalExamBinding` semantics (or smaller equivalent) | D5.2 | 按签发方+exam_key 映射考试、同签发方同考试唯一、状态与撤销语义。设计已覆盖。 |
| 7 | LaunchGrant/assertion contract, signature, expiry and replay rules | D4.1、D4.2、D7 | 线格式、验证顺序、同形 401、`jti` 唯一仲裁与会话连续性。设计已覆盖。 |
| 8 | pre-provisioned vs JIT enrollment authority and conflict behavior | D6 | E0/E1 双授权、冲突表、重考与撤回语义。设计已覆盖。 |
| 9 | session-continuity model and expiry/revocation rules | SI3、SI4、D9、D7；ADR-030 D3 | 本 ADR 冻结 Mode C/D 的三种寿命分离、自然过期 vs 显式撤销与重连/恢复矩阵。Mode B 的连续性由 ADR-030 D3 的 `ExamSessionPolicy` 承接：未绑定 attempt 的会话以兑换窗口限制新入场，已绑定未终态 attempt 的会话以 attempt 截止为连续性权威（`docs/adr/ADR-030-candidate-identity-and-answer-lease-takeover.md:485-501`）。Mode A 保持固定 24h 账号 JWT（无滑动刷新 / refresh token / 考中续期）；自然到期不作废在途 attempt 与已保存答案，受保护请求 401，重登后恢复同一未交卷 attempt（受考试截止时间与既有交卷规则约束；ADR-030 2026-12-18 修订与 `apps/api/src/routes/attempts/mode-a-expiry-recovery.test.ts`）。设计已覆盖（Mode C/D 归本 ADR；Mode A/B 归 ADR-030；#1097 裁决闭合）。 |
| 10 | binding/correction state machine | D2.6、D5.1 | 普通路径单调、特权更正的请求/复核两段式与审计。设计已覆盖。 |
| 11 | ownership rules for waiting/start/save/heartbeat/restore/submit/result | D10 | 逐操作归属规则复用唯一谓词与既有执行门。设计已覆盖。 |
| 12 | threat analysis for roster identity claims, admission proofs, signed launches and URL leakage | 「独立安全威胁分析矩阵」 | 28 行矩阵覆盖上述四类与其余类别；评审员原文与残余风险如实保留。设计已覆盖。 |
| 13 | result callback/query contract and Exam/upstream authority split | D8.1–D8.6 | 规范投影、发布门、PostgreSQL Outbox、签名 Webhook、Pull 与权威划分。设计已覆盖。 |
| 14 | migration compatibility with the existing account-candidate path | D13 | Schema 清单、契约兼容、默认部署回归与两段回退。设计已覆盖，实现待后续 PR。 |
| 15 | performance envelope/test plan for each admission mode | D14 | D14 记录本 ADR 新增的三条包络（不冻结任何性能数字）：PROVISIONAL 与 FEDERATED 含 start 时的 attempt 创建/准入；EXTERNAL_RESULT_DELIVERY 是后台循环，明确不含考生请求路径成本。Mode A 性能包络唯一权威为 #587（及 #900 / #1021 / #1035 既有容量基线），不另起独立压测；Mode B 对齐 Mode C 同级无 Argon2 包络，由 `apps/api/src/routes/roster/roster-admission-envelope.test.ts` 钉定 0 次 Argon2，不另立重型包络章节。D14 的测试计划包含账号/名册相关的**回归场景**（双主体 409/503、清场 × 临时兑换、清场 × D7 launch 等），但**不含账号/名册的性能测试**；默认部署回归（逐字段一致）由本文 **Acceptance / stop conditions 第 12 条**验收（**不是 #645 AC12，也不在 D14 测试计划内**）。设计已覆盖（新增三条 + #1097 账号/名册权威）；实现证据见 PR #1099 / #1101 / #1102 与 #1097 回归测试。 |
| 16 | relation to #678 Simple / General product profiles | Relationships、D11.1、Rejected alternatives | 准入机制与产品预设正交；三个能力经 ADR-022 通道登记，不进入默认预设。设计已覆盖。 |
| 17 | independent semantic/security review before code | [独立评审记录（已归档）](../archive/audits/ADR-031-INDEPENDENT-REVIEW-RECORD.md) | 独立语义/威胁/引用评审已完成（终轮全部通过）；施工按「Acceptance / stop conditions」在后续实现 PR 中逐条证明。设计已覆盖。 |

### Acceptance criteria（21 条）

| # | 原文摘要 | ADR-031 章节 | 如何满足 / 状态 |
| --- | --- | --- | --- |
| 1 | account / roster / provisional / federated launch are admission mechanisms, not separate exam engines | D0、D9 | 四个入口只产出会话与主体，作答/评分引擎唯一。设计已覆盖。 |
| 2 | common participant/attempt ownership abstraction without nullable-identity sprawl | I1、D0、D1 | `candidateId` 永不为 NULL，`CandidateActor` 为唯一汇合点。设计已覆盖。 |
| 3 | roster/external identity claims explicitly distinguished from admission proof/authority | D2.1、D2.2、D5 | selector 与 proof 分层；票据/LaunchGrant 是唯一证明。设计已覆盖。 |
| 4 | provisional participants have positive ownership identity, not `candidateId = NULL` semantics | D2.1 | 每次兑换创建正面档案，归属与外键不变。设计已覆盖。 |
| 5 | external systems do not need Exam internal Candidate/Exam UUIDs as durable protocol identifiers | I6、D5、D8.2 | 外部协议只用 `(issuer, subject)` / `(issuer, exam_key)`。设计已覆盖。 |
| 6 | `(issuer, externalSubject)` and `(issuer, externalExamKey)` mapping semantics explicit or deliberately replaced by a smaller equivalent | D5.1、D5.2 | 采用显式绑定（未替换为更小机制）：两向 active 唯一约束与机构复合外键。设计已覆盖。 |
| 7 | signed/verified LaunchGrant is the authority for federated entry; raw URL IDs insufficient | D4、D7 | 签名验证、`jti` 唯一、fragment 交付；URL 参数不作授权。设计已覆盖。 |
| 8 | identity and enrollment/eligibility are not accidentally collapsed | I8、D6 | 身份断言不自动等于报考资格；E0/E1 双授权。设计已覆盖。 |
| 9 | pre-provisioned and JIT enrollment policies explicitly decided | D6 | E0 与 E1 都提供、由配置选择。设计已覆盖。 |
| 10 | JIT enrollment creation, if allowed, is issuer-scoped and auditable | D6、D12 | 双授权+考试映射+`issuer:` 审计。设计已覆盖，实现待后续 PR（审计是运行期行为）。 |
| 11 | binding and privileged correction semantics explicit and auditable | D2.6、D5.1、D12 | 单调 bind、两段式改绑、事务内审计。设计已覆盖，实现待后续 PR（审计是运行期行为）。 |
| 12 | natural session/launch expiry cannot force re-login/re-launch during waiting/in-progress exam | SI3、D9；ADR-030 D3 | Mode C/D：自然过期只挡新入场，在考以 attempt 截止为连续性权威。Mode B：ADR-030 D3 的 `ExamSessionPolicy` 对已绑定未终态 attempt 的会话给出同一规则（`docs/adr/ADR-030-candidate-identity-and-answer-lease-takeover.md:485-501`）。Mode A：固定 24h 账号 JWT、无滑动刷新 / refresh token / 考中续期；自然到期不作废在途 attempt 与已保存答案，受保护请求返回 401 `AUTH_REQUIRED`，重新登录后恢复同一未交卷 attempt（受考试截止时间与既有交卷规则约束；ADR-030 2026-12-18 修订与 `apps/api/src/routes/attempts/mode-a-expiry-recovery.test.ts`）。AC12 字面“不强制重登”以 #1097 裁决口径为准：自然到期不主动注销在途 attempt 与已保存答案，但受保护入口可返回 401 并由重新登录恢复同一未交卷 attempt。设计已覆盖（Mode C/D 归本 ADR；Mode A/B 归 ADR-030 + #1097）；实现随 PR #1099 / #1101 / #1102 与 #1097 落地。 |
| 13 | explicit security revocation remains effective during an exam | SI4、D3.3、D7.1 | 撤销立即生效、不是交卷；禁用签发方事务内批量吊销。设计已覆盖，实现待后续 PR。 |
| 14 | reconnect/restore semantics defined for every admission mode | D9、D2.7、D7.1；ADR-030 D3 | Mode C/D：重连、恢复、重签与离线人工恢复逐场景定义。Mode B：ADR-030 D3 的等待期矩阵（五场景 × S0–S3）覆盖断线、清 Cookie 重扫与授权换机（`docs/adr/ADR-030-candidate-identity-and-answer-lease-takeover.md:683-691`）。Mode A：固定 24h 账号 JWT 自然到期后受保护请求 401，前端引导重新登录；重登恢复同一未交卷 attempt（受考试截止时间与既有交卷规则约束），单端/租约考试的同浏览器重登保留 `attempt-lease` 持有证明（ADR-030 2026-12-18 修订与 `apps/api/src/routes/attempts/mode-a-expiry-recovery.test.ts`）。设计已覆盖（Mode C/D 归本 ADR；Mode A/B 归 ADR-030 + #1097）；实现随 PR #1099 / #1101 / #1102 与 #1097 落地。 |
| 15 | generic account-session TTL, launch-token TTL and exam-scoped continuity are not conflated | SI3、D9 | 三种寿命互不推导。设计已覆盖。 |
| 16 | external result integration has authenticated, idempotent delivery/query semantics | D8.4、D8.5、D8.6 | 签名 JWS + `jti` 去重、Outbox 状态机、Pull 鉴权与对账。设计已覆盖，实现待后续 PR。 |
| 17 | Exam remains authoritative for score/passed/result facts; upstream for downstream consequences | I7、D8.1 | 权威划分表与禁止事项。设计已覆盖。 |
| 18 | #587 account-login performance remains a separate concern | I3、D14 | 准入包络分离、不走 Argon2。设计已覆盖。 |
| 19 | #678 Product Profile semantics remain orthogonal to admission mechanism | Relationships、D11.1、Rejected alternatives | 能力经 ADR-022 通道登记，不进入预设默认值。设计已覆盖。 |
| 20 | no second grading/Attempt/answer authority is introduced | I2 | 禁止复制作答语义、禁止来源分支。设计已覆盖。 |
| 21 | implementation is blocked until the design receives independent semantic/security review | [独立评审记录（已归档）](../archive/audits/ADR-031-INDEPENDENT-REVIEW-RECORD.md)、Status | 独立评审已完成（终轮全部通过）；Owner 已裁决 Q1–Q3，ADR 已于 2026-12-12 转 ACCEPTED，施工在实现 PR 中按 Acceptance 逐条证明。设计已覆盖。 |
