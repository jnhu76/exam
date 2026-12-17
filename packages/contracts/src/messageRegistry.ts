import type { SaveAnswerRejectReason } from "./attempt.js";

/**
 * INVARIANT: this registry is the single-locale (zh-CN) server default
 * compatibility catalog for top-level `error.message` (message contract
 * D0.5/D0.11 Zone B). It is not a localization framework: browser-visible
 * known semantics resolve through Web i18n, and locale-parameterized
 * lookup machinery has no legitimate consumer.
 */
export const errorMessages = {
  AUTH_REQUIRED: "请先登录",
  AUTH_INVALID_CREDENTIALS: "用户名或密码错误",
  PERMISSION_DENIED: "无权执行此操作",
  VALIDATION_ERROR: "请求参数无效",
  RESOURCE_NOT_FOUND: "资源不存在",
  RESOURCE_CONFLICT: "资源状态冲突",
  INVALID_CURSOR: "无效的分页游标",
  EXPORT_EXCEEDS_LIMIT: "匹配记录超过单次导出上限，请缩小查询范围",
  RATE_LIMITED: "请求过于频繁，请稍后重试",
  INTERNAL_ERROR: "服务器内部错误",
  CURRENT_PASSWORD_INVALID: "当前密码不正确",
  USER_ALREADY_EXISTS: "用户名已存在",
  ADMIN_ALREADY_EXISTS: "已存在启用的管理员",
  CANDIDATE_IDENTITY_CONFLICT: "身份信息已存在",
  CANDIDATE_FIELD_IN_USE: "已有考生，无法移除唯一身份字段",
  CANDIDATE_IDENTITY_FIELD_CONFLICT: "只能设置一个唯一身份字段",
  INVALID_STATE_TRANSITION: "当前状态不允许执行此操作",
  ATTEMPT_ALREADY_STARTED: "考试尝试已开始",
  ATTEMPT_CLOSED: "考试已结束",
  ANSWER_VERSION_CONFLICT: "答案版本冲突",
  EXAM_NOT_OPEN: "考试尚未开放",
  ATTEMPT_DEADLINE_EXCEEDED: "考试时间已到",
  DEADLINE_EXCEEDS_EXAM_CLOSE: "延长后的截止时间不能超过考试结束时间",
  EXAM_ALREADY_PUBLISHED: "考试已发布，不能重复发布",
  EXAM_NOT_DRAFT: "仅草稿状态的考试允许此操作",
  EXAM_CLOSE_NOT_ALLOWED: "考试当前状态不允许关闭",
  EXAM_ARCHIVE_NOT_ALLOWED: "考试当前状态不允许归档",
  EXAM_UNPUBLISH_NOT_ALLOWED: "已开放的考试不能撤回发布",
  EXAM_EXTEND_NOT_ALLOWED: "考试当前状态不能延长",
  EXAM_UPDATE_NOT_ALLOWED: "考试当前状态不允许修改",
  EXAM_CANCEL_NOT_ALLOWED: "考试当前状态不能取消",
  EXAM_PUBLISH_RESULTS_NOT_ALLOWED: "考试当前状态不能公布成绩",
  EXAM_CANCELED_RESULTS_UNAVAILABLE: "已取消的考试不提供成绩",
  // ADR-030 D6 + ADR-005 amendment (2026-11-29): the staff score-delivery
  // export is publication-gated on roster exams (frozen exam-row
  // controlFlags.requireRosterAdmission). This is a DELIVERY gate, not a
  // grading/read gate — the admin score list and grading surfaces stay
  // available before publication.
  EXAM_RESULTS_NOT_PUBLISHED: "成绩尚未发布，暂不能导出交付",
  ATTEMPT_SUBMIT_TOO_EARLY: "考试开始时间过短，暂时无法交卷",
  ATTEMPT_LATE_ENTRY_CLOSED: "已超过最晚进入考试时间",
  ATTEMPT_START_SUBMIT_INFEASIBLE:
    "剩余考试时间不足最短作答时长，无法开始新的考试尝试",
  ENROLLMENT_NOT_REMOVABLE: "已开始的报名不能移除",
  QUESTION_COURSE_MISMATCH: "题目不属于所选课程",
  MAX_ATTEMPTS_REACHED: "已达到最大考试次数",
  EXAM_ALREADY_PASSED: "本场考试已通过",
  IDEMPOTENCY_CONFLICT: "操作标识符与已有请求冲突",
  // ADR-030 D8 (#645): answer-lease semantics. LEASE_REVOKED is the
  // old-holder/write-denied signal (save maps it to 200 + accepted:false per
  // Q7-a in the per-entry slice); LEASE_CONFLICT is the generation/handoff
  // conflict for the authorized takeover commands.
  LEASE_REVOKED: "本次作答已在另一设备继续",
  LEASE_CONFLICT: "换机操作与当前作答状态冲突",
  INCIDENT_VERSION_CONFLICT: "事件版本冲突，请刷新后重试",
  INCIDENT_ACTION_ALREADY_LINKED: "该操作已关联到其他事件",
  CSRF_ORIGIN_REJECTED: "请求来源不被允许",
  AUTH_REGISTER_DISABLED: "当前部署未开放注册",
  LAUNCHPAD_ALREADY_INITIALIZED: "系统已完成初始化，请直接登录",
  LAUNCHPAD_INVALID_SETUP_TOKEN: "初始化令牌无效或未配置",
  PASSWORD_RESET_TARGET_ROLE_NOT_ALLOWED: "不能重置该角色用户的密码",
  INVITATION_INVALID: "邀请链接无效或已过期",
  PASSWORD_RESET_INVALID: "重置链接无效或已过期",
  AUTHZ_UNAVAILABLE: "授权服务暂不可用，请稍后重试",
  RATE_LIMIT_UNAVAILABLE: "限流服务暂不可用，请稍后重试",
  // ADR-030 D3 (2026-12-10 revision): the two dual-principal / session-ended
  // decisions the browser must be able to branch on without guessing. The
  // 401 code is selected by PRESENTED COOKIES, never by row existence.
  // ADR-031 D12: provenance-neutral copy (a provisional session is not a
  // roster session).
  ADMISSION_SESSION_ENDED: "本次会话已结束，请重新入场或联系考务",
  ACCOUNT_SESSION_ACTIVE: "当前浏览器已登录账号，请先退出账号",
  ADMISSION_SESSION_ACTIVE: "当前浏览器已有进行中的会话，请先退出当前会话",
  // ADR-031 D4.2 :1029-1030 (#645): the single opaque federated launch
  // failure. Every verification step and in-transaction refusal — replay,
  // E0/E1 rejection, concurrent loser — returns THIS code and message;
  // any distinction is an oracle. The browser renders its own i18n copy;
  // this is the zh-CN server default.
  LAUNCH_GRANT_INVALID: "启动链接无效或已过期，请回到发起系统重新进入",
  // ADR-031 D5.1 (#645): the (issuer, external_subject) pair is already
  // bound to a different candidate profile; the operator command fails
  // without disclosing the other profile.
  EXTERNAL_IDENTITY_CONFLICT: "外部身份已绑定到其他考生档案",
  // ADR-031 D8.6 :1754-1756 (#645 C5.9): every Pull authentication failure —
  // unknown issuer, disabled issuer, key mismatch, digest multi-hit —
  // returns THIS one code and message; any distinction would be an oracle.
  // The consumer is the external integrator's Pull client, not a browser.
  INTEGRATION_UNAUTHORIZED: "集成凭证无效或已停用",
} as const;

