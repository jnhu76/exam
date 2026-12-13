import { describe, expect, it } from "vitest";
import {
  CANDIDATE_DISPLAY_PLACEHOLDER,
  candidateShortCode,
  projectCandidateDisplay,
} from "./candidateDisplay.js";

const CANDIDATE_PROFILE_ID = "12345678-aaaa-4bbb-8ccc-1234567890ab";

describe("projectCandidateDisplay (ADR-030 D6 / ADR-031 D2.5)", () => {
  it("prefers a bound account name", () => {
    expect(
      projectCandidateDisplay({
        profileSource: "roster",
        accountName: "账号姓名",
        rosterSnapshotName: "冻结姓名",
      }),
    ).toEqual({ name: "账号姓名", source: "account" });
  });

  it("falls back to the frozen roster snapshot for an unbound profile", () => {
    expect(
      projectCandidateDisplay({
        profileSource: "roster",
        accountName: null,
        rosterSnapshotName: "冻结姓名",
      }),
    ).toEqual({ name: "冻结姓名", source: "roster_snapshot" });
  });

  it("maps the third-priority placeholder by profile source", () => {
    expect(
      projectCandidateDisplay({
        profileSource: "roster",
        accountName: null,
        rosterSnapshotName: null,
      }),
    ).toEqual({
      name: "名册考生",
      source: "placeholder",
    });
    expect(
      projectCandidateDisplay({
        profileSource: "provisional",
        accountName: null,
        rosterSnapshotName: null,
      }),
    ).toEqual({
      name: "临时考生",
      source: "placeholder",
    });
    expect(
      projectCandidateDisplay({
        profileSource: "federated",
        accountName: null,
        rosterSnapshotName: null,
      }),
    ).toEqual({
      name: "外部考生",
      source: "placeholder",
    });
    // An account profile can legally lose its account (ADR-030 D2 unbind);
    // with no name it must still render a real placeholder, not "-".
    expect(
      projectCandidateDisplay({
        profileSource: "account",
        accountName: null,
        rosterSnapshotName: null,
      }),
    ).toEqual({
      name: "名册考生",
      source: "placeholder",
    });
  });

  it("never uses '-' as a name for any source", () => {
    for (const profileSource of [
      "account",
      "roster",
      "provisional",
      "federated",
    ] as const) {
      const projection = projectCandidateDisplay({
        profileSource,
        accountName: null,
        rosterSnapshotName: null,
      });
      expect(projection.name, `source=${profileSource}`).not.toBe("-");
    }
    expect(CANDIDATE_DISPLAY_PLACEHOLDER).toBe("名册考生");
  });

  it("keeps the frozen snapshot ahead of a source-specific placeholder", () => {
    expect(
      projectCandidateDisplay({
        profileSource: "provisional",
        accountName: null,
        rosterSnapshotName: "冻结姓名",
      }),
    ).toEqual({ name: "冻结姓名", source: "roster_snapshot" });
  });

  it("treats blank names as absent and uses the source placeholder", () => {
    expect(
      projectCandidateDisplay({
        profileSource: "provisional",
        accountName: "   ",
        rosterSnapshotName: "",
      }),
    ).toEqual({
      name: "临时考生",
      source: "placeholder",
    });
  });
});

describe("candidateShortCode (ADR-031 D2.5)", () => {
  it("synthesizes the display short code from the profile source", () => {
    expect(candidateShortCode("roster", CANDIDATE_PROFILE_ID)).toBe(
      "roster-12345678",
    );
    expect(candidateShortCode("provisional", CANDIDATE_PROFILE_ID)).toBe(
      "provisional-12345678",
    );
    expect(candidateShortCode("federated", CANDIDATE_PROFILE_ID)).toBe(
      "federated-12345678",
    );
  });

  it("is a display-only short code, never a bare id", () => {
    const shortCode = candidateShortCode("provisional", CANDIDATE_PROFILE_ID);
    expect(shortCode).not.toBe(CANDIDATE_PROFILE_ID);
    expect(shortCode).not.toBe("-");
    expect(shortCode.split("-").at(-1)).toHaveLength(8);
  });
});
