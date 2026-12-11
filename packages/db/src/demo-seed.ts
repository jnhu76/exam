import { randomUUID } from "node:crypto";
import { eq, and } from "drizzle-orm";
import { parseAppMode } from "./databaseUrl.js";
import {
  executeInTransaction,
  type Database,
  type TenantContext,
} from "./types.js";
import { schema, ASSIGNABLE_ROLES } from "./schema/pg.js";
import type { AssignableRole } from "./schema/pg.js";
import { createUserRoleAssignmentRepo } from "./repository/userRoleAssignmentRepo.js";
import type {
  QuestionSnapshot,
  AnswerRecord,
  ControlFlags,
  GradingRule,
  AttemptStatus,
  EnrollmentStatus,
  ExamStatus,
  TimingMode,
  QuestionSelectionMode,
  RetakePolicy,
  ScoreStrategy,
} from "@exam/domain";

export type HashFunction = (password: string) => Promise<string>;

/**
 * Production submit+grade composition injected into {@link seedDemo} for the
 * graded demo attempts (EXSEM-008/009/010/020).
 *
 * OWNERSHIP: the seed owns only the pre-submit fabrication (an in_progress
 * attempt with protocol-shaped draft answers and a back-dated timeline).
 * Every terminal fact — frozen `submittedAnswers`, durable
 * `attempt_grading_entries`, `gradingStatus`, the terminal score projection,
 * and the enrollment projection — is written by this callback, which callers
 * bind to the same production orchestrator the API uses. That keeps demo
 * "valid data" on the single grading semantic; the seed must not fabricate
 * terminal projections beside a missing workset.
 *
 * Idempotency contract: for an already-graded attempt the production
 * orchestrator PRESERVES it as-is (no-op) — it neither re-freezes nor
 * revalidates the existing grading workset. Verifying that the preserved
 * workset matches the demo fixture spec is {@link verifyDemoSeed}'s job, not
 * the grader's.
 */
export interface DemoSeedGrader {
  /**
   * Submits (and auto-grades) one seeded attempt as of the fabricated
   * `now`. Must be idempotent for already-submitted/graded attempts (the
   * production orchestrator's already-graded branch satisfies this).
   */
  submitAndGrade(input: {
    attemptId: string;
    candidateProfileId: string;
    organizationId: string;
    now: Date;
  }): Promise<void>;
}

/** Internal slug for the default demo organization. */
const DEMO_ORG_SLUG = "default";

/** Returns a Date offset by `offsetMs` from now. */
function ts(offsetMs = 0): Date {
  return new Date(Date.now() + offsetMs);
}

/** Generates a random UUID (tag parameter is unused, kept for readability). */
function uuid(_tag: string): string {
  return randomUUID();
}

/** IDs of all entities created by the demo seed. */
export interface DemoIds {
  orgId: string;
  settingsId: string;
  users: Record<string, string>;
  candidateFields: Record<string, string>;
  courses: Record<string, string>;
  questions: Record<string, string>;
  exams: Record<string, string>;
  enrollments: Record<string, string>;
  attempts: Record<string, string>;
}

/**
 * The `ids.attempts` keys {@link seedDemo} must deliver in terminal `graded`
 * state (EXSEM-020). Single authority for graded-fixture identity: the seed
 * creates exactly these six through {@link seedGradedAttempt} and
 * `verifyDemoSeed` requires each of them to exist AND be graded before its
 * deeper consistency checks — so a seed run that never reached the grading
 * seam cannot pass verification vacuously.
 */
export const DEMO_GRADED_ATTEMPT_KEYS = [
  "open-c4-graded",
  "closed-c1-attempt1",
  "closed-c1-attempt2",
  "closed-c2-graded",
  "closed-c3-graded",
  "closed-c4-graded",
] as const;

/** Returns default control flags with all restrictions disabled. */
function makeDefaultControlFlags(): ControlFlags {
  return {
    shuffleQuestions: false,
    shuffleOptions: false,
    detectTabSwitch: false,
    disableCopyPaste: false,
    requireQueue: false,
    requireRosterAdmission: false,
    requireSingleActiveDevice: false,
    batchSize: 1,
    batchInterval: 60,
    restrictIp: false,
    requireLockdown: false,
    showResultImmediately: true,
  };
}

/** Returns a grading rule with sensible defaults, merged with optional overrides. */
function makeGradingRule(overrides: Partial<GradingRule> = {}): GradingRule {
  return {
    multiSelectScoring: "all_correct_full",
    fillBlankMatchMode: "exact",
    fillBlankCaseSensitive: false,
    ...overrides,
  };
}

/**
 * Seeds a full demo dataset: organization, settings, candidate fields, users,
 * candidate profiles, courses, questions, exams, enrollments, and attempts.
 *
 * Complete interactive demo seed — the counterpart to `seed.ts` (which creates
 * authentication-only accounts). This seed creates organizations, users,
 * courses, questions, exams, enrollments, attempts, and organization settings
 * for a full interactive demo experience. Graded attempts are closed through
 * the injected {@link DemoSeedGrader} so they carry the same durable grading
 * truth (frozen submitted answers + per-question grading entries + terminal
 * and enrollment projections) as production-submitted attempts.
 *
 * This is a demo reset routine: it writes demo questions, exams, enrollments,
 * and attempts to a known sample state. User authority is preserved if the
 * user already has any assignment rows. It is NOT allowed in production — the
 * resolved runtime mode ({@link parseAppMode}: APP_MODE authoritative,
 * NODE_ENV the fallback).
 *
 * @param db - Database instance.
 * @param hashFn - Password hashing function.
 * @param grader - Production submit+grade composition for graded attempts.
 *   REQUIRED: the demo fixture set always includes graded attempts, so there
 *   is no legitimate no-grader seed mode (EXSEM-020 — the runtime guard below
 *   is defense for non-TS callers only).
 * @returns IDs of all seeded entities for verification.
 */