/** Union type of all valid error message codes. */
export type ErrorCode = keyof typeof errorMessages;

/**
 * Type guard that checks whether a string is a valid error code.
 * @param code - The string to check.
 * @returns `true` if the code exists in the errorMessages registry.
 */
export function isErrorCode(code: string): code is ErrorCode {
  return Object.hasOwn(errorMessages, code);
}

/**
 * Returns the server default compatibility message for the given error code
 * (message contract D0.5). Producers use this for top-level `error.message`;
 * clients must not parse it.
 * @param code - A valid error code from the errorMessages registry.
 * @returns The compatibility message string.
 */
export function getErrorMessage(code: ErrorCode): string {
  return errorMessages[code];
}

/**
 * Validation messages for candidate identity fields.
 * Includes a static configuration message and per-field label functions.
 */
export const candidateFieldValidationMessages = {
  configurationInvalid: "身份字段配置无效",
  required: (label: string) => `${label}为必填项`,
  numberRequired: (label: string) => `${label}必须为数字`,
  textRequired: (label: string) => `${label}必须为文本`,
};

/**
 * User-facing messages for each save-answer rejection reason.
 */
export const saveAnswerMessages: Record<SaveAnswerRejectReason, string> = {
  STALE_VERSION: "服务器上存在更新的答案版本",
  FUTURE_VERSION: "答案版本超前，请刷新页面后重试",
  ATTEMPT_ALREADY_SUBMITTED: "考试已提交，不能继续保存答案",
  ATTEMPT_CLOSED: "考试已结束",
  DEADLINE_EXCEEDED: "考试时间已到",
  CONFLICTING_PAYLOAD: "答案数据冲突，请刷新页面后重试",
  INVALID_ANSWER: "答案格式不符合此题要求，请检查作答内容",
  LEASE_REVOKED: "本次作答已在另一设备继续",
};

/**
 * Returns the user-facing message for a given save-answer rejection reason.
 * @param reason - The rejection reason from the save-answer protocol.
 * @returns The corresponding error message string.
 */
export function getSaveAnswerMessage(reason: SaveAnswerRejectReason): string {
  return saveAnswerMessages[reason];
}
