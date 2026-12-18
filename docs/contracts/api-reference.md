# API 参考文档

> **⚠ Canonical contract notice**
>
> This file is a **human-readable API guide**. It is **not** the canonical
> machine-readable API contract.
>
> The canonical API contract is generated from **runtime Fastify/Zod route
> schemas** and served as generated OpenAPI at `/api/docs/json`. If this
> document conflicts with generated OpenAPI or route schemas, **generated
> OpenAPI / route schemas win**.
>
> See `api-contract.md` for the full runtime-first API contract policy,
> error envelope, and ErrorCode conventions.
> **Phase realignment note**: `docs/SPEC.md` and `docs/roadmap/phase-roadmap.md` are authoritative for product phase scope. Phase 1 current product roles are Admin + Candidate only. The API reference below has been updated to reflect Phase 1 permissions. Fields like `queue`, `restrictIp` remain in response schemas as structural residue from the exam model but are not Phase 1 product paths. `controlFlags.retakePolicy` and `controlFlags.scoreStrategy` are implemented Phase 2 gate items (retake policy + score strategy). Optional multiTenant, SuperAdmin, tenant switcher, organizationSlug login, pass-to-proceed, and service tokens are Phase 4 capabilities unless explicitly re-scoped. Federated admission (Mode D launch, ADR-031 D7) and the external-result integration (issuer registration, result Webhook/Pull, ADR-031 D8) have shipped — see the 考生准入 and 外部结果集成 sections below.

## 概述

本考试平台采用 RESTful API 设计，所有端点均以 `/api` 为前缀，支持 JSON 格式请求和响应。

**Base URL**:

- 开发环境：`http://localhost:3000/api`（`pnpm dev` 直连 API）
- 生产部署：`http://<server-host>[:EXAM_PORT]/api`（经 nginx 边缘转发 `/api/**` → app:3000；3000 是容器内部端口，不对宿主机发布，#585）

**认证**: 大多数端点需要认证。认证通过 HTTP-only Cookie (`auth-token`) 实现，使用 JWT Token。

**格式要求**:

- Content-Type: `application/json`
- Cookie: `auth-token=<jwt_token>` (HTTP-only, Secure, SameSite=strict)

**通用响应结构**:

```json
{
  "id": "uuid",
  "organizationId": "uuid",
  "createdAt": "2024-01-01T00:00:00.000Z",
  "updatedAt": "2024-01-01T00:00:00.000Z"
}
```

**错误响应**:

```json
{
  "error": {
    "code": "VALIDATION_ERROR | NOT_FOUND | UNAUTHORIZED | FORBIDDEN",
    "message": "错误描述"
  }
}
```

---

## 认证相关

### POST /auth/register

**权限**: 公开（注册已禁用）

> 当前部署未开放注册。该端点始终返回 `403 AUTH_REGISTER_DISABLED`。第一个 Admin 通过本地 `bootstrap:admin` 脚本创建。

**响应** (403):

```json
{
  "error": {
    "code": "AUTH_REGISTER_DISABLED",
    "message": "当前部署未开放注册",
    "requestId": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```

---

### POST /auth/login

**权限**: 公开
**速率限制**: 10 次/分钟/IP

**请求体**:

```json
{
  "username": "admin",
  "password": "admin123"
}
```

> 该示例使用的是开发 seed 账号（见 `mock-data.md`），仅存在于 dev/test 数据库。生产部署的第一个管理员来自 `bootstrap-admin`（见上文 Bootstrap 管理），不存在默认口令。

> Phase 1 登录仅接受 `username` 和 `password`。`organizationSlug` 不再接受；系统使用 internal default organization。

**响应** (200):

```json
{
  "id": "user-uuid",
  "username": "admin",
  "name": "管理员",
  "role": "Admin",
  "organizationId": "org-uuid",
  "capabilities": ["exam.view"],
  "principal": "user"
}
```

`principal` 标识会话的主体类型：登录只会建立账号会话（`user`）。

**Cookie**: 设置 `auth-token` HTTP-only Cookie；同时 clear-only 清除残留的 `admission-session` Cookie（不撤销服务端会话）。请求呈现的 `attempt-lease.<attemptId>` 与旧版裸 `attempt-lease` Cookie 在非纯 Candidate 登录（含多角色账号）或携带 `admission-session` Cookie 的登录中 clear-only 清除；有效角色集合仅含 Candidate 的纯 Candidate 账号登录（无 `admission-session`）保留它们，使单端/租约考试的同浏览器重登保留同一 attempt 的租约持有证明（ADR-030 D8 / #1097）。登录路径不写租约表、不推进租约代际。

---

### POST /auth/logout

**权限**: 可匿名调用（无 token / 无效 / 过期 token 均为幂等 204）

**请求体**: `{}`

**响应** (204): 无响应体。服务端对请求呈现的**全部**主体执行吊销：有效 `auth-token` 推进账号会话的 `auth_epoch`（幂等 CAS）；有效 `admission-session`（名册凭证会话，ADR-030 D3）写入 `revoked_at`，并在同一事务写入一条 `admission.session.revoke` 审计（操作者为该考生）。租约 Cookie 按 attempt 隔离（`attempt-lease.<attemptId>`）且为 clear-only：清除请求呈现的每一个 `attempt-lease.<attemptId>` 与旧版裸 `attempt-lease`，不推进租约代际。仅当全部服务端吊销都成功后，才一次性清除 `auth-token`、`admission-session` 和上述租约 Cookie。登出不是交卷：作答记录与已保存答案不受影响。无 token / 无效 / 过期 Cookie 为幂等 204（无可吊销主体时仍清除 Cookie）。

**响应** (503): 任一有效会话（账号 token / 准入会话）的服务端撤销写入失败（fail-closed，#1079 WP-01）。返回标准错误体（`AUTHZ_UNAVAILABLE`），**不清除任何 Cookie**、不宣称登出成功；客户端应呈现失败并允许用户重试。

```json
{
  "error": {
    "code": "AUTHZ_UNAVAILABLE",
    "message": "授权服务暂不可用，请稍后重试",
    "requestId": "req-xxxx"
  }
}
```

**Cookie**: 204 时一次性清除 `auth-token`、`admission-session`、请求呈现的全部 `attempt-lease.<attemptId>` 与旧版裸 `attempt-lease`；503 时全部保留

旧版裸 `attempt-lease` 仅用于 per-attempt 命名上线前已开始的 attempt 的读取兼容（当前代码不再写入）；除纯 Candidate（有效角色集合仅含 Candidate 且无 `admission-session`）重登保留外，登录/登出会清除，待这类 attempt 全部结束后可移除该兼容读取。

---

### GET /auth/me

**权限**: 需要认证（账号 Cookie，或准入会话的 `admission-session` Cookie；准入会话可以是名册或临时凭证会话）

**响应** (200):

```json
{
  "id": "user-uuid",
  "username": "admin",
  "name": "管理员",
  "role": "Admin",
  "organizationId": "org-uuid",
  "capabilities": ["exam.view"],
  "principal": "user"
}
```

