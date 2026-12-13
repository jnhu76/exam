import type { Database, TenantContext } from "@exam/db/types";
import type { RequestContext } from "@exam/domain";
import {
  candidateShortCode,
  projectCandidateDisplay,
  type CandidateProfileSource,
} from "@exam/domain";
import { createExamRosterRepo } from "@exam/db/repository/examRosterRepo";
import {
  createCandidateRepo,
  selectUnambiguousSnapshotName,
} from "@exam/db/repository/candidateRepo";

/**
 * Candidate display projection loader (ADR-030 D6 / ADR-031 D2.5, #645).
 *
 * The PURE priority lives in `@exam/domain` (`projectCandidateDisplay`).
 * This module is its API-side data source: it hydrates the roster snapshot
 * names for an exam ONCE per request and hands the projection to every list
 * row. Read surfaces must not re-implement `leftJoin(users)` fallbacks.
 */
export interface CandidateDisplayProjector {
  /** `accountName` and `profileSource` come from the caller's profile row. */
  nameFor(
    examId: string,
    candidateId: string,
    accountName: string | null | undefined,
    profileSource: CandidateProfileSource,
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
    async nameFor(examId, candidateId, accountName, profileSource) {
      // Priority 1 (bound account) wins without any roster read. This keeps
      // the default deployment's list reads free of exam_roster_entries
      // queries and avoids loading a whole exam roster for account-only rows.
      if (typeof accountName === "string" && accountName.trim() !== "") {
        return projectCandidateDisplay({
          profileSource,
          accountName,
          rosterSnapshotName: null,
        }).name;
      }
      const names = await loadExamSnapshotNames(examId);
      return projectCandidateDisplay({
        profileSource,
        accountName: null,
        rosterSnapshotName: names.get(candidateId) ?? null,
      }).name;
    },
  };
}

/**
 * Resolves the wire display identity of one candidate profile directly from
 * its own row (ADR-031 D2.5, candidate PATCH surface). The frozen roster
 * snapshot is hydrated for the profile across its exams and follows the same
 * ambiguity rule as the audit projection: two DIFFERENT snapshots project the
 * source placeholder instead of one arbitrary row.
 */
export async function projectCandidateProfileDisplay(
  db: Database,
  ctx: TenantContext | RequestContext,
  profile: {
    id: string;
    source: CandidateProfileSource;
  },
): Promise<{ name: string; username: string }> {
  const entries = await createExamRosterRepo(db).listByCandidateProfileIds(
    ctx,
    [profile.id],
  );
  const snapshotName = selectUnambiguousSnapshotName(
    entries
      .map((entry) => entry.snapshot?.name)
      .filter((name): name is string => typeof name === "string"),
  );
  return {
    name: projectCandidateDisplay({
      profileSource: profile.source,
      accountName: null,
      rosterSnapshotName: snapshotName,
    }).name,
    username: candidateShortCode(profile.source, profile.id),
  };
}

/**
 * Audit-log actor projection: rows whose `actor_id` is
 * `candidate:<candidateId>` resolve through the ONE display projection —
 * bound same-org account name → frozen roster snapshot (only when the
 * profile's snapshots are unambiguous) → source-specific placeholder.
 * Account and system actors are returned untouched.
 *
 * The audit read surface has no exam context, so every frozen snapshot of
 * the profile takes part in the ambiguity rule (ADR-031 D2.5).
 *
 * Unlike the recovery read surfaces, this projection never fails closed:
 * a BOUND profile whose same-org account name is unresolvable falls through
 * to the snapshot/placeholder rules. ADR-030 D6-2's 503 requirement names
 * the recovery read surfaces AND the admin candidate list / PATCH row
 * hydration — not the audit read surface, which must stay readable when a
 * historical user link is gone.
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
  const identities = await createCandidateRepo(db).listDisplayIdentities(
    ctx,
    candidateIds,
  );
  const accountNames = new Map<string, string | null>();
  const profileSources = new Map<string, CandidateProfileSource>();
  const snapshotNames = new Map<string, string[]>();
  for (const identity of identities) {
    accountNames.set(identity.candidateProfileId, identity.accountName);
    profileSources.set(identity.candidateProfileId, identity.source);
    if (identity.rosterSnapshotName === null) continue;
    const names = snapshotNames.get(identity.candidateProfileId);
    if (names) {
      names.push(identity.rosterSnapshotName);
    } else {
      snapshotNames.set(identity.candidateProfileId, [
        identity.rosterSnapshotName,
      ]);
    }
  }
  for (const candidateId of candidateIds) {
    resolved.set(
      `candidate:${candidateId}`,
      projectCandidateDisplay({
        profileSource: profileSources.get(candidateId) ?? "roster",
        accountName: accountNames.get(candidateId) ?? null,
        rosterSnapshotName: selectUnambiguousSnapshotName(
          snapshotNames.get(candidateId) ?? [],
        ),
      }).name,
    );
  }
  return resolved;
}