export async function seedDemo(
  db: Database,
  hashFn: HashFunction,
  grader: DemoSeedGrader,
): Promise<DemoIds> {
  // Production fail-closed guard. Mode resolution is owned by parseAppMode —
  // a NODE_ENV-only test lets a deployment whose APP_MODE says production
  // (with any other NODE_ENV) seed demo data over its real data.
  if (parseAppMode(process.env) === "production") {
    throw new Error("demo-seed is not allowed in production mode");
  }

  const now = Date.now();
  const ids: DemoIds = {
    orgId: "",
    settingsId: "",
    users: {},
    candidateFields: {},
    courses: {},
    questions: {},
    exams: {},
    enrollments: {},
    attempts: {},
  };

  // ── Organization ──────────────────────────────────────────────
  const existingOrgRows = await db
    .select()
    .from(schema.organizations)
    .where(eq(schema.organizations.slug, DEMO_ORG_SLUG));
  const existingOrg = existingOrgRows[0];

  if (existingOrg) {
    ids.orgId = existingOrg.id;
  } else {
    ids.orgId = uuid("org");
    await db.insert(schema.organizations).values({
      id: ids.orgId,
      name: "Default Organization",
      displayName: "考试中心",
      slug: DEMO_ORG_SLUG,
      createdAt: ts(),
      updatedAt: ts(),
    });
  }

  // ── OrganizationSettings ──────────────────────────────────────
  const settingsId = uuid("settings");
  await db
    .insert(schema.organizationSettings)
    .values({
      id: settingsId,
      organizationId: ids.orgId,
      productName: "考试平台",
      productSubtitle: "可靠的内网考试系统",
      footerText: "© 当前部署",
      organizationDisplayName: "考试中心",
      timezone: "Asia/Shanghai",
      createdAt: ts(),
      updatedAt: ts(),
    })
    .onConflictDoUpdate({
      target: schema.organizationSettings.organizationId,
      set: {
        productName: "考试平台",
        productSubtitle: "可靠的内网考试系统",
        footerText: "© 当前部署",
        organizationDisplayName: "考试中心",
        timezone: "Asia/Shanghai",
        updatedAt: ts(),
      },
    });
  ids.settingsId = settingsId;

  // ── CandidateFields ───────────────────────────────────────────
  const fieldDefs = [
    {
      name: "candidateNo",
      label: "编号",
      fieldType: "text" as const,
      required: true,
      unique: true,
      sortOrder: 0,
    },
    {
      name: "department",
      label: "部门",
      fieldType: "text" as const,
      required: false,
      unique: false,
      sortOrder: 1,
    },
  ];

  for (const fd of fieldDefs) {
    const existing = await db
      .select()
      .from(schema.candidateFields)
      .where(
        and(
          eq(schema.candidateFields.organizationId, ids.orgId),
          eq(schema.candidateFields.name, fd.name),
        ),
      );
    if (existing.length > 0) {
      ids.candidateFields[fd.name] = existing[0]!.id;
    } else {
      const fieldId = uuid("cf");
      ids.candidateFields[fd.name] = fieldId;
      await db.insert(schema.candidateFields).values({
        id: fieldId,
        organizationId: ids.orgId,
        ...fd,
        createdAt: ts(),
      });
    }
  }

  // ── Users ─────────────────────────────────────────────────────
  const userDefs = [
    { username: "admin", name: "管理员", role: "Admin" as const },
    { username: "candidate1", name: "考生甲", role: "Candidate" as const },
    { username: "candidate2", name: "考生乙", role: "Candidate" as const },
    { username: "candidate3", name: "考生丙", role: "Candidate" as const },
    { username: "candidate4", name: "考生丁", role: "Candidate" as const },
  ];

  const demoSeedCtx: TenantContext = {
    organizationId: ids.orgId,
    actorId: "demo-seed",
    role: "Admin",
    permissions: [],
  };
  const assignableRoleSet = new Set<string>(ASSIGNABLE_ROLES);

  for (const ud of userDefs) {
    const existing = await db
      .select()
      .from(schema.users)
      .where(
        and(
          eq(schema.users.organizationId, ids.orgId),
          eq(schema.users.username, ud.username),
        ),
      );

    if (existing.length > 0) {
      const user = existing[0]!;
      ids.users[ud.username] = user.id;
      await executeInTransaction(
        db,
        async (tx) => {
          const assignmentRepo = createUserRoleAssignmentRepo(tx);
          const assignments = await assignmentRepo.listForUser(
            demoSeedCtx,
            user.id,
          );
          if (assignments.some((a) => a.isActive)) return;
          if (assignments.length > 0) return;
          if (assignableRoleSet.has(user.role)) {
            await assignmentRepo.ensurePrimaryAssignmentWithinTransaction(
              tx,
              demoSeedCtx,
              { userId: user.id, role: user.role as AssignableRole },
            );
          }
        },
        { isolationLevel: "read committed" },
      );
    } else {
      const userId = uuid("user");
      ids.users[ud.username] = userId;
      const passwordHash = await hashFn(
        ud.role === "Candidate" ? "candidate123" : "admin123",
      );
      await executeInTransaction(
        db,
        async (tx) => {
          await tx.insert(schema.users).values({
            id: userId,
            organizationId: ids.orgId,
            username: ud.username,
            passwordHash,
            name: ud.name,
            role: ud.role,
            isActive: true,
            createdAt: ts(),
            updatedAt: ts(),
          });
          await createUserRoleAssignmentRepo(
            tx,
          ).ensurePrimaryAssignmentWithinTransaction(tx, demoSeedCtx, {
            userId,
            role: ud.role,
          });
        },
        { isolationLevel: "read committed" },
      );
    }
  }

  // ADR-017 D14: demo-seed must never leave committed state with an
  // actor holding both active Admin and active Maintainer assignments. Fail
  // loudly instead of silently producing the forbidden combination.
  const exclusionViolations =
    await createUserRoleAssignmentRepo(
      db,
    ).findAdminMaintainerExclusionViolations(demoSeedCtx);
  if (exclusionViolations.length > 0) {
    throw new Error(
      `Demo seed aborted: user ${exclusionViolations[0]!.userId} holds both active Admin and active Maintainer assignments (ADMIN_MAINTAINER_EXCLUSION).`,
    );
  }

  // ── CandidateProfiles ─────────────────────────────────────────
  const candidateFieldValues: Record<string, Record<string, unknown>> = {
    candidate1: {
      candidateNo: "CAND001",
      department: "研发部",
    },
    candidate2: {
      candidateNo: "CAND002",
      department: "运营部",
    },
    candidate3: {
      candidateNo: "CAND003",
      department: "培训部",
    },
    candidate4: {
      candidateNo: "CAND004",
      department: "服务部",
    },
  };

  for (const [username, fields] of Object.entries(candidateFieldValues)) {
    const userId = ids.users[username];
    if (!userId) continue;
    const existing = await db
      .select()
      .from(schema.candidateProfiles)
      .where(
        and(
          eq(schema.candidateProfiles.organizationId, ids.orgId),
          eq(schema.candidateProfiles.userId, userId),
        ),
      );
    if (existing.length === 0) {
      await db.insert(schema.candidateProfiles).values({
        id: uuid("cp"),
        organizationId: ids.orgId,
        userId,
        fields,
        createdAt: ts(),
        updatedAt: ts(),
      });
    }
  }

  const candidateProfileIds: Record<string, string> = {};
  for (const username of [
    "candidate1",
    "candidate2",
    "candidate3",
    "candidate4",
  ]) {
    const userId = ids.users[username];
    if (!userId) continue;
    const profile = await db
      .select()
      .from(schema.candidateProfiles)
      .where(
        and(
          eq(schema.candidateProfiles.organizationId, ids.orgId),
          eq(schema.candidateProfiles.userId, userId),
        ),
      );
    if (profile.length > 0) {
      candidateProfileIds[username] = profile[0]!.id;
    }
  }

  // ── Courses ───────────────────────────────────────────────────
  const courseDefs = [
    {
      code: "SAFETY-101",
      name: "基础安全培训",
      description: "安全规范与操作培训课程",
    },
    {
      code: "SKILL-201",
      name: "技能认证考核",
      description: "专业技能等级认证考核",
    },
    {
      code: "EMPTY-001",
      name: "空课程测试",
      description: "用于测试空状态显示",
    },
  ];

  for (const cd of courseDefs) {
    const existing = await db
      .select()
      .from(schema.courses)
      .where(
        and(
          eq(schema.courses.organizationId, ids.orgId),
          eq(schema.courses.code, cd.code),
        ),
      );
    if (existing.length > 0) {
      ids.courses[cd.code] = existing[0]!.id;
    } else {
      const courseId = uuid("course");
      ids.courses[cd.code] = courseId;
      await db.insert(schema.courses).values({
        id: courseId,
        organizationId: ids.orgId,
        name: cd.name,
        code: cd.code,
        description: cd.description,
        createdAt: ts(),
        updatedAt: ts(),
      });
    }
  }

  // ── Questions ─────────────────────────────────────────────────
  const safetyCourseId = ids.courses["SAFETY-101"]!;
  const skillCourseId = ids.courses["SKILL-201"]!;

  const questionDefs = [
    {
      tag: "safety-sc1",
      courseId: safetyCourseId,
      type: "single_choice" as const,
      content: "灭火器的正确使用步骤是？",
      options: [
        { id: "A", content: "拔销、瞄准、压把、扫射", isCorrect: true },
        { id: "B", content: "直接压把喷射", isCorrect: false },
        { id: "C", content: "摇晃后喷射", isCorrect: false },
        { id: "D", content: "倒置后喷射", isCorrect: false },
      ],
      standardAnswer: "A",
      score: 5,
      difficulty: 2,
      tags: ["safety", "equipment"],
      gradingRule: makeGradingRule(),
    },
    {
      tag: "safety-mc1",
      courseId: safetyCourseId,
      type: "multiple_choice" as const,
      content: "以下哪些属于个人防护装备？",
      options: [
        { id: "A", content: "安全帽", isCorrect: true },
        { id: "B", content: "防护手套", isCorrect: true },
        { id: "C", content: "防护眼镜", isCorrect: true },
        { id: "D", content: "手机", isCorrect: false },
      ],
      standardAnswer: ["A", "B", "C"],
      score: 8,
      difficulty: 3,
      tags: ["safety", "ppe"],
      gradingRule: makeGradingRule({ multiSelectScoring: "partial_half" }),
    },
    {
      tag: "safety-tf1",
      courseId: safetyCourseId,
      type: "true_false" as const,
      content: "发生火灾时应乘坐电梯逃生",
      options: [
        { id: "T", content: "正确", isCorrect: false },
        { id: "F", content: "错误", isCorrect: true },
      ],
      standardAnswer: false,
      score: 3,
      difficulty: 1,
      tags: ["safety", "emergency"],
      gradingRule: makeGradingRule(),
    },
    {
      tag: "safety-fb1",
      courseId: safetyCourseId,
      type: "fill_blank" as const,
      content: "安全出口标识的颜色是____色",
      options: [],
      standardAnswer: "绿|green",
      score: 5,
      difficulty: 1,
      tags: ["safety", "signs"],
      gradingRule: makeGradingRule({ fillBlankMatchMode: "keyword" }),
    },
    {
      tag: "safety-sc2",
      courseId: safetyCourseId,
      type: "single_choice" as const,
      content: "发现火灾应首先拨打哪个电话？",
      options: [
        { id: "A", content: "119", isCorrect: true },
        { id: "B", content: "120", isCorrect: false },
        { id: "C", content: "110", isCorrect: false },
        { id: "D", content: "122", isCorrect: false },
      ],
      standardAnswer: "A",
      score: 5,
      difficulty: 1,
      tags: ["safety", "emergency"],
      gradingRule: makeGradingRule(),
    },
    {
      tag: "safety-fb2",
      courseId: safetyCourseId,
      type: "fill_blank" as const,
      content: "消防通道的宽度不得低于____米",
      options: [],
      standardAnswer: "1.2",
      score: 5,
      difficulty: 3,
      tags: ["safety", "regulation"],
      gradingRule: makeGradingRule({ fillBlankMatchMode: "exact" }),
    },
    {
      tag: "skill-sc1",
      courseId: skillCourseId,
      type: "single_choice" as const,
      content: "以下哪种是正确的操作流程？",
      options: [
        { id: "A", content: "直接操作、记录、报告", isCorrect: false },
        { id: "B", content: "检查、操作、记录、报告", isCorrect: true },
        { id: "C", content: "操作、检查、报告", isCorrect: false },
        { id: "D", content: "报告、操作、记录", isCorrect: false },
      ],
      standardAnswer: "B",
      score: 5,
      difficulty: 3,
      tags: ["skill", "procedure"],
      gradingRule: makeGradingRule(),
    },
    {
      tag: "skill-mc1",
      courseId: skillCourseId,
      type: "multiple_choice" as const,
      content: "质量检查包括哪些环节？",
      options: [
        { id: "A", content: "来料检验", isCorrect: true },
        { id: "B", content: "过程检验", isCorrect: true },
        { id: "C", content: "随意抽查", isCorrect: false },
        { id: "D", content: "出厂检验", isCorrect: true },
      ],
      standardAnswer: ["A", "B", "D"],
      score: 10,
      difficulty: 4,
      tags: ["skill", "quality"],
      gradingRule: makeGradingRule({ multiSelectScoring: "partial_half" }),
    },
    {
      tag: "skill-tf1",
      courseId: skillCourseId,
      type: "true_false" as const,
      content: "操作前必须进行设备校验",
      options: [
        { id: "T", content: "正确", isCorrect: true },
        { id: "F", content: "错误", isCorrect: false },
      ],
      standardAnswer: true,
      score: 5,
      difficulty: 2,
      tags: ["skill", "equipment"],
      gradingRule: makeGradingRule(),
    },
    {
      tag: "skill-fb1",
      courseId: skillCourseId,
      type: "fill_blank" as const,
      content: "标准操作规程的缩写是____",
      options: [],
      standardAnswer: "SOP|sop",
      score: 5,
      difficulty: 2,
      tags: ["skill", "terminology"],
      gradingRule: makeGradingRule({ fillBlankMatchMode: "exact" }),
    },
  ];

  for (const qd of questionDefs) {
    const existing = await db
      .select()
      .from(schema.questions)
      .where(
        and(
          eq(schema.questions.organizationId, ids.orgId),
          eq(schema.questions.courseId, qd.courseId),
          eq(schema.questions.content, qd.content),
        ),
      );
    if (existing.length > 0) {
      ids.questions[qd.tag] = existing[0]!.id;
    } else {
      const qId = uuid("q");
      ids.questions[qd.tag] = qId;
      await db.insert(schema.questions).values({
        id: qId,
        organizationId: ids.orgId,
        courseId: qd.courseId,
        type: qd.type,
        content: qd.content,
        options: qd.options,
        standardAnswer: qd.standardAnswer,
        attachments: [],
        score: qd.score,
        difficulty: qd.difficulty,
        tags: qd.tags,
        gradingRule: qd.gradingRule,
        createdAt: ts(),
        updatedAt: ts(),
      });
    }
  }

  // ── Build Question Snapshots ──────────────────────────────────
  function qid(tag: string): string {
    const id = ids.questions[tag];
    if (!id) throw new Error(`Question tag '${tag}' not resolved`);
    return id;
  }

  async function buildSnapshot(
    questionTags: string[],
  ): Promise<QuestionSnapshot[]> {
    const snapshots: QuestionSnapshot[] = [];
    for (let i = 0; i < questionTags.length; i++) {
      const tag = questionTags[i]!;
      const rows = await db
        .select()
        .from(schema.questions)
        .where(eq(schema.questions.id, qid(tag)));
      const q = rows[0];
      // Fail loud instead of silently skipping: a missing question row would
      // otherwise produce an empty snapshot, which in turn yields an empty
      // gradingResult for graded attempts. Graded attempts MUST carry a
      // gradingResult whose length matches the seeded exam questions.
      if (!q) {
        throw new Error(
          `demo-seed: question row not found for tag '${tag}' ` +
            `(id=${qid(tag)}); cannot build a non-empty question snapshot`,
        );
      }
      snapshots.push({
        originalQuestionId: q.id,
        type: q.type as QuestionSnapshot["type"],
        content: q.content,
        contentDocument:
          (q.contentDocument as QuestionSnapshot["contentDocument"]) ?? null,
        answerMode: (q.answerMode as QuestionSnapshot["answerMode"]) ?? null,
        attachments: (q.attachments as QuestionSnapshot["attachments"]) ?? [],
        options: (
          (q.options as Array<{ id: string; content: string }>) ?? []
        ).map((o) => ({ id: o.id, content: o.content })),
        standardAnswer: q.standardAnswer,
        score: q.score,
        gradingRule: q.gradingRule as GradingRule,
        order: i,
        // demo-seed only creates objective questions; rubric is null.
        // Historical seeded snapshots predate the rubric field and are not
        // migrated — readers normalize missing to null.
        rubric: null,
      });
    }
    return snapshots;
  }

  function snapshotTotalScore(snapshots: QuestionSnapshot[]): number {
    return snapshots.reduce((sum, s) => sum + s.score, 0);
  }

  // ── Helper: upsert exam ───────────────────────────────────────
  type ExamInsert = {
    description: string;
    courseId: string;
    status: ExamStatus;
    timingMode: TimingMode;
    durationMinutes: number;
    openAt: Date;
    closeAt: Date;
    passingScore: number;
    totalScore: number;
    questionSelectionMode: QuestionSelectionMode;
    questionIds: string[];
    questionSnapshot: QuestionSnapshot[];
    controlFlags: ControlFlags;
    retakePolicy: RetakePolicy;
    scoreStrategy: ScoreStrategy;
    maxAttempts: number;
    resultPublicationMode: "immediate" | "after_grading" | "manual";
    createdAt: Date;
    updatedAt: Date;
  };

  async function upsertExam(title: string, data: ExamInsert): Promise<string> {
    const existing = await db
      .select()
      .from(schema.exams)
      .where(
        and(
          eq(schema.exams.organizationId, ids.orgId),
          eq(schema.exams.title, title),
        ),
      );
    if (existing.length > 0) {
      await db
        .update(schema.exams)
        .set({ ...data, createdAt: existing[0]!.createdAt, updatedAt: ts() })
        .where(eq(schema.exams.id, existing[0]!.id));
      return existing[0]!.id;
    }
    const id = uuid("exam");
    await db.insert(schema.exams).values({
      id,
      organizationId: ids.orgId,
      title,
      ...data,
    });
    return id;
  }

  // ── Exams ─────────────────────────────────────────────────────
  const HOUR = 3600_000;
  const DAY = 86400_000;

  const exam1Questions = [
    "safety-sc1",
    "safety-mc1",
    "safety-tf1",
    "safety-fb1",
    "safety-sc2",
    "safety-fb2",
  ];
  const exam1Snapshot = await buildSnapshot(exam1Questions);
  const exam1TotalScore = snapshotTotalScore(exam1Snapshot);
  const exam1Id = await upsertExam("安全培训考核 A", {
    description: "安全培训综合考核",
    courseId: safetyCourseId,
    status: "open",
    timingMode: "timed_window",
    durationMinutes: 30,
    openAt: ts(-1 * HOUR),
    closeAt: ts(24 * HOUR),
    passingScore: 20,
    totalScore: exam1TotalScore,
    questionSelectionMode: "manual",
    questionIds: exam1Questions.map((t) => qid(t)),
    questionSnapshot: exam1Snapshot,
    controlFlags: makeDefaultControlFlags(),
    retakePolicy: "max_attempts",
    scoreStrategy: "highest",
    maxAttempts: 2,
    resultPublicationMode: "immediate",
    createdAt: ts(-2 * DAY),
    updatedAt: ts(),
  });
  ids.exams["open"] = exam1Id;

  const exam2Questions = ["safety-sc1", "safety-tf1", "safety-sc2"];
  const exam2QIds = exam2Questions.map((t) => qid(t));
  const exam2Snapshot: QuestionSnapshot[] = await buildSnapshot(exam2Questions);
  const exam2TotalScore = snapshotTotalScore(exam2Snapshot);
  const exam2Id = await upsertExam("安全培训草稿考试", {
    description: "草稿状态测试",
    courseId: safetyCourseId,
    status: "draft",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: ts(7 * DAY),
    closeAt: ts(8 * DAY),
    passingScore: 10,
    totalScore: exam2TotalScore,
    questionSelectionMode: "manual",
    questionIds: exam2QIds,
    questionSnapshot: [],
    controlFlags: makeDefaultControlFlags(),
    retakePolicy: "unlimited",
    scoreStrategy: "latest",
    maxAttempts: 99,
    resultPublicationMode: "immediate",
    createdAt: ts(-1 * DAY),
    updatedAt: ts(),
  });
  ids.exams["draft"] = exam2Id;

  const exam3Questions = ["safety-sc1", "safety-mc1", "safety-fb1"];
  const exam3Snapshot = await buildSnapshot(exam3Questions);
  const exam3TotalScore = snapshotTotalScore(exam3Snapshot);
  const exam3Id = await upsertExam("安全培训已发布未开始", {
    description: "已发布但考试尚未开始",
    courseId: safetyCourseId,
    status: "published",
    timingMode: "timed_window",
    durationMinutes: 45,
    openAt: ts(1 * HOUR),
    closeAt: ts(3 * HOUR),
    passingScore: 12,
    totalScore: exam3TotalScore,
    questionSelectionMode: "manual",
    questionIds: exam3Questions.map((t) => qid(t)),
    questionSnapshot: exam3Snapshot,
    controlFlags: makeDefaultControlFlags(),
    retakePolicy: "max_attempts",
    scoreStrategy: "highest",
    maxAttempts: 2,
    resultPublicationMode: "immediate",
    createdAt: ts(-3 * DAY),
    updatedAt: ts(),
  });
  ids.exams["published"] = exam3Id;

  const exam4Questions = ["skill-sc1", "skill-mc1", "skill-tf1", "skill-fb1"];
  const exam4Snapshot = await buildSnapshot(exam4Questions);
  const exam4TotalScore = snapshotTotalScore(exam4Snapshot);
  const exam4Id = await upsertExam("技能认证历史考试", {
    description: "已结束的技能认证考试",
    courseId: skillCourseId,
    status: "closed",
    timingMode: "timed_window",
    durationMinutes: 90,
    openAt: ts(-7 * DAY),
    closeAt: ts(-1 * DAY),
    passingScore: 15,
    totalScore: exam4TotalScore,
    questionSelectionMode: "manual",
    questionIds: exam4Questions.map((t) => qid(t)),
    questionSnapshot: exam4Snapshot,
    controlFlags: makeDefaultControlFlags(),
    retakePolicy: "pass_then_stop",
    scoreStrategy: "highest",
    maxAttempts: 3,
    // Manual mode + unpublished so the admin "发布成绩" button is visible and
    // testable on this closed exam's detail page.
    resultPublicationMode: "manual",
    createdAt: ts(-10 * DAY),
    updatedAt: ts(-1 * DAY),
  });
  ids.exams["closed"] = exam4Id;

  // ── Enrollments ───────────────────────────────────────────────
  async function upsertEnrollment(
    examId: string,
    candidateProfileId: string,
    data: {
      status: EnrollmentStatus;
      attemptCount: number;
      finalScore?: number;
      finalPassed?: boolean;
      finalAttemptId?: string;
    },
  ): Promise<string> {
    const existing = await db
      .select()
      .from(schema.examEnrollments)
      .where(
        and(
          eq(schema.examEnrollments.organizationId, ids.orgId),
          eq(schema.examEnrollments.examId, examId),
          eq(schema.examEnrollments.candidateId, candidateProfileId),
        ),
      );
    if (existing.length > 0) {
      // EXSEM-010: terminal enrollment projections are owned by the grading
      // closure (written by the injected grader). Re-seeding only refreshes
      // pre-grade state and must never downgrade a completed/projected row.
      const row = existing[0]!;
      const hasProjection =
        row.status === "completed" ||
        row.finalScore != null ||
        row.finalAttemptId != null;
      if (!hasProjection) {
        await db
          .update(schema.examEnrollments)
          .set({ ...data, updatedAt: ts() })
          .where(eq(schema.examEnrollments.id, row.id));
      }
      return row.id;
    }
    const id = uuid("enroll");
    await db.insert(schema.examEnrollments).values({
      id,
      organizationId: ids.orgId,
      examId,
      candidateId: candidateProfileId,
      ...data,
      createdAt: ts(),
      updatedAt: ts(),
    });
    return id;
  }

  const c1 = candidateProfileIds["candidate1"] ?? "";
  const c2 = candidateProfileIds["candidate2"] ?? "";
  const c3 = candidateProfileIds["candidate3"] ?? "";
  const c4 = candidateProfileIds["candidate4"] ?? "";

  const closedC1Attempt1Answers: AnswerRecord[] = exam4Snapshot.map((q, i) => ({
    questionId: q.originalQuestionId,
    answer:
      q.type === "single_choice"
        ? "B"
        : q.type === "multiple_choice"
          ? ["A", "B", "D"]
          : q.type === "true_false"
            ? true
            : "SOP",
    version: 1,
    savedAt: ts(-6 * DAY + i * 60_000),
  }));
  const closedC1Attempt2Answers: AnswerRecord[] = exam4Snapshot.map((q, i) => ({
    questionId: q.originalQuestionId,
    answer:
      q.type === "single_choice"
        ? "A"
        : q.type === "multiple_choice"
          ? ["A", "B"]
          : q.type === "true_false"
            ? true
            : "sop",
    version: 1,
    savedAt: ts(-3 * DAY + i * 60_000),
  }));
  const closedC2Answers: AnswerRecord[] = exam4Snapshot.map((q, i) => ({
    questionId: q.originalQuestionId,
    answer:
      q.type === "single_choice"
        ? "C"
        : q.type === "multiple_choice"
          ? ["C"]
          : q.type === "true_false"
            ? false
            : "不知道",
    version: 1,
    savedAt: ts(-6 * DAY + i * 60_000),
  }));
  const closedC3Answers: AnswerRecord[] = exam4Snapshot.map((q, i) => ({
    questionId: q.originalQuestionId,
    answer:
      q.type === "single_choice"
        ? "B"
        : q.type === "multiple_choice"
          ? ["A", "B"]
          : q.type === "true_false"
            ? true
            : "xxx",
    version: 1,
    savedAt: ts(-6 * DAY + i * 60_000),
  }));
  const closedC4Answers: AnswerRecord[] = exam4Snapshot.map((q, i) => ({
    questionId: q.originalQuestionId,
    answer: q.standardAnswer,
    version: 1,
    savedAt: ts(-6 * DAY + i * 60_000),
  }));
  const enrollOpen1 = await upsertEnrollment(exam1Id, c1, {
    status: "started",
    attemptCount: 1,
  });
  ids.enrollments["open-c1"] = enrollOpen1;

  const enrollOpen2 = await upsertEnrollment(exam1Id, c2, {
    status: "assigned",
    attemptCount: 0,
  });
  ids.enrollments["open-c2"] = enrollOpen2;

  const enrollOpen3 = await upsertEnrollment(exam1Id, c3, {
    status: "started",
    attemptCount: 1,
  });
  ids.enrollments["open-c3"] = enrollOpen3;

  // EXSEM-010: enrollments that will hold graded attempts are seeded in
  // their PRE-grade state only; the grading closure (injected grader) owns
  // the terminal status, finalScore/finalPassed/finalAttemptId projection.
  const enrollOpen4 = await upsertEnrollment(exam1Id, c4, {
    status: "started",
    attemptCount: 1,
  });
  ids.enrollments["open-c4"] = enrollOpen4;

  const enrollClosed1 = await upsertEnrollment(exam4Id, c1, {
    status: "started",
    attemptCount: 2,
  });
  ids.enrollments["closed-c1"] = enrollClosed1;

  const enrollClosed2 = await upsertEnrollment(exam4Id, c2, {
    status: "started",
    attemptCount: 1,
  });
  ids.enrollments["closed-c2"] = enrollClosed2;

  const enrollClosed3 = await upsertEnrollment(exam4Id, c3, {
    status: "started",
    attemptCount: 1,
  });
  ids.enrollments["closed-c3"] = enrollClosed3;

  const enrollClosed4 = await upsertEnrollment(exam4Id, c4, {
    status: "started",
    attemptCount: 1,
  });
  ids.enrollments["closed-c4"] = enrollClosed4;

  // ── Attempts ──────────────────────────────────────────────────
  async function upsertAttempt(
    enrollmentId: string,
    candidateProfileId: string,
    examId: string,
    attemptNo: number,
    data: {
      status: AttemptStatus;
      questionSnapshot: QuestionSnapshot[];
      answers: AnswerRecord[];
      startedAt?: Date;
      deadlineAt?: Date;
      lastActivityAt?: Date;
      currentInterruptionId?: string | null;
      interruptedAt?: Date;
    },
  ): Promise<string> {
    const existing = await db
      .select()
      .from(schema.examAttempts)
      .where(
        and(
          eq(schema.examAttempts.organizationId, ids.orgId),
          eq(schema.examAttempts.enrollmentId, enrollmentId),
          eq(schema.examAttempts.attemptNo, attemptNo),
        ),
      );
    if (existing.length > 0) {
      const pointerClear =
        data.status !== "disrupted"
          ? { currentInterruptionId: null, interruptedAt: null }
          : {};
      await db
        .update(schema.examAttempts)
        .set({ ...data, ...pointerClear, updatedAt: ts() })
        .where(eq(schema.examAttempts.id, existing[0]!.id));
      return existing[0]!.id;
    }
    const id = uuid("attempt");
    await db.insert(schema.examAttempts).values({
      id,
      organizationId: ids.orgId,
      examId,
      enrollmentId,
      candidateId: candidateProfileId,
      attemptNo,
      ...data,
      createdAt: ts(),
      updatedAt: ts(),
    });
    return id;
  }

  /**
   * Seeds one graded demo attempt through the production submit+grade path
   * (EXSEM-008/009/010/020). Only the PRE-submit state is fabricated here:
   * an in_progress row with protocol-shaped draft answers and a back-dated
   * timeline. The injected grader then owns the freeze, the durable grading
   * workset, the terminal projection, and the enrollment projection — the
   * same facts a production submit produces.
   *
   * Idempotency: a previously frozen row (submitted/graded) is handed to the
   * grader unchanged — the production orchestrator's already-graded branch
   * preserves it as-is without revalidating the workset (frozen-fact
   * consistency is verifyDemoSeed's authority); a pre-submit residue row from
   * an interrupted seed run is re-synced to the spec's draft state before
   * submitting. Legacy demo rows fabricated by pre-workset seed versions
   * (graded without submittedAnswers) fail closed: re-running the seed cannot
   * rebuild frozen facts — reset the demo database.
   */
  async function seedGradedAttempt(
    enrollmentId: string,
    candidateProfileId: string,
    examId: string,
    attemptNo: number,
    spec: {
      questionSnapshot: QuestionSnapshot[];
      answers: AnswerRecord[];
      startedAt: Date;
      deadlineAt: Date;
      lastActivityAt: Date;
      /** Fabricated submit instant; must precede the effective deadline. */
      submittedAt: Date;
    },
  ): Promise<string> {
    if (!grader) {
      throw new Error(
        "demo-seed: seeding graded attempts requires a DemoSeedGrader " +
          "(the production submit+grade composition). Fabricating terminal " +
          "grading projections without the durable per-question workset is " +
          "forbidden by EXSEM-020.",
      );
    }
    const existing = await db
      .select()
      .from(schema.examAttempts)
      .where(
        and(
          eq(schema.examAttempts.organizationId, ids.orgId),
          eq(schema.examAttempts.enrollmentId, enrollmentId),
          eq(schema.examAttempts.attemptNo, attemptNo),
        ),
      );
    const row = existing[0];
    let attemptId: string;
    if (!row) {
      attemptId = uuid("attempt");
      await db.insert(schema.examAttempts).values({
        id: attemptId,
        organizationId: ids.orgId,
        examId,
        enrollmentId,
        candidateId: candidateProfileId,
        attemptNo,
        status: "in_progress",
        questionSnapshot: spec.questionSnapshot,
        answers: spec.answers,
        startedAt: spec.startedAt,
        deadlineAt: spec.deadlineAt,
        lastActivityAt: spec.lastActivityAt,
        createdAt: ts(),
        updatedAt: ts(),
      });
    } else if (row.status === "in_progress" || row.status === "disrupted") {
      attemptId = row.id;
      await db
        .update(schema.examAttempts)
        .set({
          status: "in_progress",
          questionSnapshot: spec.questionSnapshot,
          answers: spec.answers,
          startedAt: spec.startedAt,
          deadlineAt: spec.deadlineAt,
          lastActivityAt: spec.lastActivityAt,
          currentInterruptionId: null,
          interruptedAt: null,
          updatedAt: ts(),
        })
        .where(eq(schema.examAttempts.id, attemptId));
    } else if (
      row.status === "submitted" ||
      (row.status === "graded" && row.submittedAnswers != null)
    ) {
      attemptId = row.id;
    } else {
      throw new Error(
        `demo-seed: attempt ${row.id} (status=${row.status}) predates the ` +
          "grading-workset model (no frozen submittedAnswers). Re-running the " +
          "seed cannot rebuild frozen grading facts — reset the demo database " +
          "(e.g. the E2E reseed truncation) and seed again.",
      );
    }
    await grader.submitAndGrade({
      attemptId,
      candidateProfileId,
      organizationId: ids.orgId,
      now: spec.submittedAt,
    });
    return attemptId;
  }

  const openAttempt1Id = await upsertAttempt(enrollOpen1, c1, exam1Id, 1, {
    status: "in_progress",
    questionSnapshot: exam1Snapshot,
    answers: [
      {
        questionId: exam1Snapshot[0]!.originalQuestionId,
        answer: "A",
        version: 1,
        savedAt: ts(-5 * 60_000),
      },
      {
        questionId: exam1Snapshot[1]!.originalQuestionId,
        answer: ["A", "B"],
        version: 1,
        savedAt: ts(-4 * 60_000),
      },
    ],
    startedAt: ts(-10 * 60_000),
    // deadlineAt must stay in the future for the whole E2E run; the accelerated
    // deadline scanner (interval owned by the E2E runner's env projection)
    // otherwise auto-submits this attempt. exam1.closeAt is ts(24h), so ts(2h)
    // is inside the window. (The heartbeat scanner may still flip this
    // to `disrupted` since lastActivityAt is not refreshed at runtime; the
    // demo-seed-accounts E2E keeps it alive via the heartbeat/restore API.)
    deadlineAt: ts(2 * HOUR),
    // lastActivityAt must be newer than the heartbeat timeout (60_000 ms;
    // see DEFAULT_HEARTBEAT_TIMEOUT_MS in apps/api/src/plugins/heartbeat.ts).
    // Using ts(0) — i.e. "right now at seed time" — keeps this attempt in
    // `in_progress` at seed time; the E2E refreshes it before asserting.
    lastActivityAt: ts(0),
  });
  ids.attempts["open-c1-inprogress"] = openAttempt1Id;

  const disruptedEpisodeId = uuid("episode");
  const disruptedDetectedAt = ts(-8 * 60_000);
  const openAttempt3Id = await upsertAttempt(enrollOpen3, c3, exam1Id, 1, {
    status: "in_progress",
    questionSnapshot: exam1Snapshot,
    answers: [
      {
        questionId: exam1Snapshot[0]!.originalQuestionId,
        answer: "B",
        version: 1,
        savedAt: ts(-15 * 60_000),
      },
    ],
    startedAt: ts(-20 * 60_000),
    // deadlineAt must stay in the future for the whole E2E run, otherwise the
    // deadline scanner (interval owned by the E2E runner's env projection)
    // auto-submits this disrupted attempt → graded, breaking the demo-seed
    // contract (candidate3 = resumable/resume). exam1.closeAt is ts(24h), so
    // ts(2h) is inside the window and well past any suite duration.
    deadlineAt: ts(2 * HOUR),
    lastActivityAt: ts(-8 * 60_000),
  });
  ids.attempts["open-c3-disrupted"] = openAttempt3Id;

  await db.insert(schema.attemptInterruptions).values({
    id: disruptedEpisodeId,
    organizationId: ids.orgId,
    attemptId: openAttempt3Id,
    createdAt: disruptedDetectedAt,
  });
  await db.insert(schema.attemptInterruptionEvents).values({
    id: uuid("event"),
    organizationId: ids.orgId,
    attemptId: openAttempt3Id,
    interruptionId: disruptedEpisodeId,
    eventType: "detected",
    occurredAt: disruptedDetectedAt,
    observedLastActivityAt: ts(-8 * 60_000),
    detectionSource: "heartbeat_timeout",
    timeoutSeconds: 60,
    policy: "strict",
    reasonCode: "heartbeat_timeout",
    createdAt: disruptedDetectedAt,
  });
  await db
    .update(schema.examAttempts)
    .set({
      status: "disrupted",
      currentInterruptionId: disruptedEpisodeId,
      interruptedAt: disruptedDetectedAt,
      updatedAt: ts(),
    })
    .where(eq(schema.examAttempts.id, openAttempt3Id));

  const openC4Answers: AnswerRecord[] = exam1Snapshot.map((q, i) => ({
    questionId: q.originalQuestionId,
    answer:
      q.type === "single_choice"
        ? "A"
        : q.type === "multiple_choice"
          ? ["A", "B", "C"]
          : q.type === "true_false"
            ? false
            : "绿",
    version: 1,
    savedAt: ts(-25 * 60_000 + i * 60_000),
  }));
  const openAttempt4Id = await seedGradedAttempt(enrollOpen4, c4, exam1Id, 1, {
    questionSnapshot: exam1Snapshot,
    answers: openC4Answers,
    startedAt: ts(-30 * 60_000),
    deadlineAt: ts(0),
    lastActivityAt: ts(-5 * 60_000),
    submittedAt: ts(-5 * 60_000),
  });
  ids.attempts["open-c4-graded"] = openAttempt4Id;

  // closed-c1 attempt order matters: attempt1 must close before attempt2 so
  // the "highest" score strategy folds the second attempt onto the first.
  const closedAttempt1Id = await seedGradedAttempt(
    enrollClosed1,
    c1,
    exam4Id,
    1,
    {
      questionSnapshot: exam4Snapshot,
      answers: closedC1Attempt1Answers,
      startedAt: ts(-7 * DAY),
      deadlineAt: ts(-7 * DAY + 90 * 60_000),
      lastActivityAt: ts(-7 * DAY + 80 * 60_000),
      submittedAt: ts(-7 * DAY + 80 * 60_000),
    },
  );
  ids.attempts["closed-c1-attempt1"] = closedAttempt1Id;

  const closedAttempt2Id = await seedGradedAttempt(
    enrollClosed1,
    c1,
    exam4Id,
    2,
    {
      questionSnapshot: exam4Snapshot,
      answers: closedC1Attempt2Answers,
      startedAt: ts(-4 * DAY),
      deadlineAt: ts(-4 * DAY + 90 * 60_000),
      lastActivityAt: ts(-4 * DAY + 85 * 60_000),
      submittedAt: ts(-4 * DAY + 85 * 60_000),
    },
  );
  ids.attempts["closed-c1-attempt2"] = closedAttempt2Id;

  const closedAttemptC2Id = await seedGradedAttempt(
    enrollClosed2,
    c2,
    exam4Id,
    1,
    {
      questionSnapshot: exam4Snapshot,
      answers: closedC2Answers,
      startedAt: ts(-7 * DAY + 2 * HOUR),
      deadlineAt: ts(-7 * DAY + 2 * HOUR + 90 * 60_000),
      lastActivityAt: ts(-7 * DAY + 2 * HOUR + 45 * 60_000),
      submittedAt: ts(-7 * DAY + 2 * HOUR + 45 * 60_000),
    },
  );
  ids.attempts["closed-c2-graded"] = closedAttemptC2Id;

  const closedAttemptC3Id = await seedGradedAttempt(
    enrollClosed3,
    c3,
    exam4Id,
    1,
    {
      questionSnapshot: exam4Snapshot,
      answers: closedC3Answers,
      startedAt: ts(-5 * DAY),
      deadlineAt: ts(-5 * DAY + 90 * 60_000),
      lastActivityAt: ts(-5 * DAY + 70 * 60_000),
      submittedAt: ts(-5 * DAY + 70 * 60_000),
    },
  );
  ids.attempts["closed-c3-graded"] = closedAttemptC3Id;

  const closedAttemptC4Id = await seedGradedAttempt(
    enrollClosed4,
    c4,
    exam4Id,
    1,
    {
      questionSnapshot: exam4Snapshot,
      answers: closedC4Answers,
      startedAt: ts(-7 * DAY + 4 * HOUR),
      deadlineAt: ts(-7 * DAY + 4 * HOUR + 90 * 60_000),
      lastActivityAt: ts(-7 * DAY + 4 * HOUR + 60 * 60_000),
      submittedAt: ts(-7 * DAY + 4 * HOUR + 60 * 60_000),
    },
  );
  ids.attempts["closed-c4-graded"] = closedAttemptC4Id;

  return ids;
}