`principal` 是客户端区分会话生命周期的**唯一**判别字段（`role` 与 `name` 对两类会话看起来相同，`capabilities` 只是授权输入）：`user` 为账号会话；`candidate_session` 为准入会话（ADR-030 D3 / ADR-031 D2.5）——`id` 为考生档案 id、`role` 恒为 `Candidate`，且无法自行重新登录。`candidate_session` 的展示名走统一投影：已绑定账号时为同机构 `users.name`；未绑定时为名册冻结快照姓名，没有快照则按档案来源显示 `名册考生` / `临时考生` / `外部考生`。`username` 是按来源合成的展示短码（`roster-<candidateProfileId 前 8 位>`、`provisional-…`、`federated-…`），只用于展示与考务控制台区分，不是入场或恢复的 selector。

---

### PATCH /auth/me/password

**权限**: 需要认证

**请求体**:

```json
{
  "currentPassword": "old-password",
  "newPassword": "new-password-123"
}
```

**响应** (200):

```json
{
  "ok": true
}
```

---

## 用户管理

### GET /users

**权限**: Admin

**查询参数**:

- `page` (可选): 页码，默认 1
- `pageSize` (可选): 每页数量，默认 20
- `role` (可选): 过滤角色

**响应** (200):

```json
{
  "items": [
    {
      "id": "user-uuid",
      "username": "admin",
      "name": "管理员",
      "role": "Admin",
      "isActive": true,
      "organizationId": "org-uuid",
      "createdAt": "2024-01-01T00:00:00.000Z",
      "updatedAt": "2024-01-01T00:00:00.000Z"
    }
  ],
  "total": 100,
  "page": 1,
  "pageSize": 20,
  "totalPages": 5
}
```

---

### POST /users

**权限**: Admin

**请求体**:

```json
{
  "username": "admin2",
  "password": "pass123",
  "name": "管理员2",
  "role": "Admin"
}
```

**响应** (201): 同 GET /users 单个用户对象

---

### POST /users/:id/reset-password

**权限**: Admin

重置考生密码。只能重置 Candidate 用户密码，不能重置 Admin 密码（Admin 密码恢复使用本地 `reset:admin-password` 脚本）。

**请求体**:

```json
{
  "newPassword": "NewCandidatePass123!"
}
```

**响应** (200):

```json
{
  "ok": true
}
```

**错误**:

- `400 PASSWORD_RESET_TARGET_ROLE_NOT_ALLOWED` — 目标用户不是 Candidate
- `404 RESOURCE_NOT_FOUND` — 用户不存在

---

## 考生管理

### GET /candidates

**权限**: Admin

**查询参数**: 同 `/users`

**响应** (200):

```json
{
  "items": [
    {
      "id": "candidate-uuid",
      "userId": "user-uuid",
      "fields": {
        "studentId": "20240001",
        "department": "计算机系",
        "grade": "2024级"
      },
      "createdAt": "2024-01-01T00:00:00.000Z",
      "updatedAt": "2024-01-01T00:00:00.000Z"
    }
  ],
  "total": 100,
  "page": 1,
  "pageSize": 20,
  "totalPages": 5
}
```

---

### POST /candidates

**权限**: Admin

**请求体**:

```json
{
  "username": "student01",
  "password": "student123",
  "name": "张三",
  "fields": {
    "studentId": "20240001",
    "department": "计算机系",
    "grade": "2024级"
  }
}
```

**响应** (201): 同 GET /candidates 单个对象

---

### POST /candidates/import

**权限**: Admin
**速率限制**: 10 次/分钟

**请求体**:

```json
{
  "rows": [
    {
      "username": "student01",
      "password": "pass123",
      "name": "张三",
      "studentId": "20240001",
      "department": "计算机系"
    },
    {
      "username": "student02",
      "password": "pass123",
      "name": "李四",
      "studentId": "20240002",
      "department": "软件工程"
    }
  ]
}
```

**响应** (200):

```json
{
  "total": 2,
  "created": 2,
  "updated": 0,
  "errors": []
}
```

---

### PATCH /candidates/:id

**权限**: Admin

**请求体**:

```json
{
  "name": "张三(改名后)",
  "isActive": true,
  "fields": {
    "department": "软件工程"
  }
}
```

**响应** (200): 同 GET /candidates 单个对象

---

### DELETE /candidates/:id

**权限**: Admin

**响应**: 204 No Content

---

## 题型字段配置

### GET /candidate-fields

**权限**: Admin

**响应** (200):

```json
{
  "items": [
    {
      "id": "field-uuid",
      "name": "studentId",
      "label": "学号",
      "fieldType": "text",
      "required": true,
      "unique": true,
      "sortOrder": 0
    },
    {
      "id": "field-uuid",
      "name": "department",
      "label": "院系",
      "fieldType": "text",
      "required": true,
      "unique": false,
      "sortOrder": 1
    }
  ]
}
```

---

### GET /candidate-fields/template

**权限**: Admin

**响应** (200):

```json
{
  "headers": ["学号", "姓名", "院系", "年级"],
  "exampleRow": "20240001,张三,计算机系,2024级"
}
```

---

### POST /candidate-fields

**权限**: Admin

**请求体**:

```json
{
  "name": "studentId",
  "label": "学号",
  "fieldType": "text",
  "required": true,
  "unique": true,
  "sortOrder": 0
}
```

**响应** (201): 同 GET /candidate-fields 单个对象

---

## 课程管理

### GET /courses

**权限**: Admin

**查询参数**: 分页

**响应** (200):

```json
{
  "items": [
    {
      "id": "course-uuid",
      "name": "高等数学",
      "code": "MATH101",
      "description": "",
      "createdAt": "2024-01-01T00:00:00.000Z",
      "updatedAt": "2024-01-01T00:00:00.000Z"
    }
  ],
  "total": 10,
  "page": 1,
  "pageSize": 20,
  "totalPages": 1
}
```

---

### POST /courses

**权限**: Admin

**请求体**:

```json
{
  "name": "线性代数",
  "code": "MATH102",
  "description": ""
}
```

**响应** (201): 同 GET /courses 单个对象

---

## 题目管理

### GET /questions

**权限**: Admin

**查询参数**:

- `page`, `pageSize`: 分页
- `courseId`: 按课程过滤
- `type`: 按类型过滤 (`single_choice`, `multiple_choice`, `fill_blank`, `true_false`, `text_response`)
- `difficulty`: 按难度过滤 (1-5)

**响应** (200):

```json
{
  "items": [
    {
      "id": "q-uuid",
      "type": "true_false",
      "content": "地球是圆的",
      "standardAnswer": true,
      "score": 10,
      "difficulty": 2,
      "tags": ["基础", "常识"],
      "courseId": "course-uuid",
      "createdAt": "2024-01-01T00:00:00.000Z",
      "updatedAt": "2024-01-01T00:00:00.000Z"
    }
  ],
  "total": 50,
  "page": 1,
  "pageSize": 20,
  "totalPages": 3
}
```

