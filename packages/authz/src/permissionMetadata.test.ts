import { describe, it, expect } from "vitest";
import { Permission } from "./catalog.js";
import {
  PermissionCategory,
  PERMISSION_METADATA,
  permissionMetadata,
} from "./permissionMetadata.js";

// Issue #298.
describe("permission metadata — exhaustive projection", () => {
  it("covers every permission key exactly once (no orphan, no gap)", () => {
    const catalogKeys = Object.values(Permission).sort();
    const metadataKeys = Object.keys(PERMISSION_METADATA).sort();
    expect(metadataKeys).toEqual(catalogKeys);
  });

  it("maps every metadata entry to a known category", () => {
    const categories = new Set<string>(Object.values(PermissionCategory));
    for (const meta of Object.values(PERMISSION_METADATA)) {
      expect(categories.has(meta.category)).toBe(true);
    }
  });

  it("returns metadata for a catalog key via the accessor", () => {
    expect(permissionMetadata(Permission.UserView).category).toBe("user");
    expect(permissionMetadata(Permission.SystemAutoSubmit).category).toBe(
      "system",
    );
  });

  it("registers the admission-session view in the exam category (ADR-031 D2.7)", () => {
    expect(PERMISSION_METADATA[Permission.ExamAdmissionSessionView]).toEqual({
      category: PermissionCategory.Exam,
    });
    expect(
      permissionMetadata(Permission.ExamAdmissionSessionView).category,
    ).toBe("exam");
  });

  it("registers the external-result admin keys in the integration category (ADR-031 D3.2, #645 C5.8)", () => {
    // The C5.8 catalog keys (D3.2 :886 pull keys, :895 delivery view/requeue)
    // join the PR-4 integration grouping (:222-251 precedent).
    const keys = [
      Permission.IntegrationPullKeyManage,
      Permission.IntegrationResultDeliveryView,
      Permission.IntegrationResultDeliveryRequeue,
    ];
    expect(Object.keys(PERMISSION_METADATA)).toEqual(
      expect.arrayContaining(keys),
    );
    for (const key of keys) {
      expect(PERMISSION_METADATA[key]).toEqual({
        category: PermissionCategory.Integration,
      });
    }
  });

  it("groups by the ADR §4.1–4.13 domains (spot check)", () => {
    expect(PERMISSION_METADATA[Permission.AuditLogView].category).toBe("user");
    expect(PERMISSION_METADATA[Permission.ExamEnrollmentManage].category).toBe(
      "exam",
    );
    expect(
      PERMISSION_METADATA[Permission.ExamGraderAssignmentManage].category,
    ).toBe("assignment");
    expect(PERMISSION_METADATA[Permission.ScoreExport].category).toBe("score");
  });
});
