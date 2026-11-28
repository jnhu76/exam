import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TakeExamPage } from "./TakeExamPage";
import type { CandidateTakeSnapshot } from "@exam/contracts";
import { setBuffer } from "@/lib/logger";
import { __resetExamTelemetryForTest } from "@/lib/examTelemetry";
import {
  NOW,
  buildTakeSnapshot,
  fillBlankQuestion,
  takeExamProviders,
} from "./TakeExamPage.testHarness";

/**
 * ADR-030 D8 (#645) frontend contract:
 *   - save LEASE_REVOKED (200 + accepted:false) shows the persistent
 *     "continued on another device" prompt, stops autosave/retries, and never
 *     clears the prompt on a late accepted response;
 *   - heartbeat 409 LEASE_REVOKED enters the same stopped state;
 *   - take 409 LEASE_REVOKED renders the prompt in the load-error surface with
 *     no retry action (retrying cannot repair a superseded lease);
 *   - the no-lease UX is unchanged (existing suites own that regression).
 */

const { apiGet, apiPost, postMeta } = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  postMeta: { requestId: null as string | null },
}));

vi.mock("@/lib/api", async () => {
  const { createTakeApiModuleMock, makeApiErrorStub } =
    await import("./TakeExamPage.apiMockHarness");
  return {
    ApiError: makeApiErrorStub(),
    ...createTakeApiModuleMock({ apiGet, apiPost, postMeta }),
  };
});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { ApiError } from "@/lib/api";

function buildSnapshot(
  questions = [fillBlankQuestion("q1")],
): CandidateTakeSnapshot {
  return buildTakeSnapshot({ timingMode: "untimed", questions });
}

function installTakeRoute(snapshot: CandidateTakeSnapshot) {
  apiGet.mockImplementation(async (path: string) => {
    if (typeof path === "string" && path.includes("/candidate/attempts/")) {
      return snapshot;
    }
    throw new Error(`unexpected GET ${path}`);
  });
}

function rejection(reason: string) {
  return {
    accepted: false,
    reason,
    message: "rejected",
    serverVersion: 0,
    savedAt: NOW,
  };
}

function renderPage() {
  render(
    takeExamProviders({
      initialPath: "/exam/exam-1/take/att-1",
      children: (
        <Routes>
          <Route
            path="/exam/:examId/take/:attemptId"
            element={<TakeExamPage />}
          />
        </Routes>
      ),
    }),
  );
}

async function editCurrentBlank(value: string) {
  const input = screen.getByLabelText("第1空答案");
  await act(async () => {
    fireEvent.change(input, { target: { value } });
  });
}

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
  postMeta.requestId = null;
});

afterEach(() => {
  setBuffer(null);
  __resetExamTelemetryForTest();
  vi.useRealTimers();
});

describe("TakeExamPage — lease revoked stop state", () => {
  it("save LEASE_REVOKED shows the persistent prompt and stops further POSTs", async () => {
    installTakeRoute(buildSnapshot());
    apiPost.mockImplementation(async (path: string) => {
      if (typeof path === "string" && path.includes("/answers/")) {
        return rejection("LEASE_REVOKED");
      }
      return { ok: true, serverNow: NOW };
    });

    vi.useFakeTimers();
    renderPage();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    await editCurrentBlank("x");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    const alert = screen.getByTestId("lease-revoked-alert");
    expect(alert).toHaveTextContent("本次作答已在另一设备继续");
    // The generic rejection alert is not used for this signal.
    expect(screen.queryByTestId("save-rejection-alert")).toBeNull();
    // No manual retry for a superseded lease.
    expect(
      screen.queryByRole("button", { name: "重试保存" }),
    ).not.toBeInTheDocument();

    const callsAfterRevocation = apiPost.mock.calls.length;
    await editCurrentBlank("xy");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(apiPost.mock.calls.length).toBe(callsAfterRevocation);
    expect(screen.getByTestId("lease-revoked-alert")).toBeInTheDocument();
  });

  it("heartbeat 409 LEASE_REVOKED enters the stopped state and a late accepted save does not clear it", async () => {
    installTakeRoute(buildSnapshot());
    let resolveSave: ((value: unknown) => void) | null = null;
    const pendingSave = new Promise((resolve) => {
      resolveSave = resolve;
    });
    apiPost.mockImplementation(async (path: string) => {
      if (typeof path === "string" && path.includes("/answers/")) {
        return pendingSave;
      }
      if (typeof path === "string" && path.includes("/heartbeat")) {
        throw new ApiError(409, "lease revoked", "LEASE_REVOKED");
      }
      return { ok: true, serverNow: NOW };
    });

    vi.useFakeTimers();
    renderPage();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await editCurrentBlank("x");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    // First heartbeat at 30s: the 409 marks the lease revoked.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    expect(screen.getByTestId("lease-revoked-alert")).toBeInTheDocument();

    // The in-flight save settles ACCEPTED after the revocation: the page must
    // ignore it and keep the prompt (no "late old response wins").
    await act(async () => {
      resolveSave?.({
        accepted: true,
        serverVersion: 1,
        savedAt: NOW,
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("lease-revoked-alert")).toHaveTextContent(
      "本次作答已在另一设备继续",
    );
  });

  it("submit 409 LEASE_REVOKED enters the stopped state", async () => {
    installTakeRoute(buildSnapshot());
    apiPost.mockImplementation(async (path: string) => {
      if (typeof path === "string" && path.includes("/submit")) {
        throw new ApiError(409, "lease revoked", "LEASE_REVOKED");
      }
      return { ok: true, serverNow: NOW };
    });

    // The dialog invokes `void handleSubmit()` and deliberately discards the
    // rejection (the on-page prompt is the feedback); capture it so the
    // intentional discard is asserted instead of failing the run globally.
    const discarded: unknown[] = [];
    const onUnhandled = (err: unknown) => discarded.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      renderPage();
      await screen.findByText("填空 q1");
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "交卷" }));
      const dialog = await screen.findByRole("dialog");
      await user.click(
        within(dialog).getByRole("button", { name: "确认交卷" }),
      );

      const alert = await screen.findByTestId(
        "lease-revoked-alert",
        {},
        { timeout: 4_000 },
      );
      expect(alert).toHaveTextContent("本次作答已在另一设备继续");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(discarded).toHaveLength(1);
  });

  it("take 409 LEASE_REVOKED shows the prompt in the load-error surface without a retry action", async () => {
    apiGet.mockImplementation(async () => {
      throw new ApiError(409, "lease revoked", "LEASE_REVOKED");
    });

    renderPage();
    const alert = await screen.findByTestId(
      "lease-revoked-alert",
      {},
      { timeout: 4_000 },
    );
    expect(alert).toHaveTextContent("本次作答已在另一设备继续");
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });
});
