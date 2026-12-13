import type { RequestContext } from "@exam/domain";
import type { CandidateStatusItem } from "@exam/contracts";
import type { Database } from "@exam/db/types";
import { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createUserRepo } from "@exam/db/repository/userRepo";
import { createAttemptRepo } from "@exam/db/repository/attemptRepo";
import { createCandidateDisplayProjector } from "./candidateDisplay.js";

type AttemptRow = Awaited<
  ReturnType<ReturnType<typeof createAttemptRepo>["listByExam"]>
>[number]["attempt"];

/**
 * Builds the per-candidate live status list for the proctor dashboard (P2C-J5).
 * Encapsulates the multi-repo aggregation so the route handler stays thin:
 * fetches enrollments → resolves candidate names → maps the latest attempt per
 * candidate → shapes each row into a CandidateStatusItem.
 */
export async function buildCandidateStatusItems(
  db: Database,
  ctx: RequestContext,
  examId: string,
): Promise<CandidateStatusItem[]> {
  const enrollmentRepo = createEnrollmentRepo(db);
  const candidateRepo = createCandidateRepo(db);
  const userRepo = createUserRepo(db);
  const attemptRepo = createAttemptRepo(db);
  const candidateDisplay = createCandidateDisplayProjector(db, ctx);

  const enrollments = (await enrollmentRepo.list(ctx)).filter(
    (e) => e.examId === examId,
  );

  const allAttempts = await attemptRepo.listByExam(ctx, examId);
  const latestAttemptByCandidate = new Map<string, AttemptRow>();
  for (const row of allAttempts) {
    const existing = latestAttemptByCandidate.get(row.attempt.candidateId);
    if (!existing || row.attempt.createdAt > existing.createdAt) {
      latestAttemptByCandidate.set(row.attempt.candidateId, row.attempt);
    }
  }

  return Promise.all(
    enrollments.map(async (enrollment) => {
      const candidate = await candidateRepo.findById(
        ctx,
        enrollment.candidateId,
      );
      const user =
        candidate && candidate.userId !== null
          ? await userRepo.findById(ctx, candidate.userId)
          : null;
      const attempt = latestAttemptByCandidate.get(enrollment.candidateId);

      return {
        candidateId: enrollment.candidateId,
        name: await candidateDisplay.nameFor(
          examId,
          enrollment.candidateId,
          user?.name,
          candidate?.source ?? "roster",
        ),
        attemptId: attempt?.id ?? null,
        status: (attempt?.status ??
          "not_started") as CandidateStatusItem["status"],
        deadlineAt: attempt?.deadlineAt?.toISOString() ?? null,
        lastActivityAt: attempt?.lastActivityAt?.toISOString() ?? null,
        misconduct: attempt?.misconduct
          ? {
              ...attempt.misconduct,
              flaggedAt: new Date(attempt.misconduct.flaggedAt).toISOString(),
            }
          : null,
      };
    }),
  );
}
