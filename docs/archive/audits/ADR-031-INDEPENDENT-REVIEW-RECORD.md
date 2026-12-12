# ADR-031 独立评审记录（#645 设计产出第 17 项的证据）

> 归档证据：`docs/archive/` 只保存历史证据，不是当前 authority。本记录随
> ADR-031 转 ACCEPTED（2026-12-12）自其文末整体迁入本目录；除指称调整（「本节」
> 改「本文」、章节引用补 ADR 名）、迁移句替换与后附两节合入前评审记录外，文字
> 未改。规范决策以
> [ADR-031](../../adr/ADR-031-provisional-and-federated-admission.md)
> 为准。

## 定稿评审（9 轮；设计稿阶段）

**事实。** 本文只承担 #645 设计产出第 17 项要求的"独立评审已完成、结论如何"这一
证据：ADR-031 的**规范决策在其 Decision 各节**，本文不是第二份设计文档，也不把
轮次/计数写成任何长期约束。ADR-031 在定稿前由**未参与撰写**的评审上下文做了三项独立工作：独立语义评审、独立安全威胁分析与引用核对（含机械引用核对）。轮次与计数按评审侧记录原样列出；每轮发现的具体文本由评审材料归档，本文不重复，只记录结论、计数与设计稿阶段的主要修订方向，避免把评审记录写成第二份设计文档。

| 轮次 | 结论 | 语义（blocking / major / minor） | 安全（blocking / major / minor） | 引用（blocking / major / minor） | 机械核对 |
| --- | --- | --- | --- | --- | --- |
| 第 1 轮 | 未通过 | 2 / 11 / 9 | 9 / 4 / 6 | 1 / 0 / 5 | 通过 |
| 第 2 轮 | 未通过 | 1 / 6 / 11 | 10 / 2 / 4 | 0 / 1 / 6 | 通过 |
| 第 3 轮 | 未通过 | 0 / 2 / 3 | 2 / 2 / 4 | 1 / 1 / 1 | 通过 |
| 第 4 轮 | 未通过 | 0 / 0 / 5 | 1 / 2 / 2 | 0 / 0 / 0 | 通过 |
| 第 5 轮 | 未通过 | 0 / 0 / 2 | 1 / 0 / 2 | 0 / 0 / 0 | 通过 |
| 第 6 轮 | 未通过 | 0 / 0 / 2 | 1 / 0 / 2 | 0 / 0 / 0 | 通过 |
| 第 7 轮 | 未通过 | 0 / 0 / 1 | 1 / 1 / 2 | 0 / 0 / 0 | 通过 |
| 第 8 轮 | 未通过 | 0 / 0 / 1 | 1 / 0 / 2 | 0 / 0 / 0 | 通过 |
| 第 9 轮 | 全部通过 | 0 / 0 / 1 | 0 / 0 / 3 | 0 / 0 / 0 | 通过 |

第 9 轮（定稿轮）的安全评审威胁分析矩阵共 **28 行**；该矩阵即 ADR-031 的「独立安全威胁分析矩阵」。

**主要修订方向（跨轮汇总，按最终 diff 归纳）。** 不把逐轮发现原文搬进 ADR，只列被评审推动、最终落进正文的设计方向：

- **准入来源与身份：** 准入凭据类型改为派生（不落判别列）；`candidateId` 永不为 NULL；E0 的档案供给拆成 `provision` + `bind` 两条命令。
- **恢复与连续性：** 临时恢复改用已消费票据作为 selector（TTL 过后仍有效）；审批与领取各自重做授权判定（考试状态、名册准入开关、签发方与绑定）；联邦离线恢复改为 `handoffCode` + 两段式人工复核。
- **信任根：** 签发方公钥/算法独立权限、`key_fingerprint`、默认立即切换与有界重叠窗口、重新启用要求密钥已轮换；Pull 密钥拆出独立权限。
- **结果集成：** 服从发布门、投影数据源冻结为 attempt + 绑定、Outbox 领取与发送双复核、`cancelled` 与重新武装、签名 JWS 带 `kid`、Pull 读取审计与对账要求。
- **锁序与并发：** 统一锁序（考试行 → 签发方 → 考试绑定 → 身份绑定 → 考生档案 → 准入会话）覆盖 launch、兑换、恢复的审批/领取、禁用、绑定/改绑、清场、投递，并补并发矩阵。
- **契约与迁移：** 三处既有响应放宽 `rosterEntryId` 与来源；`operationId` 保持部署级；恢复请求行新增字段与唯一索引；命令级谓词收紧列入 D13。

**评审员未能核实（设计稿第 1 轮·语义评审员原文）：**

