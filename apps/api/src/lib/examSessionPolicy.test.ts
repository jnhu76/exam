import { describe, expect, it } from "vitest";
import type { Exam } from "@exam/domain";
import {
  admissionSessionExpiry,
  isAdmissionSessionEnded,
} from "./examSessionPolicy.js";

/**
 * #645 L4 — the late-entry buffer after `closeAt` must not be reborn as a
 * fresh 60s new-entry window every time a session is reissued on an exam that
 * closed long ago. A closed exam with no live attempt gets an expiry at or
 * before "now", so redemption/reissue cannot hand out a new entry window.
 */

const NOW = new Date("2026-12-11T12:00:00.000Z");
const LATE_ENTRY_BUFFER_MS = 30 * 60 * 1_000;

function examWithCloseAt(closeAt: Date | null): Exam {
  return { closeAt } as unknown as Exam;
}

describe("admissionSessionExpiry — closed exam does not extend the entry window", () => {
  it("does not mint a fresh 60s window once closeAt + late-entry buffer has passed", () => {
    const closeAt = new Date(NOW.getTime() - 2 * 60 * 60 * 1_000);

    const expiresAt = admissionSessionExpiry(examWithCloseAt(closeAt), NOW);

    expect(expiresAt.getTime()).toBeLessThanOrEqual(NOW.getTime());
  });

  it("ends an unbound session issued for a closed exam instead of granting entry", () => {
    const closeAt = new Date(NOW.getTime() - 2 * 60 * 60 * 1_000);
    const expiresAt = admissionSessionExpiry(examWithCloseAt(closeAt), NOW);

    expect(
      isAdmissionSessionEnded(
        { revokedAt: null, expiresAt, boundAttempt: null },
        NOW,
      ),
    ).toBe(true);
  });

  it("keeps the late-entry buffer for an exam whose closeAt is still ahead", () => {
    const closeAt = new Date(NOW.getTime() + 5 * 60 * 1_000);

    const expiresAt = admissionSessionExpiry(examWithCloseAt(closeAt), NOW);

    expect(expiresAt.getTime()).toBe(closeAt.getTime() + LATE_ENTRY_BUFFER_MS);
  });
});