---

### GET /questions/tags

**权限**: Admin

**响应** (200): 返回当前组织内题目使用过的全部不重复标签(升序),用于题目管理页的结构化标签筛选(issue #182)。

```json
{
  "tags": ["基础", "常识", "安全"]
}
```

---

### POST /questions

**权限**: Admin

**请求体**:

```json
{
  "courseId": "course-uuid",
  "type": "single_choice",
  "content": "下列哪个是质数？",
  "options": [
    { "id": "A", "content": "2", "isCorrect": false },
    { "id": "B", "content": "3", "isCorrect": true },
    { "id": "C", "content": "4", "isCorrect": false },
    { "id": "D", "content": "5", "isCorrect": false }
  ],
  "standardAnswer": "B",
  "score": 5,
  "difficulty": 3,
  "tags": ["数学", "基础"],
  "gradingRule": {
    "multiSelectScoring": "all_correct_full",
    "fillBlankMatchMode": "exact"
  }
}
```

**tags 规范**(create / update / import 三个写路径统一):标签是去空格、非空、不含逗号的字符串。写入口会 trim、丢弃空值、按首现顺序去重;含逗号的标签直接 400 拒绝(标签以逗号分隔的 wire format 传输,含逗号无法往返)。`GET /questions?tags=` 与 `GET /questions/tags` 词表均遵循同一语法,因此所有被接受的标签都可被结构化筛选命中。

---

### POST /questions/import

**权限**: Admin
**速率限制**: 5 次/分钟

**请求体**:

```json
{
  "courseId": "course-uuid",
  "rows": [
    {
      "type": "true_false",
      "content": "2+2=4",
      "standardAnswer": true,
      "score": 10,
      "tags": "基础,数学",
      "gradingRule": {
        "fillBlankMatchMode": "keyword"
      }
    },
    {
      "type": "single_choice",
      "content": "1+1=?",
      "optionA": "1",
      "optionB": "2",
      "standardAnswer": "B",
      "score": 5
    }
  ],
  "confirm": true
}
```

**响应** (200):

```json
{
  "total": 2,
  "valid": 2,
  "warnings": 0,
  "errors": 0,
  "details": [
    {
      "row": 1,
      "status": "valid"
    },
    {
      "row": 2,
      "status": "valid"
    }
  ]
}
```

---

## 考试管理

### GET /exams

**权限**: Admin

**查询参数**: 分页

**响应** (200):

```json
{
  "items": [
    {
      "id": "exam-uuid",
      "title": "期末能力测评",
      "description": "",
      "courseId": "course-uuid",
      "status": "draft | published | open | closed | archived",
      "timingMode": "timed_window",
      "durationMinutes": 60,
      "openAt": "2024-06-01T09:00:00.000Z",
      "closeAt": "2024-06-01T11:00:00.000Z",
      "passingScore": 60,
      "totalScore": 100,
      "questionIds": ["q-uuid1", "q-uuid2"],
      "controlFlags": {
        "shuffleQuestions": false,
        "shuffleOptions": false,
        "detectTabSwitch": false,
        "disableCopyPaste": false,
        "requireQueue": false,
        "batchSize": 10,
        "batchInterval": 3,
        "restrictIp": false,
        "requireLockdown": false,
        "showResultImmediately": true
      },
      "retakePolicy": "no-retake",
      "scoreStrategy": "best",
      "maxAttempts": 1,
      "createdAt": "2024-01-01T00:00:00.000Z",
      "updatedAt": "2024-01-01T00:00:00.000Z",
      "stats": {
        "participantCount": 50,
        "completedCount": 35,
        "passedCount": 30
      }
    }
  ],
  "total": 20,
  "page": 1,
  "pageSize": 20,
  "totalPages": 1
}
```

---

### POST /exams

**权限**: Admin

**请求体**:

```json
{
  "title": "期末能力测评",
  "description": "",
  "courseId": "course-uuid",
  "durationMinutes": 60,
  "openAt": "2024-06-01T09:00:00.000Z",
  "closeAt": "2024-06-01T11:00:00.000Z",
  "passingScore": 60,
  "totalScore": 100,
  "questionIds": ["q-uuid1", "q-uuid2"],
  "controlFlags": {
    "shuffleQuestions": false,
    "shuffleOptions": false,
    "detectTabSwitch": false,
    "disableCopyPaste": false,
    "requireQueue": false,
    "batchSize": 10,
    "batchInterval": 3,
    "restrictIp": false,
    "requireLockdown": false,
    "showResultImmediately": true
  },
  "retakePolicy": "no-retake",
  "scoreStrategy": "best",
  "maxAttempts": 1,
  "interruptionTimePolicy": "strict",
  "interruptionGracePerIncidentSeconds": null,
  "interruptionGracePerAttemptSeconds": null
}
```

**中断时间补偿策略字段（ADR-013 / REC-I4-I3A）**：可选的创作字段，省略时解析为 `strict` 且两端 cap 为 `null`。

- `interruptionTimePolicy`：`strict` | `bounded_grace` | `operator_incident`，默认 `strict`。
- `interruptionGracePerIncidentSeconds`：单次中断授予上限（秒）。`strict` / `operator_incident` 必须为 `null`；`bounded_grace` 必须为正整数。
- `interruptionGracePerAttemptSeconds`：单次 attempt 聚合授予上限（秒）。同上约束，且 `perIncident <= perAttempt`。

这些是实质性创作字段，仅在考试处于 `draft` 时可变更（发布后冻结）。attempt 创建时按当时 Exam 配置冻结为不可变快照。详见 `docs/adr/ADR-013-interruption-time-compensation-policy.md`。

**响应** (201):

```json
{
  "id": "exam-uuid",
  "title": "期末能力测评"
}
```

---

### PATCH /exams/:id

**权限**: Admin / Teacher（Teacher 受课程分配范围限制）

草稿可完整编辑；已发布考试仅允许调整 `openAt` / `closeAt`（发布后控制标志与题目快照冻结）。

**响应** (200): 更新后的考试对象（`ExamSchema`；不含 `GET /exams/:id` 的 `stats` / `participants` 扩展字段）。

**响应** (409): 草稿 PATCH 将合并后的 `controlFlags.requireRosterAdmission` 由 `false` 置为 `true`，但该考试仍有可兑换的临时票据、仍活跃的临时/联邦会话、处于 `in_progress`/`disrupted` 的临时/联邦 attempt，或已批准未领取的临时/联邦恢复请求。该检查与 `POST /exams/:examId/roster-admission/enable` 使用同一实现，在同一考试行锁下以 READ COMMITTED 运行，返回同形 `RESOURCE_CONFLICT`（ADR-031 D2.5）。

---

### POST /exams/:id/publish

**权限**: Admin

**响应** (200):

```json
{
  "id": "exam-uuid",
  "status": "published",
  "publishedAt": "2024-06-01T09:00:00.000Z"
}
```

**错误** (400):

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Exam totalScore must match question scores"
  }
}
```

---

### POST /exams/:id/archive

**权限**: Admin

**响应** (200):

```json
{
  "id": "exam-uuid",
  "status": "archived"
}
```

---

### GET /exams/:id/enrollments

**权限**: Admin

**响应** (200):

```json
[
  {
    "id": "enrollment-uuid",
    "examId": "exam-uuid",
    "candidateId": "candidate-uuid",
    "candidateDisplayName": "张三",
    "candidateIdentity": "20240001",
    "status": "assigned | started | completed | failed",
    "attemptCount": 0,
    "finalScore": null,
    "finalPassed": null
  }
]
```

---

### POST /exams/:id/enrollments

**权限**: Admin

**请求体**:

```json
{
  "candidateIds": ["candidate-uuid1", "candidate-uuid2"]
}
```

**响应** (200): 同 GET /exams/:id/enrolls 数组

---

## 考生准入

### POST /exams/:examId/admission-credentials

**权限**: Admin（`exam.admission.credential.issue`，考试范围）

签发一次性准考凭证。仅 SHA-256 摘要入库；明文 `token` 只在首次签发的响应中出现一次，相同 `operationId` 的重试返回同一凭据且 `token` 为 `null`。请求体是判别联合（ADR-031 D2.3）：

- 名册形态（线格式不变）：`{ "rosterEntryId": "<uuid>", "operationId": "...", "ttlSeconds": 3600 }`
- 临时形态：`{ "kind": "provisional", "operationId": "...", "ttlSeconds": 3600 }`。仅适用于状态为 `published`/`open` 且未开启 `requireRosterAdmission` 的考试；`expiresAt` 不得晚于该考试的入场窗口；部署能力上限必须允许 `admission.provisional`。

**响应** (201): `{ "credentialId": "...", "examId": "...", "rosterEntryId": "<uuid>" | null, "expiresAt": "...", "token": "..." | null, "newlyIssued": true | false }`。临时凭据的 `rosterEntryId` 为 `null`。

**响应** (400): 请求体不是上述两种形态之一（包括显式出现且不为 `provisional` 的 `kind`）；或临时形态通过请求体校验但部署能力上限未允许 `admission.provisional`（`VALIDATION_ERROR`，`details.capability` 指出该能力）。

**响应** (404): 考试或名册行不存在、或不属于当前机构。

**响应** (409): 名册行已撤销；临时形态的考试状态、`requireRosterAdmission` 或入场时效窗口不符；相同 `operationId` 已绑定到另一场考试或另一种形态（`roster_entry_id` 是否为空；同考试同形态的重复请求按幂等重试返回既有凭据），同形冲突，不泄露既有凭据。

### DELETE /exams/:examId/admission-credentials/:credentialId

**权限**: Admin（`exam.admission.credential.revoke`，考试范围）

撤销尚未兑换的凭据，只阻止后续兑换，不影响已兑换的会话或作答。已消费或已撤销的凭据返回同形 `409 RESOURCE_CONFLICT`；已消费行不会被写入 `revoked_at`。

**响应** (200): `{ "revoked": true, "id": "credential-uuid" }`。

**响应** (404): 凭据不存在或不属于当前机构。

### GET /exams/:examId/admission-credentials

**权限**: Admin（`exam.admission.credential.revoke`，考试范围）

考务控制台的凭据读面。返回该考试的全部凭据行，不按来源过滤；`source` 由 `roster_entry_id` 在读取时派生（ADR-031 SI6），临时凭据的 `rosterEntryId` 为 `null`。任何 token 或摘要都不会出现在响应中。

**响应** (200): `[{ "credentialId": "...", "rosterEntryId": "<uuid>" | null, "source": "roster" | "provisional", "status": "issued" | "consumed" | "revoked" | "expired", "issuedAt": "...", "expiresAt": "...", "consumedAt": "..." | null, "revokedAt": "..." | null }]`。

### GET /exams/:examId/admission-sessions

**权限**: Admin（`exam.admission.session.view`，考试范围）

考务控制台的会话读面。返回该考试的全部会话行，不按来源过滤；`source` 由 `roster_entry_id` 派生，`credentialId` 是授予该会话的凭据（临时会话指向其临时凭据），`candidateShortCode` 是按来源合成的展示短码（如 `provisional-<profileId 前 8 位>`），只用于控制台单人处置区分，不是入场或恢复的 selector。任何会话 token 或摘要都不会出现在响应中。

**响应** (200): `[{ "sessionId": "...", "rosterEntryId": "<uuid>" | null, "candidateProfileId": "...", "source": "roster" | "provisional", "credentialId": "<uuid>" | null, "candidateShortCode": "...", "boundAttemptId": "<uuid>" | null, "status": "active" | "revoked" | "expired" | "ended", "issuedAt": "...", "expiresAt": "...", "revokedAt": "..." | null }]`。

### DELETE /exams/:examId/admission-sessions/:sessionId

**权限**: Admin（`exam.admission.session.revoke`，考试范围）

撤销当前应答授权（不是交卷）。已撤销的会话返回同形 `409 RESOURCE_CONFLICT`。

**响应** (200): `{ "revoked": true, "id": "session-uuid" }`。

**响应** (404): 会话不存在或不属于当前考试/机构。

### POST /admission-sessions/redeem

**权限**: 可匿名调用（一次性准考凭证即证明；禁止把凭证放入 URL/query）

**请求体**: `{ "token": "<一次性凭证>" }`（16–512 字符）

**响应** (200): `{ "redeemed": true, "examId": "exam-uuid" }`。`admission-session` 令牌只通过 HttpOnly + SameSite=Strict Cookie 下发，响应体和 URL 均不包含令牌。

兑换在准入模块内按凭据的 `roster_entry_id` 是否为空分流（ADR-031 D2.4），前台线格式与 Cookie 传输不变：

- **名册票据**：考试必须已声明 `requireRosterAdmission`，部署上限必须允许 `admission.roster`；事务内除凭据 CAS 外还对名册行加锁复核。
- **临时票据**（`rosterEntryId` 为空）：考试不得为 `canceled`/`archived`、不得声明 `requireRosterAdmission`，部署上限必须允许 `admission.provisional`；事务内在考试行锁下复核上述状态后，正向插入 `candidate_profiles(source='provisional', userId=NULL)`、收敛 enrollment、创建 `roster_entry_id` 为空的会话并写同事务审计。同一票据并发兑换恰有一个赢家。

**单浏览器单活跃会话**: 同一浏览器只保留一个 `admission-session`。请求已呈现**有效** `admission-session` 时，兑换第二场准入考试返回 `409 ADMISSION_SESSION_ACTIVE`，不消费凭证、不覆盖进行中考试的会话；需先调用 `POST /auth/logout` 结束当前会话再兑换。无效/已结束/已吊销的 Cookie 视为缺失，不阻塞新兑换。

**响应** (409): 凭证、名册、考试（含 `canceled`/`archived`、`requireRosterAdmission` 不符）、部署能力不可用时统一返回 `RESOURCE_CONFLICT`（同形，不区分具体原因）；有效账号会话返回 `ACCOUNT_SESSION_ACTIVE`；已有有效准入会话返回 `ADMISSION_SESSION_ACTIVE`。

**响应** (503): `AUTHZ_UNAVAILABLE`（账号或准入会话状态无法判定时 fail-closed）。

### POST /admission-sessions/recovery-request

**权限**: 可匿名调用（selector 不是 bearer；响应同形，不构成存在性 oracle）

恢复选择器是判别联合（ADR-031 D2.7）：

- 名册形态：`{ "examId": "<uuid>", "registrationKey": "<名册注册键>" }`，仅在考试开启 `requireRosterAdmission` 时可用。
- 临时形态：`{ "examId": "<uuid>", "token": "<已消费的临时票据>" }`。票据只作为 selector，**不再作为入场 proof**；票据自身的 `expires_at` 不参与（过期只阻止兑换）。服务器按摘要找到**已消费**且属于该考试的临时票据，取该票据创建的最近会话（含重签后的会话），把请求行绑定到 `candidateProfileId` + `previousSessionId` 且 `rosterEntryId` 为 `null`。临时形态**不要求**考试开启 `requireRosterAdmission`（该标志由审批/领取拒绝继续，而不是拒绝建立请求）。

**响应** (200): `{ "requestId": "<uuid>", "expiresAt": "..." }`，证明由 HttpOnly `recovery-device` Cookie 交付。未知、未消费（含已撤销）、名册票据误用于临时形态、别的考试、或没有历史会话的 selector 返回**同一形状**且不落行。

**响应** (400): 请求体不是上述两种形态之一。

### POST /exams/:examId/admission-sessions/recovery-requests/:requestId/approve

**权限**: Admin（`exam.admission.session.reissue`，考试范围）

审批恢复请求。请求体**只**接受 `{ "verificationBasis": "..." }`（strict；不接受 `sessionId`，操作员不能改指会话，带 `sessionId` 返回 400 `VALIDATION_ERROR`）。审批对象是请求行已绑定的考生与会话；服务器始终复核请求未审批/未领取/未过期，随后先吊销该考生该场考试的全部未吊销会话，再写 `approvedAt`/`approvedBy`/`verificationBasis`；审计 `admission.session.reissue` 记录 `credentialKind` 与 `verificationBasis`，不含任何 token 或摘要。

按请求形态分支（ADR-031 D7 只把**临时** D2.7 复核纳入统一锁序；名册路径不在该表内）：

- **临时请求**（请求行 `rosterEntryId` 为空）：按考试行 → 档案 → 会话取锁后重判，考试不得为 `canceled`/`archived`、不得开启 `requireRosterAdmission`，且授予凭据的 `roster_entry_id` 必须为空（来源是临时票据）。事务以 READ COMMITTED 运行，使锁后重判看到并发提交。任一不满足即 409。
- **名册请求**：保持 ADR-030 D3 的 as-built 形状，不**显式**取考试行/档案/会话锁，也不做上述考试状态、flag 与来源判断；请求行重锁/CAS 与吊销（`admission_sessions` 的 UPDATE）仍在同一事务内。

**响应** (200): `{ "approved": true, "requestId": "<uuid>" }`（不返回令牌，也不 Set-Cookie 会话）。

**响应** (400): 缺少/为空的 `verificationBasis`，或出现 `sessionId` 等其他字段。

**响应** (404): 请求不存在或不属于该考试/机构。

**响应** (409): 已审批、已领取、已过期，请求行没有绑定 candidate/previous（无会话可吊销/审计），或临时请求在审批时考试已 `canceled`/`archived`、已开启 `requireRosterAdmission`、或授予凭据不是临时票据。

### POST /admission-sessions/recovery-claim

**权限**: 可匿名调用（`recovery-device` Cookie 是领取证明；令牌只经 HttpOnly Cookie 交付）

一次性消费已审批的恢复请求，签发新的准入会话。审批与领取是两个事务，因此领取**重新执行**授权判定：请求仍为已批准、未消费、未过期，`recovery-device` 摘要相符。按请求形态分支（D7 只把临时 D2.7 领取纳入统一锁序）：

- **临时请求**：在考试行 → 档案 → 会话的锁序下重判，考试不是 `canceled`/`archived`、未开启 `requireRosterAdmission`，且该考生该场考试没有其它未吊销会话（自然结束但未撤销的会话也算）；事务以 READ COMMITTED 运行，使锁后重判看到并发领取已提交的新会话。持有考试行锁时插入 `bound_attempt_id` 非空的会话，会与引擎的“attempt 行 → 考试行”反向边成环；PostgreSQL 以 `40P01` 中止其中一侧，领取事务由 `executeInTransaction` 幂等重试。
- **名册请求**：保持 ADR-030 D3 的 as-built 形状（不在 D7 表内），不显式取考试行/档案/会话锁，也不做上述临时的考试状态/flag/其它会话判断；请求的一次性消费仍由请求行 CAS 仲裁。

两种形态都复制原凭据的 `createdByCredentialId`，并绑定该考生在该场考试处于 `in_progress`/`disrupted` 的 attempt。

同一单槽约束：请求已呈现有效 `admission-session` 时返回 `409 ADMISSION_SESSION_ACTIVE`，不覆盖旧会话。

**响应** (200): `{ "reissued": true, "examId": "<uuid>" }`；新会话令牌只经 HttpOnly `admission-session` Cookie 交付，`recovery-device` 被清除。

**响应** (409): 未知、未审批、已消费、已过期、device Cookie 不符、请求行没有绑定 candidate/previous（无会话可交付），或临时请求的考试/标志/会话条件不满足；统一同形 `RESOURCE_CONFLICT`。

**响应** (503): `AUTHZ_UNAVAILABLE`（账号或准入会话状态无法判定时 fail-closed）。

### POST /federation/launch

**权限**: 可匿名调用（一次性 LaunchGrant 即准入证明；grant 只经 JSON body 传输，禁止放入 URL/query 或日志）

**请求体**: `{ "grant": "<上游签发方私钥手签的 LaunchGrant>" }`（1–8192 字符）。线格式冻结（ADR-031 D4.1）：三段 JWS，header `alg` = 签发方行登记的非对称算法（`RS256`/`ES256`）且 `typ` = `exam-launch+jwt`；claims 恰为 `iss`（= `issuer_key`）、`sub`（外部身份，1–255）、`aud`（= 部署 `FEDERATION_AUDIENCE`，精确相等）、`iat`/`exp`（`exp−iat≤300s`、`exp≤now+300s`、`iat≤now+60s`，全部按服务器时钟判定）、`jti`（16–128；`(issuer_id, jti)` 唯一是重放控制的唯一权威）、`exam_key`（1–200）。令牌上的授权类声明被忽略，展示类声明不落库、不入审计、不入日志。

**响应** (200): `{ "launched": true, "examId": "<uuid>" }`。准入会话令牌只经 HttpOnly + SameSite=Strict Cookie 下发，响应体和 URL 均不包含令牌。

兑换在单个 READ COMMITTED 事务内完成（ADR-031 D7，锁序：考试行 → 签发方行 → 考试绑定 → `launch_grants` 插入 → 身份绑定 → 考生档案）：考试行锁下复核考试状态与 `requireRosterAdmission`，随后复核签发方 `enabled` 与考试绑定 `active`，grant 行插入由唯一约束原子仲裁重放（重放即整体回滚，无任何会话副作用）；身份按 E0/JIT 规则解析——E0 = 已预供给的联邦档案 + active 身份绑定 + 报名；E1 = 签发方 `allow_jit` 与绑定 `allow_jit_enrollment` 双开时 JIT 建档（`candidate_profiles(source='federated')`）并沿唯一 `ensureAssigned` 路径收敛报名，JIT 审计 `integration.jit.provision`（actor `issuer:<issuerId>`）。入场审计为 `integration.launch.redeem`（actor `candidate:<profileId>`），与命令同事务。兑换后最新一次成功入场取代该（考生，考试）的全部未吊销会话；存在 `in_progress`/`disrupted` attempt 时绝不静默取代。

**响应** (401): 验证任一步失败（结构、typ、未知或已禁用签发方、算法、签名、aud、时钟、claims、绑定缺失）、重放、或事务内身份/会话拒绝，统一同形 `LAUNCH_GRANT_INVALID`（不消费 grant、不区分具体原因，前端只呈现「启动链接无效或已过期」）。

**响应** (409): 有效账号会话 `ACCOUNT_SESSION_ACTIVE`；已有有效准入会话但指向另一（考生，考试）`ADMISSION_SESSION_ACTIVE`（两者都不消费 grant）。

**响应** (503): `AUTHZ_UNAVAILABLE` / `RATE_LIMIT_UNAVAILABLE`（fail-closed）。

---

## 外部结果集成（签发方通道，ADR-031 D8）

Exam 是结果的唯一权威，没有入站结果接口（EXSEM-010）：结果只经 Webhook（推送）与 Pull（拉取）两条单向出站通道流出，二者输出同一个规范结果投影——`schemaVersion`（恒 `1`）、`issuer`（`issuer_key`）、`externalSubject`、`externalExamKey`、`attemptNo`（该考生在本考试的 attempt 序号）、`totalScore`、`passed`、`resultVersion`（当前恒为 `1`；未来引入结果更正时递增并以新行投递）、`completedAt`（该 attempt 阅卷完成的服务器时刻）。投影只含事实字段：无内部主键、无姓名或档案字段、无题目级结果；及格判定由 Exam 独占。

### GET /integration/results（Pull）

**认证**: `Authorization: Bearer <api key>`。每签发方一把高熵密钥，服务端只存 SHA-256 摘要（`result_api_key_digest`），明文只在签发方管理面的生成/轮换响应里返回一次；同一时刻每签发方至多一把有效密钥，轮换即替换摘要、旧密钥立即失效。摘要按部署级唯一约束保证不重复；认证按摘要解析，命中零行或多行一律同形 `401 INTEGRATION_UNAUTHORIZED`（未知、已禁用签发方、密钥不匹配、摘要多行不可区分），不泄露存在性。

**查询参数**:
- `externalExamKey`（必填）：本签发方的考试绑定键；
- `externalSubject`（可选）：按外部身份过滤；
- `completedSince`（可选，ISO 8601）：按 `completedAt` 过滤。它只是过滤器、**不是增量游标**——`manual` 发布、人工阅卷完成、迟到的绑定都会让 `completedAt` 早于"变得可见"的时刻，按它做增量拉取会漏结果；
- `limit`（可选，默认 `100`，硬上限 `500`）：超过 `500` 返回 `400 VALIDATION_ERROR`，不静默截断；
- `cursor`（可选）：键集分页续游标，按 `(completedAt, externalSubject, attemptNo)` 排序；畸形游标返回 `400 INVALID_CURSOR`。

**范围（服务器解析，不取自请求）**: 本签发方的 active 考试绑定 × 考生持有本签发方的 active 身份绑定 × 此刻对考生自己可见（与考生查分同一可见性权威——`manual` 未发布、人工阅卷未完成的结果不会流出）。不要求配置 Webhook 地址、不依赖投递行；跨签发方、跨机构的结果一律为空结果。端点不做部署能力判定：能力撤回后既有签发方与结果仍可拉取。

**响应** (200): 投影数组（即上述规范投影，逐元素九字段），`Cache-Control: no-store`；存在后续页时下一游标经 `x-next-cursor` 响应头传递（正文是裸数组，无信封）。翻页无重叠、无丢失；未追加该能力的部署不存在任何签发方，一切调用同形 401。

**读取审计**: 每次成功调用与读取同事务写一行 `integration.result.pull`（actor `issuer:<issuerId>`，target 为签发方行；metadata 含 `issuerId`、`externalExamKey`、`externalSubject`（如给出）、返回条数与是否分页，不含任何结果内容）。泄露的 API key 因此不能无痕拉取成绩。

### 结果 Webhook（推送）

投递目标只取签发方行配置的 `webhook_endpoint_url`；请求为 `POST`、`Content-Type: application/jwt`、body 是 JWS 紧凑序列化，另带 `X-Exam-Delivery-Id` 头（值等于 `jti`，仅路由提示非权威）。JWS 声明：`typ=exam-result+jwt`；`kid`=部署结果签名密钥标识；`iss`=部署 federation audience；`aud`=目标 `issuer_key`（恰一个）；`jti`=投递标识；`iat`=投递行创建时刻（入队时刻，不是投送时刻）；**无 `exp`**（结果是事件不是凭据）。签名不提供机密性——目标为 `http://` 时的明文暴露由部署者显式选择。投递为至少一次：重试与重排发送同一载荷、同一投递标识，但 ES256 签名字节不保证相同——接收方不得比较字节，也不得以 `iat` 判断新鲜度。响应映射：2xx 即送达；408/429/5xx、网络错误、超时按指数退避重试（默认基数 30s、倍率 2、上限 1h、至多 24 次）；其余 4xx 与一切 3xx 直接死信。