- 评审开头指定的 /tmp/pr2-survey/issue645-body.md 与 /tmp/pr2-survey/issue645-comments.md 不存在（ls 失败）；我改用 `gh issue view 645 --json number,title,state,body,comments` 取得了 Issue 正文与 2 条评论（jnhu76 2026-11-25、2026-12-11），并提取到 /tmp/i645-body.md、/tmp/i645-comments.md。
- ADR-030 修订中「Owner 已确认；PR #1095 审查提出」与「2026-12-12 修订」没有仓库内证据（PR 评论/Owner 记录不在仓库），未核实；ADR-030 的 Date/Status 与 README 的 amended 标注与该修订一致。
- ADR-031 的 Q1–Q3 尚无 Owner 裁决，全文为 PROPOSED；我没有核实任何裁决。
- ES256/ECDSA 签名随机化是标准密码学性质，本轮没有在仓库中实际执行 jsonwebtoken 的 ES256 签名/验证来复现；也没有核实已安装的 jsonwebtoken 版本对 ES256 的支持。
- 按指示未运行 `pnpm verify`、任何测试、数据库、E2E 或 `pnpm lint:arch`；所有结论均来自文档与代码阅读，不是执行结果。
- 提议的 schema（external_issuers、external_identity_bindings、external_exam_bindings、launch_grants、external_result_outbox）、CHECK/FK 与迁移未在 PostgreSQL 上执行验证。
- 没有读 docs/SPEC.md、docs/architecture/authorization.md、docs/architecture/frontend.md、docs/standards/ui-system.md，也没有读 ADR-010/ADR-012/ADR-021/ADR-022 全文，只读了与 ADR-031 引用、冲突判断直接相关的章节。
- 没有核实 ADR-030 D6 第一批切片中「无账号导出/阅卷工作面」的 as-built 是否已覆盖临时考生；ADR-031 D2.8 的可行性依赖该项。

**说明。** 第 1 条是第 1 轮的临时环境状态：评审上下文随后读取了评审提取的
/tmp/i645-body.md 与 /tmp/i645-comments.md 并完成 #645 追溯表；其余条目在定稿
轮仍成立（Owner 裁决、PostgreSQL/ES256/命令未执行等）。本文是 #645 第 17 项
要求的评审证据，不是施工日志：它只保留轮次、结论、计数与跨轮修订方向；逐轮
发现的原文与逐条修复**没有**随 ADR-031、#645 或 PR 归档，只存在于评审当时的运行
记录里，需要原文时须回到该记录。
第 9 轮语义 0/0/1 与安全 0/0/3 的 minor 已在 Commit 2.2 中处置（例如 D8.6 形态
(a) 已改为按固定周期对账、D5.2 锁序已对齐）；本表保留定稿轮的计数，不回填。

**评审结论的效力。** 独立评审的通过只说明设计稿通过了本轮语义、安全与引用核对，不等于 Owner 采纳。评审完成时 ADR-031 仍为 **PROPOSED**，Q1–Q3 待 Owner 裁决；Owner 的采纳、Q1–Q3 裁决（均取默认推荐方案）与全部残余风险的接受发生在其后（2026-12-12，PR #1096 确认评论，见 ADR-031 Status）。

## PR #1096 评审（评审稿 9cde4a80 → 修订 1fb23d32）

PR #1096 合入前，未参与撰写的独立评审上下文（4 位评审员）对评审稿 `9cde4a80`
（威胁评审与 #645 追溯提交）做了增量评审：**零 blocking，8 major，8 minor**。
全部发现经 Owner 逐项裁决（2026-12-12，见 PR #1096 的评审交换与 Owner 确认评论
https://github.com/jnhu76/exam/pull/1096#issuecomment-7653167815），修订以原子
提交 `1fb23d32` 落实，随 PR #1096 合入（merge commit `54f223a7`）。

## 合入前增量评审（修订 1fb23d32 → 修正 13bd0fcc）

PR #1096 合入后、转 ACCEPTED 前，未参与撰写的独立评审上下文（4 位评审员）对
修订提交 `1fb23d32` 做了只读增量评审：**零 blocking，4 major，13 minor/trivial**
（major：两段式改绑把 `to` 指向临时档案时复核绕过 D2.6 持票核验；Login CSRF
边界漏 `/admission-sessions/recovery-claim`；R2 回退链路把"重新启动"误列为保留
路径；锁序反向边漏掉考试行 `FOR SHARE` 的两处 seam）。全部发现以修正提交
`13bd0fcc`（分支 `docs/645-adr-031-accepted`，随 ACCEPTED 提交合入）落实。

修正提交本身又经 2 位未参与撰写的评审员做只读复核（语义 + 引用）：**零 blocking、
零 major、2 minor + 1 trivial**——`recovery-claim` 的引用范围只盖到两道会话门
（`apps/api/src/routes/admissionRecovery.ts:237-270`，应为 `:271-302`）；截止
对账锁点 `packages/exam-engine/src/deadlineReconciliation.ts:405` 未给出保存
路径的调用面（`apps/api/src/routes/attempts.candidate.ts:1325`）；D2.6 全称句
与"三条命令"枚举在账号轴改绑上留有措辞歧义；D12 改绑族审计括注过宽。上述各点
连同 15 条原发现的修正一并随
ACCEPTED 提交更正；两位复核评审员确认 15 条原发现全部修复、未引入 blocking 或
major 级矛盾。

**未能核实（合入前增量评审保留口径）。** 恢复领取与引擎路径的死锁环路是静态
锁序推理，未在 PostgreSQL 上实际复现；`FOR KEY SHARE` 经外键加锁与 `40P01`
重试收敛的论证同样未经运行期验证；`/federation/launch` 没有任何 as-built 代码
可核（本 ADR 是 Design-Only）；评审未运行 `pnpm verify`、测试、数据库或 E2E。
定稿评审第 1 轮"未能核实"清单中，Owner 裁决与 ADR 状态两项已由其后的事实解决
（Q1–Q3 已裁决，ADR-031 已转 ACCEPTED），其余条目仍成立。
