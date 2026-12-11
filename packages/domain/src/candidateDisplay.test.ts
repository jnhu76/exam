import { describe, expect, it } from "vitest";
import {
  CANDIDATE_DISPLAY_PLACEHOLDER,
  projectCandidateDisplay,
} from "./candidateDisplay.js";

describe("projectCandidateDisplay (ADR-030 D6)", () => {
  it("prefers a bound account name", () => {
    expect(
      projectCandidateDisplay({
        accountName: "账号姓名",
        rosterSnapshotName: "冻结姓名",
      }),
    ).toEqual({ name: "账号姓名", source: "account" });
  });

  it("falls back to the frozen roster snapshot for an unbound profile", () => {
    expect(
      projectCandidateDisplay({
        accountName: null,
        rosterSnapshotName: "冻结姓名",
      }),
    ).toEqual({ name: "冻结姓名", source: "roster_snapshot" });
  });

  it("uses the explicit placeholder, never '-'", () => {
    expect(
      projectCandidateDisplay({ accountName: null, rosterSnapshotName: null }),
    ).toEqual({
      name: CANDIDATE_DISPLAY_PLACEHOLDER,
      source: "placeholder",
    });
    expect(CANDIDATE_DISPLAY_PLACEHOLDER).toBe("名册考生");
    expect(CANDIDATE_DISPLAY_PLACEHOLDER).not.toBe("-");
  });

  it("treats blank names as absent", () => {
    expect(
      projectCandidateDisplay({
        accountName: "   ",
        rosterSnapshotName: "",
      }),
    ).toEqual({
      name: CANDIDATE_DISPLAY_PLACEHOLDER,
      source: "placeholder",
    });
  });
});