### 集成方义务

- 证书校验：Webhook 的 `https` 目标必须校验证书；Exam 不提供关闭校验的配置。
- JWS 验证：钉死 `alg`（与签发方登记一致的非对称算法）与 `aud`（等于自己的 `issuer_key`）；按 `kid` 在可信公钥集合里选钥——轮换窗口内同一 `kid` 集合须同时容纳新旧公钥。
- 去重与合并：按 `jti` 去重；按 `(externalSubject, attemptNo, resultVersion)` 幂等合并（同一键的新版本取代旧版本，不产生重复行）。
- 可靠同步：按固定周期调用 Pull 对 `externalExamKey` 全量对账（以同一组键幂等合并）。**只订阅 Webhook、从不调用 Pull 不构成可靠同步**：绑定在入队后被撤销重建或改绑时，Webhook 可能以新的关联键重复投递同一结果，`jti` 去重挡不住这种重复。

---

## 考生端 API

### GET /candidate/exams

**权限**: Candidate

**响应** (200):

```json
[
  {
    "id": "exam-uuid",
    "title": "期末能力测评",
    "description": "",
    "durationMinutes": 60,
    "passingScore": 60,
    "totalScore": 100,
    "openAt": "2024-06-01T09:00:00.000Z",
    "closeAt": "2024-06-01T11:00:00.000Z",
    "questionCount": 10,
    "controlFlags": {
      "detectTabSwitch": true,
      "disableCopyPaste": true
    },
    "enrolled": true,
    "currentAttempts": 0,
    "maxAttempts": 1,
    "retakePolicy": "no-retake"
  }
]
```

