import { describe, expect, it } from "vitest";
import { Permission, permissionsForRole } from "@exam/authz";
import type { MeResponse } from "@exam/contracts";
import {
  canAccessAdminRoute,
  routeCapabilityForPath,
} from "@/lib/adminRouteCapabilities";
import { routes } from "@/lib/routes";

const EXAM_ID = "11111111-1111-4111-8111-111111111111";

function baseUser(role: "Admin" | "Teacher" | "Candidate"): MeResponse {
  return {
    principal: "user",
    id: "user-1",
    organizationId: "org-1",
    username: role.toLowerCase(),
    name: role,
    role,
    capabilities: [...permissionsForRole(role)],
  };
}

describe("admission console admin route (#645 C1.3)", () => {
  it("declares the exam-scoped admission console path", () => {
    expect(routes.admin.examAdmission(EXAM_ID)).toBe(
      `/admin/exams/${EXAM_ID}/admission`,
    );
  });

  it("gates the console on exam.roster.manage at the shell boundary", () => {
    expect(routeCapabilityForPath(`exams/${EXAM_ID}/admission`)).toBe(
      Permission.ExamRosterManage,
    );
    expect(
      canAccessAdminRoute(baseUser("Admin"), `exams/${EXAM_ID}/admission`),
    ).toBe(true);
    expect(
      canAccessAdminRoute(baseUser("Teacher"), `exams/${EXAM_ID}/admission`),
    ).toBe(false);
    expect(
      canAccessAdminRoute(baseUser("Candidate"), `exams/${EXAM_ID}/admission`),
    ).toBe(false);
  });
});
