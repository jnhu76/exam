import { describe, expect, it } from "vitest";
import {
  admissionCredentialIdText,
  admissionShortCodeText,
  admissionSourceLabelKey,
  resolveAdmissionConsoleActions,
} from "./admissionConsoleProvisional.js";

/**
 * The console's provisional-admission decisions are a PURE module (C3.3):
 * visibility (issue panel under permission AND deployment ceiling; session
 * read/revoke/approval split per ADR-031 D2.7) and display mapping
 * (provenance label, short code, granting credential, ADR-031 D2.5/D13).
 */
describe("admissionConsoleProvisional visibility", () => {
  it("requires BOTH the issue capability and the deployment ceiling for provisional issuance", () => {
    expect(
      resolveAdmissionConsoleActions({
        canIssueCredential: true,
        canViewSessions: false,
        canRevokeSessions: false,
        canApproveRecovery: false,
        allowsProvisionalAdmission: true,
      }).issueProvisionalTicket,
    ).toBe(true);

    // No issue permission: the deployment ceiling alone never offers the
    // command.
    expect(
      resolveAdmissionConsoleActions({
        canIssueCredential: false,
        canViewSessions: true,
        canRevokeSessions: true,
        canApproveRecovery: true,
        allowsProvisionalAdmission: true,
      }).issueProvisionalTicket,
    ).toBe(false);

    // Permission without the new product commitment: fail closed.
    expect(
      resolveAdmissionConsoleActions({
        canIssueCredential: true,
        canViewSessions: true,
        canRevokeSessions: true,
        canApproveRecovery: true,
        allowsProvisionalAdmission: false,
      }).issueProvisionalTicket,
    ).toBe(false);
  });

  it("maps session read, revoke and recovery approval to their OWN permissions (ADR-031 D2.7)", () => {
    const readOnly = resolveAdmissionConsoleActions({
      canIssueCredential: false,
      canViewSessions: true,
      canRevokeSessions: false,
      canApproveRecovery: false,
      allowsProvisionalAdmission: false,
    });
    expect(readOnly.viewSessions).toBe(true);
    expect(readOnly.revokeSessions).toBe(false);
    expect(readOnly.approveRecovery).toBe(false);

    // Holding revoke does NOT imply the read surface: the list is fetched
    // under ExamAdmissionSessionView only.
    const revokeOnly = resolveAdmissionConsoleActions({
      canIssueCredential: false,
      canViewSessions: false,
      canRevokeSessions: true,
      canApproveRecovery: false,
      allowsProvisionalAdmission: false,
    });
    expect(revokeOnly.viewSessions).toBe(false);
    expect(revokeOnly.revokeSessions).toBe(true);

    // Approval follows ExamAdmissionSessionReissue, independent of revoke.
    const reissueOnly = resolveAdmissionConsoleActions({
      canIssueCredential: false,
      canViewSessions: false,
      canRevokeSessions: false,
      canApproveRecovery: true,
      allowsProvisionalAdmission: false,
    });
    expect(reissueOnly.approveRecovery).toBe(true);
    expect(reissueOnly.viewSessions).toBe(false);
    expect(reissueOnly.revokeSessions).toBe(false);
  });
});

describe("admissionConsoleProvisional display mapping", () => {
  it("maps each provenance to a distinct console label key", () => {
    expect(admissionSourceLabelKey("roster")).toBe(
      "admin.admissionConsole.source.roster",
    );
    expect(admissionSourceLabelKey("provisional")).toBe(
      "admin.admissionConsole.source.provisional",
    );
    expect(admissionSourceLabelKey("roster")).not.toBe(
      admissionSourceLabelKey("provisional"),
    );
  });

  it("renders the short code and the nullable granting credential without blank cells", () => {
    expect(admissionShortCodeText("provisional-abc12345")).toBe(
      "provisional-abc12345",
    );
    expect(admissionShortCodeText(null)).toBe("—");
    expect(admissionShortCodeText("")).toBe("—");

    expect(admissionCredentialIdText("credential-1")).toBe("credential-1");
    expect(admissionCredentialIdText(null)).toBe("—");
  });
});

describe("admissionConsoleProvisional federated provenance (ADR-031 D2.5/D3.2 :894, #645 C4.4)", () => {
  // The console session list renders ALL three grant origins; the federated
  // value maps to its OWN label key — never a silent reuse of the
  // provisional label and never an undefined label (the mapping Record has
  // no fallback, admissionConsoleProvisional.ts:53-59).
  it("maps the federated source to its own distinct label key", () => {
    expect(admissionSourceLabelKey("federated")).toBe(
      "admin.admissionConsole.source.federated",
    );
    expect(admissionSourceLabelKey("federated")).not.toBe(
      admissionSourceLabelKey("provisional"),
    );
    expect(admissionSourceLabelKey("federated")).not.toBe(
      admissionSourceLabelKey("roster"),
    );
  });

  it("resolves the federated label key in the zh-CN locale (i18next compile-time surface)", async () => {
    const zhCN = (await import("../i18n/locales/zh-CN.js")).default;
    const label = (
      zhCN as {
        admin?: {
          admissionConsole?: { source?: Record<string, unknown> };
        };
      }
    ).admin?.admissionConsole?.source?.federated;
    expect(
      label,
      "zh-CN.ts must carry admin.admissionConsole.source.federated",
    ).toBe("联邦");
  });
});