---

### POST /attempts/:examId/queue

**权限**: Candidate

**响应** (200):

```json
{
  "examId": "exam-uuid",
  "status": "waiting | ready",
  "position": 5,
  "waitCount": 4,
  "estimatedWaitSeconds": 20
}
```

---

### POST /attempts/:examId/start

**权限**: Candidate

**响应** (201):

```json
{
  "id": "attempt-uuid",
  "examId": "exam-uuid",
  "status": "in_progress",
  "deadlineAt": "2024-06-01T10:00:00.000Z"
}
```

---

### GET /attempts/:id

**权限**: Candidate

**响应** (200):

```json
{
  "id": "attempt-uuid",
  "examId": "exam-uuid",
  "status": "in_progress",
  "deadlineAt": "2024-06-01T10:00:00.000Z",
  "questionSnapshot": [
    {
      "originalQuestionId": "q-uuid1",
      "type": "true_false",
      "content": "地球是圆的",
      "score": 10,
      "options": null,
      "standardAnswer": true
    }
  ],
  "answers": [
    {
      "questionId": "q-uuid1",
      "answer": true,
      "version": 1,
      "clientSeq": 1,
      "clientSavedAt": "2024-06-01T09:05:00.000Z",
      "baseVersion": 0
    }
  ],
  "startedAt": "2024-06-01T09:00:00.000Z",
  "submittedAt": null
}
```

