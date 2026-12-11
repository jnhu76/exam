import type { Database, TenantContext } from "@exam/db/types";
import type { RequestContext } from "@exam/domain";
import { projectCandidateDisplay } from "@exam/domain";
import { createExamRosterRepo } from "@exam/db/repository/examRosterRepo";

/**
 * Candidate display projection loader (ADR-030 D6, #645).
 *
 * The PURE priority lives in `@exam/domain` (`projectCandidateDisplay`).
 * This module is its API-side data source: it hydrates the roster snapshot
 * names for an exam ONCE per request and hands the projection to every list
 * row. Read surfaces must not re-implement `leftJoin(users)` fallbacks.
 */
export interface CandidateDisplayProjector {
  /** `accountName` comes from the caller's existing user join, when present. */
  nameFor(
    examId: string,
    candidateId: string,
    accountName?: string | null,
  ): Promise<string>;
}

export function createCandidateDisplayProjector(
  db: Database,
  ctx: TenantContext | RequestContext,
): CandidateDisplayProjector {
  const snapshotsByExam = new Map<string, Promise<Map<string, string>>>();

  function loadExamSnapshotNames(examId: string): Promise<Map<string, string>> {
    const cached = snapshotsByExam.get(examId);
    if (cached) return cached;
    const loading = createExamRosterRepo(db)
      .listByExam(ctx, examId)
      .then((entries) => {
        const names = new Map<string, string>();
        for (const entry of entries) {
          if (entry.candidateProfileId === null) continue;
          const snapshotName = entry.snapshot?.name;
          if (typeof snapshotName === "string" && snapshotName.trim() !== "") {
            names.set(entry.candidateProfileId, snapshotName);
          }
        }
        return names;
      });
    snapshotsByExam.set(examId, loading);
    return loading;
  }

  return {
    async nameFor(examId, candidateId, accountName) {
      const names = await loadExamSnapshotNames(examId);
      return projectCandidateDisplay({
        accountName: accountName ?? null,
        rosterSnapshotName: names.get(candidateId) ?? null,
      }).name;
    },
  };
}

/**
 * Audit-log actor projection: rows whose `actor_id` is
 * `candidate:<candidateId>` resolve their frozen roster snapshot name (or
 * the explicit placeholder) instead of leaking the raw namespace id.
 * Account/system actors are returned untouched.
 */
export async function resolveCandidateActorNames(
  db: Database,
  ctx: TenantContext | RequestContext,
  actorIds: readonly string[],
): Promise<Map<string, string>> {
  const candidateIds = [
    ...new Set(
      actorIds
        .filter((id) => id.startsWith("candidate:"))
        .map((id) => id.slice("candidate:".length)),
    ),
  ];
  const resolved = new Map<string, string>();
  if (candidateIds.length === 0) return resolved;
  const entries = await createExamRosterRepo(db).listByCandidateProfileIds(
    ctx,
    candidateIds,
  );
  const snapshotNames = new Map<string, string>();
  for (const entry of entries) {
    if (entry.candidateProfileId === null) continue;
    const snapshotName = entry.snapshot?.name;
    if (typeof snapshotName === "string" && snapshotName.trim() !== "") {
      snapshotNames.set(entry.candidateProfileId, snapshotName);
    }
  }
  for (const candidateId of candidateIds) {
    resolved.set(
      `candidate:${candidateId}`,
      projectCandidateDisplay({
        rosterSnapshotName: snapshotNames.get(candidateId) ?? null,
      }).name,
    );
  }
  return resolved;
}