---

### POST /attempts/:attemptId/answers/:questionId

**权限**: Candidate

**请求体**:

```json
{
  "attemptId": "attempt-uuid",
  "questionId": "q-uuid1",
  "answer": true,
  "clientSeq": 2,
  "clientSavedAt": "2024-06-01T09:10:00.000Z",
  "baseVersion": 1
}
```

**接受响应** (200):

```json
{
  "accepted": true,
  "serverVersion": 2,
  "savedAt": "2024-06-01T09:10:00.123Z"
}
```

**拒绝响应** (200): 服务器以 200 + `accepted:false` 表达可恢复的业务拒绝（command result，不是 ErrorResponse）。客户端必须根据稳定的机器可读 `reason` 枚举分支处理，**不要**对 `message` 做字符串匹配——`message` 仅用于人类展示，文案可能随 i18n 调整。

```json
{
  "accepted": false,
  "reason": "STALE_VERSION",
  "message": "服务器上存在更新的答案版本",
  "serverVersion": 5,
  "savedAt": "2024-06-01T09:10:00.123Z",
  "details": {
    "serverAnswer": true
  }
}
```

**`reason` 枚举**（稳定契约，参见 `packages/contracts/src/attempt.ts` `SaveAnswerRejectReasonEnum`）：

| reason | 触发条件 | 客户端建议处理 |
| --- | --- | --- |
| `STALE_VERSION` | `baseVersion < serverVersion`（乐观并发冲突） | 以 `details.serverAnswer` 合并/覆盖本地状态；用 `serverVersion` 重试 |
| `ATTEMPT_ALREADY_SUBMITTED` | attempt 已在 `submitted` / `graded` | 停止保存，提示考试已结束，引导跳转到结果页 |
| `ATTEMPT_CLOSED` | attempt 在 `voided` 等终止状态（Phase 1 暂未持续触发） | 停止保存，提示考试已被关闭 |
| `DEADLINE_EXCEEDED` | `now > deadlineAt`（当前实现中，lazy deadline reconciliation 会先冻结 attempt，实际返回 `ATTEMPT_ALREADY_SUBMITTED`；`DEADLINE_EXCEEDED` 保留为契约枚举值但当前路径不触发） | 停止继续保存；已保存答案仍可 submit |
| `LEASE_REVOKED` | 当前会话不是该 attempt 的活动作答租约持有者（已被授权换机取代；ADR-030 D8） | 停止该卷的保存与自动重试，提示"本次作答已在另一设备继续"；不重新 POST |

**字段说明**：

- `accepted`: discriminated union 判别字段。
- `reason`: 仅在 `accepted:false` 时出现，机器可读枚举，**契约稳定**。
- `message`: 仅在 `accepted:false` 时出现，i18n 文案，**非协议字段**，禁止用于业务分支判断。
- `serverVersion`: 当前服务器持有的版本号；接受分支返回新版本，拒绝分支返回当前最新版本。
- `savedAt`: 服务器侧时间戳。
- `details.serverAnswer?`: 仅在 `STALE_VERSION` 拒绝时返回，用于客户端合并冲突状态。

> 其余受保护入口（take / restore / start-resume / submit / heartbeat / GET attempt）在旧租约或未知令牌下返回 409 + `error.code = "LEASE_REVOKED"`；终态只读面（已交卷/已评分结果）豁免租约校验。完整逐入口语义见 ADR-030 D8。

> 该响应形态由 `SaveAnswerAcceptedSchema` / `SaveAnswerRejectedSchema` (strict) 在 `packages/contracts/src/attempt.ts` 定义；route handler 在 `apps/api/src/routes/attempts.ts` 通过这两个 schema 做出口校验。schema 标记为 `.strict()`，**禁止**返回 legacy 嵌套 `conflict: { reason, serverAnswer }` 形状或其他未声明字段。

---

### POST /attempts/:attemptId/submit

**权限**: Candidate

**响应** (200):

```json
{
  "id": "attempt-uuid",
  "status": "graded",
  "score": 85,
  "passed": true,
  "submittedAt": "2024-06-01T10:05:00.000Z"
}
```

> **Deadline 行为**：`submit` 不受 deadline 限制——即使 `now > deadlineAt`，考生仍可提交已保存的答案。deadline 仅限制 `save-answer`：save 入口执行 lazy deadline reconciliation（冻结 attempt 为 deadline-submitted），之后 save 被拒绝（返回 `ATTEMPT_ALREADY_SUBMITTED`）。submit 内联完成评分（in_progress/disrupted→submitted→graded），并对 `submitted`/`graded` 幂等——若 submit 在评分前崩溃，attempt 停在 `submitted`，再次 POST submit 会重试评分并推进到 `graded`。

---

### POST /attempts/:attemptId/heartbeat

**权限**: Candidate

**响应** (200):

```json
{
  "ok": true
}
```

**错误响应** (409): 当 attempt 不在 `in_progress` 时返回 ErrorResponse，`error.code` 为 `INVALID_STATE_TRANSITION`。

> 心跳仅用于刷新 `lastActivityAt`，与 deadline 无耦合——deadline 之后的心跳仍会被接受。后台扫描任务（`HEARTBEAT_TIMEOUT_MS`，默认 60s）将长时间无活动的 `in_progress` attempt 标记为 `disrupted`。

---

### POST /attempts/:attemptId/restore

**权限**: Candidate（仅限本人 attempt）

显式恢复一个 `disrupted` 状态的 attempt。ADR-013 / REC-I4-I3A：返回冻结的恢复响应契约（命令确认 + 候选人安全补偿摘要）。该响应**不是**答题页权威状态——客户端在收到该响应后必须重新 GET `/candidate/attempts/:attemptId/take` 获取权威快照（ADR-012 / REC-I3）。

**响应** (200) — `RestoreAttemptResponse`：

```json
{
  "lifecycle": "restored",
  "compensation": {
    "policy": "strict",
    "addedSeconds": 0
  },
  "attempt": {
    "id": "attempt-uuid",
    "status": "in_progress",
    "deadlineAt": "2024-06-01T11:00:00.000Z",
    "serverNow": "2024-06-01T10:30:00.000Z"
  }
}
```

**字段说明**:

- `lifecycle`：候选人可见的生命周期结果，取值 `restored` | `already_in_progress` | `terminal`。`terminal` 表示 attempt 已处于终态（进入命令前已提交/评分，或 deadline reconciliation 在本事务中提交了 attempt）。三种结果均返回 200，terminal 不会导致错误 HTTP 状态码。
- `compensation.policy`：本次恢复遵循的中断时间补偿策略（`strict` | `bounded_grace` | `operator_incident`），来自 attempt 创建时冻结的不可变快照。
- `compensation.addedSeconds`：本次恢复授予的整秒数。`strict` 与 `operator_incident` 的候选人恢复恒为 `0`；`bounded_grace` 按四重最小值（eligible、单次上限、剩余聚合上限、closeAt 余量）计算。

**不暴露的内部字段**：候选人恢复响应刻意不暴露中断取证细节——不包含中断 episode id、detected event、调整账本行 id、`eligibleSeconds`、before/after deadline、`reasonCode` 或任何 operator/system-incident 归因。Admin 的独立 operator-time-grant API 可在授权后返回已提交的 adjustment 事实；REC-I6 系统事件模型仍是延期项。

**错误响应** (409)：仅用于真正的状态冲突（如并发提交竞争）或不可恢复的并发错误。`terminal` lifecycle outcome 不会返回 409。

> ADR-013 策略语义：默认 `strict` 恢复仅还原生命周期、授予 0 秒；服务器静默不等于应得时间。`bounded_grace` 必须在考试上显式配置且两端 cap 为正整数（`perIncident <= perAttempt`），在 attempt 创建时冻结。

### POST /admin/attempts/:attemptId/time-grants

**权限**：Admin；`attempt.time.grant`，以目标 Attempt 为 scoped resolver。

请求使用 `TimeGrantRequest`：`operationId`（UUID）、`addedSeconds`（正整数）、`reasonCode`、`reasonText` 和可选 `interruptionId`。actor、source、policy、deadline 与 `incidentId` 均为服务器字段，不能由客户端提供。

响应使用 `TimeGrantResponse`，以 `outcome` 区分 `granted`、`idempotent_replay` 与 `terminal`。前两者返回已提交的 adjustment 及 Attempt 投影；`terminal` 返回 `adjustment: null`。相同 operation ID 与相同 canonical payload 返回 `idempotent_replay`；不同 payload 返回 409 `IDEMPOTENCY_CONFLICT`。

---

## 成绩导出

### GET /exams/:id/export/scores

**权限**: Admin

**响应**: CSV 文件下载

**Content-Type**: `text/csv; charset=utf-8`
**Content-Disposition**: `attachment; filename="scores-<exam-id>-<timestamp>.csv"`

**CSV 格式**:

```csv
考生姓名,学号,院系,年级,成绩,及格状态,尝试次数,提交时间
张三,20240001,计算机系,2024级,85,及格,1,2024-06-01T10:05:00.000Z
李四,20240002,软件工程,2024级,72,不及格,2,2024-06-01T10:08:00.000Z
```

**字段说明**:

- `考生姓名`: Candidate 的 `name` 字段
- `学号/院系/年级`: 组织配置的 CandidateField 字段
- `成绩`: 最终得分（number）
- `及格状态`: "及格" 或 "不及格"
- `尝试次数`: 累计考试次数（number）
- `提交时间`: ISO 8601 格式日期时间字符串

---

## 设置

### GET /settings/branding

**权限**: 公开

**响应** (200):

```json
{
  "productName": "考试平台",
  "productSubtitle": "可靠的内网考试系统",
  "footerText": "© 2024 某某机构"
}
```

---

### GET /admin/settings/branding

**权限**: Admin

**响应** (200): 同 `GET /settings/branding`

---

### PATCH /admin/settings/branding

**权限**: Admin

**请求体**:

```json
{
  "productName": "新的考试平台",
  "productSubtitle": "更新后的副标题",
  "footerText": "© 2024 某某机构",
  "organizationDisplayName": "考试中心"
}
```

**响应** (200): 同 GET /admin/settings/branding

---

## 系统信息

### GET /system/info

**权限**: 公开

**响应** (200):

```json
{
  "version": "0.1.0",
  "uptime": 3600
}
```

---

### GET /system/public-config

**权限**: 公开

返回前端可用的非敏感运行时配置。Phase 1 为单租户运行时，`deploymentMode` 恒为 `singleTenant`。

**注意**：Phase 1 不再输出 `exposeSuperAdmin`、`tenantSwitcher`、`superAdminConsole` 或任何 multiTenant 当前功能字段。这些属于 Phase 4 platformization 能力，不是当前功能，因此完全不输出（而不是输出 `false`），避免暗示该能力存在。

**响应** (200):

```json
{
  "deploymentMode": "singleTenant",
  "features": {
    "apiReference": false
  },
  "apiReference": {
    "enabled": false,
    "uiPath": "/_dev/api-reference",
    "specPath": "/_dev/api-reference/json"
  }
}
```

`DEPLOYMENT_MODE=multiTenant` 会在启动时 fail fast（Phase 1 只支持 singleTenant）。optional multiTenant 是 Phase 4 platformization 能力，不是当前可运行模式。

---

### GET /system/health

**权限**: 需要认证

**响应** (200):

```json
{
  "cpu": 15,
  "memory": 45,
  "dbResponseMs": 12,
  "status": "healthy"
}
```

---

### GET /system/dashboard

**权限**: 需要认证

**响应** (200):

```json
{
  "totalQuestions": 150,
  "activeExams": 5,
  "totalCandidates": 80,
  "todayExams": 120,
  "recentExams": [
    {
      "id": "exam-uuid",
      "title": "期末能力测评",
      "status": "open",
      "completedCount": 25,
      "participantCount": 40
    }
  ]
}
```
