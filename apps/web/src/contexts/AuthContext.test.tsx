import type { MeResponse } from "@exam/contracts";
import { permissionsForRole } from "@exam/authz";
import { Role } from "@exam/domain";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import {
  getSessionPrincipal,
  setSessionPrincipal,
} from "@/lib/sessionPrincipal";
import { AuthProvider, useAuthContext } from "./AuthContext";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const adminUser: MeResponse = {
  principal: "user",
  id: "admin",
  username: "admin",
  name: "管理员",
  role: Role.Admin,
  organizationId: "org",
  capabilities: [...permissionsForRole("Admin")],
};

const teacherUser: MeResponse = {
  ...adminUser,
  id: "teacher",
  username: "teacher",
  name: "教师",
  role: Role.Teacher,
  capabilities: [...permissionsForRole("Teacher")],
};

const graderUser: MeResponse = {
  ...adminUser,
  id: "grader",
  username: "grader",
  name: "评分员",
  role: Role.Grader,
  capabilities: [...permissionsForRole("Grader")],
};

const proctorUser: MeResponse = {
  ...adminUser,
  id: "proctor",
  username: "proctor",
  name: "监考员",
  role: Role.Proctor,
  capabilities: [...permissionsForRole("Proctor")],
};

/**
 * A roster candidate's credential session (ADR-030 D3): the /auth/me
 * projection has no account behind it — same Candidate role as an account
 * candidate, distinguished ONLY by `principal`.
 */
const rosterCandidate: MeResponse = {
  ...adminUser,
  principal: "candidate_session",
  id: "00000000-0000-4000-8000-000000000002",
  username: "roster-00000000",
  name: "名册考生",
  role: Role.Candidate,
  capabilities: [...permissionsForRole("Candidate")],
};

function AuthProbe() {
  const { user, isLoading, isRestoringSession, error, login, logout } =
    useAuthContext();
  return (
    <div>
      <span data-testid="user-name">{user?.name ?? "未登录"}</span>
      <span data-testid="is-loading">{String(isLoading)}</span>
      <span data-testid="is-restoring">{String(isRestoringSession)}</span>
      <span data-testid="error">{error ?? ""}</span>
      <button type="button" onClick={() => void login("admin", "pass")}>
        login
      </button>
      <button type="button" onClick={() => void login("candidate", "pass")}>
        login-candidate
      </button>
      <button type="button" onClick={() => void login("teacher", "pass")}>
        login-teacher
      </button>
      <button type="button" onClick={() => void login("grader", "pass")}>
        login-grader
      </button>
      <button type="button" onClick={() => void login("proctor", "pass")}>
        login-proctor
      </button>
      <button type="button" onClick={() => void logout()}>
        logout
      </button>
    </div>
  );
}

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="current-path">{location.pathname}</span>;
}

function renderAuth(route = "/", initialUser?: MeResponse) {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <AuthProvider initialUser={initialUser}>
        <AuthProbe />
      </AuthProvider>
    </MemoryRouter>,
  );
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.unstubAllGlobals();
  setSessionPrincipal(null);
});

describe("AuthContext", () => {
  describe("initial state", () => {
    it("starts with user as null", () => {
      renderAuth();
      expect(screen.getByTestId("user-name")).toHaveTextContent("未登录");
    });

    it("starts with isLoading as false", () => {
      renderAuth();
      expect(screen.getByTestId("is-loading")).toHaveTextContent("false");
    });
  });

  describe("login", () => {
    it("sets user after successful login", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(adminUser), {
            headers: { "Content-Type": "application/json" },
          }),
        ),
      );

      renderAuth("/login");

      await act(async () => {
        await userEvent.click(screen.getByText("login"));
      });

      expect(screen.getByTestId("user-name")).toHaveTextContent("管理员");
    });

    it("sets isLoading to true during login", async () => {
      let resolveFetch: (value: Response) => void;
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(
          () =>
            new Promise((resolve) => {
              resolveFetch = resolve;
            }),
        ),
      );

      renderAuth("/login");

      await act(async () => {
        userEvent.click(screen.getByText("login"));
        await vi.waitFor(() => {
          expect(screen.getByTestId("is-loading")).toHaveTextContent("true");
        });
        resolveFetch!(
          new Response(JSON.stringify(adminUser), {
            headers: { "Content-Type": "application/json" },
          }),
        );
      });

      expect(screen.getByTestId("is-loading")).toHaveTextContent("false");
    });

    // The admin/candidate redirect paths are owned end-to-end by
    // LoginPage.test.tsx (real provider + real form + real route elements).
    // The role rows below stay: no page-level test pins the
    // Teacher/Grader/Proctor landing surfaces, so each row is the sole
    // killer of its role-specific redirect mutant.
    it.each([
      ["Teacher", teacherUser, "login-teacher", "/admin/exams"],
      ["Grader", graderUser, "login-grader", "/admin/grading-queue"],
      ["Proctor", proctorUser, "login-proctor", "/admin/proctor"],
    ])(
      "redirects %s to its first capability-backed console surface",
      async (_role, nextUser, loginButton, expectedPath) => {
        vi.stubGlobal(
          "fetch",
          vi.fn().mockResolvedValue(
            new Response(JSON.stringify(nextUser), {
              headers: { "Content-Type": "application/json" },
            }),
          ),
        );

        render(
          <MemoryRouter initialEntries={["/login"]}>
            <AuthProvider>
              <AuthProbe />
              <LocationProbe />
            </AuthProvider>
          </MemoryRouter>,
        );

        await act(async () => {
          await userEvent.click(screen.getByText(loginButton));
        });

        expect(screen.getByTestId("current-path").textContent).toBe(
          expectedPath,
        );
      },
    );
  });

  describe("logout", () => {
    it("clears user after logout", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(adminUser), {
            headers: { "Content-Type": "application/json" },
          }),
        ),
      );

      renderAuth("/login");

      await act(async () => {
        await userEvent.click(screen.getByText("login"));
      });

      expect(screen.getByTestId("user-name")).toHaveTextContent("管理员");

      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(null, { status: 204 })),
      );

      await act(async () => {
        await userEvent.click(screen.getByText("logout"));
      });

      expect(screen.getByTestId("user-name")).toHaveTextContent("未登录");
    });

    it("sets isLoading to true during logout", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(adminUser), {
            headers: { "Content-Type": "application/json" },
          }),
        ),
      );

      renderAuth("/login");

      await act(async () => {
        await userEvent.click(screen.getByText("login"));
      });

      let resolveLogout: (value: Response) => void;
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(
          () =>
            new Promise((resolve) => {
              resolveLogout = resolve;
            }),
        ),
      );

      await act(async () => {
        userEvent.click(screen.getByText("logout"));
        await vi.waitFor(() => {
          expect(screen.getByTestId("is-loading")).toHaveTextContent("true");
        });
        resolveLogout!(new Response(null, { status: 204 }));
      });

      expect(screen.getByTestId("is-loading")).toHaveTextContent("false");
    });

    it("redirects to /login after logout", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(adminUser), {
            headers: { "Content-Type": "application/json" },
          }),
        ),
      );

      render(
        <MemoryRouter initialEntries={["/admin/dashboard"]}>
          <AuthProvider>
            <AuthProbe />
            <Routes>
              <Route path="/admin/dashboard" element={null} />
              <Route path="/login" element={<LocationProbe />} />
              <Route path="*" element={<LocationProbe />} />
            </Routes>
          </AuthProvider>
        </MemoryRouter>,
      );

      await act(async () => {
        await userEvent.click(screen.getByText("login"));
      });

      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(null, { status: 204 })),
      );

      await act(async () => {
        await userEvent.click(screen.getByText("logout"));
      });

      expect(screen.getByTestId("current-path")).toHaveTextContent("/login");
    });

    it("lands a credential session on the session-ended page, never on the account login (#645)", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(null, { status: 204 })),
      );

      render(
        <MemoryRouter initialEntries={["/exam/list"]}>
          <AuthProvider initialUser={rosterCandidate}>
            <AuthProbe />
            <Routes>
              <Route path="/exam/list" element={null} />
              <Route path="/login" element={<LocationProbe />} />
              <Route path="/admission/ended" element={<LocationProbe />} />
            </Routes>
          </AuthProvider>
        </MemoryRouter>,
      );

      await act(async () => {
        await userEvent.click(screen.getByText("logout"));
      });

      expect(screen.getByTestId("user-name")).toHaveTextContent("未登录");
      // The username/password form is a dead end for an account-less
      // candidate: there is nothing they could type to come back.
      expect(screen.getByTestId("current-path")).toHaveTextContent(
        "/admission/ended",
      );
    });

    // The tab's principal is overwritten by the next known session and
    // never forgotten: in the render logout clears the user, the exam
    // shell's unauthenticated guard is still mounted and reads it to name
    // the same landing logout itself navigates to (see the layout suite's
    // composed race case).
    it("keeps the tab's last known principal through logout", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(null, { status: 204 })),
      );

      renderAuth("/exam/list", rosterCandidate);
      expect(getSessionPrincipal()).toBe("candidate_session");

      await act(async () => {
        await userEvent.click(screen.getByText("logout"));
      });

      expect(screen.getByTestId("user-name")).toHaveTextContent("未登录");
      expect(getSessionPrincipal()).toBe("candidate_session");
    });

    it("logout failure keeps the session and surfaces a retryable error (#1079 WP-01)", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(adminUser), {
            headers: { "Content-Type": "application/json" },
          }),
        ),
      );

      render(
        <MemoryRouter initialEntries={["/admin/dashboard"]}>
          <AuthProvider>
            <AuthProbe />
            <Routes>
              <Route path="/admin/dashboard" element={<LocationProbe />} />
              <Route path="/login" element={<LocationProbe />} />
              <Route path="*" element={<LocationProbe />} />
            </Routes>
          </AuthProvider>
        </MemoryRouter>,
      );

      await act(async () => {
        await userEvent.click(screen.getByText("login"));
      });
      expect(screen.getByTestId("user-name")).toHaveTextContent("管理员");

      // Server fail-closed logout: 503 AUTHZ_UNAVAILABLE because the epoch
      // revocation could not be durably written. The mock server message is
      // deliberately DISTINCT from the zh-CN i18n copy so the assertion
      // below proves the toast resolved through the code key (Zone A),
      // never through server prose passthrough.
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              error: {
                code: "AUTHZ_UNAVAILABLE",
                message: "server compatibility prose - not user copy",
                requestId: "req-logout-1",
              },
            }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          ),
        ),
      );

      await act(async () => {
        await userEvent.click(screen.getByText("logout"));
      });

      // The failure must be visible where logout was triggered (the error
      // state renders only on /login) with code-keyed i18n copy (Zone A).
      expect(toast.error).toHaveBeenCalledWith("授权服务暂不可用，请稍后重试");
      // No fake success: the session survives and there is no redirect.
      expect(screen.getByTestId("user-name")).toHaveTextContent("管理员");
      expect(screen.getByTestId("current-path")).toHaveTextContent(
        "/admin/dashboard",
      );
    });
  });

  describe("error handling", () => {
    it("sets error state on login failure", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              error: {
                code: "AUTH_INVALID_CREDENTIALS",
                message: "用户名或密码错误",
                requestId: "req-login",
              },
            }),
            {
              status: 401,
              headers: { "Content-Type": "application/json" },
            },
          ),
        ),
      );

      renderAuth("/login");

      await act(async () => {
        await userEvent.click(screen.getByText("login"));
      });

      expect(screen.getByTestId("error")).toHaveTextContent("用户名或密码错误");
      expect(screen.getByTestId("user-name")).toHaveTextContent("未登录");
    });

    it("clears error on next login attempt", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              error: {
                code: "AUTH_INVALID_CREDENTIALS",
                message: "用户名或密码错误",
                requestId: "req-login",
              },
            }),
            {
              status: 401,
              headers: { "Content-Type": "application/json" },
            },
          ),
        ),
      );

      renderAuth("/login");

      await act(async () => {
        await userEvent.click(screen.getByText("login"));
      });

      expect(screen.getByTestId("error")).toHaveTextContent("用户名或密码错误");

      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(adminUser), {
            headers: { "Content-Type": "application/json" },
          }),
        ),
      );

      await act(async () => {
        await userEvent.click(screen.getByText("login"));
      });

      expect(screen.getByTestId("error")).toHaveTextContent("");
    });
  });

  describe("session restore probe", () => {
    function jsonResponse(body: unknown) {
      return new Response(JSON.stringify(body), {
        headers: { "Content-Type": "application/json" },
      });
    }

    function unauthorizedResponse() {
      return new Response(
        JSON.stringify({
          error: {
            code: "AUTH_REQUIRED",
            message: "未登录",
            requestId: "req-me",
          },
        }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    }

    function renderWithRestore() {
      return render(
        <MemoryRouter initialEntries={["/login"]}>
          <AuthProvider restoreSession>
            <AuthProbe />
            <LocationProbe />
            <Routes>
              <Route path="/admin/dashboard" element={null} />
              <Route path="/login" element={null} />
            </Routes>
          </AuthProvider>
        </MemoryRouter>,
      );
    }

    // R-WD-1 (#1054): the /login form stays interactive while the anonymous
    // restore probe is in flight, so a stalled probe can lose the race with a
    // completed login. INVARIANT: once login commits, the anonymous-era probe
    // loses write eligibility — the late 401 must neither evict the new
    // session's user nor bounce the committed landing route (the api layer's
    // global 401 redirect must not fire for this stale request either).
    it("keeps the committed login session when the anonymous /me probe rejects after login settles", async () => {
      const meProbe = deferred<Response>();
      const loginCall = deferred<Response>();
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockImplementation((input: RequestInfo | URL) =>
            String(input).includes("/api/auth/login")
              ? loginCall.promise
              : meProbe.promise,
          ),
      );

      renderWithRestore();

      // Anonymous restore probe is in flight; the form remains usable.
      await waitFor(() => {
        expect(screen.getByTestId("is-restoring")).toHaveTextContent("true");
      });

      await act(async () => {
        await userEvent.click(screen.getByText("login"));
      });
      await act(async () => {
        loginCall.resolve(jsonResponse(adminUser));
      });

      // Login committed: user set, routed to the admin landing path.
      expect(screen.getByTestId("user-name")).toHaveTextContent("管理员");
      expect(screen.getByTestId("current-path")).toHaveTextContent(
        "/admin/dashboard",
      );

      // The stale anonymous probe now settles with 401 — its write must be
      // dropped, keeping all three session facts (identity, route, restore).
      await act(async () => {
        meProbe.resolve(unauthorizedResponse());
      });

      expect(screen.getByTestId("user-name")).toHaveTextContent("管理员");
      expect(screen.getByTestId("current-path")).toHaveTextContent(
        "/admin/dashboard",
      );
      expect(screen.getByTestId("is-restoring")).toHaveTextContent("false");
    });

    // Counterfactual to the 401 row: the supersession is about WRITE
    // ELIGIBILITY, not just the failure branch — a stale probe that succeeds
    // with the pre-login session must not overwrite the newly committed user.
    it("does not let a stale anonymous probe's success overwrite the committed login user", async () => {
      const meProbe = deferred<Response>();
      const loginCall = deferred<Response>();
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockImplementation((input: RequestInfo | URL) =>
            String(input).includes("/api/auth/login")
              ? loginCall.promise
              : meProbe.promise,
          ),
      );

      renderWithRestore();

      await waitFor(() => {
        expect(screen.getByTestId("is-restoring")).toHaveTextContent("true");
      });

      await act(async () => {
        await userEvent.click(screen.getByText("login"));
      });
      await act(async () => {
        loginCall.resolve(jsonResponse(adminUser));
      });
      expect(screen.getByTestId("user-name")).toHaveTextContent("管理员");

      // The stale probe answers with the pre-login session (a different user).
      await act(async () => {
        meProbe.resolve(jsonResponse(teacherUser));
      });

      expect(screen.getByTestId("user-name")).toHaveTextContent("管理员");
      expect(screen.getByTestId("is-restoring")).toHaveTextContent("false");
    });

    // The logout acceptance row (#1054): a logout commit supersedes the
    // anonymous-era probe symmetrically. Its late success must not resurrect
    // the session — the logout already cleared the cookie, so a resurrected
    // user would be a cookie-less phantom identity.
    it("does not let a stale anonymous probe resurrect the session after logout commits", async () => {
      const meProbe = deferred<Response>();
      const logoutCall = deferred<Response>();
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockImplementation((input: RequestInfo | URL) =>
            String(input).includes("/api/auth/logout")
              ? logoutCall.promise
              : meProbe.promise,
          ),
      );

      renderWithRestore();

      await waitFor(() => {
        expect(screen.getByTestId("is-restoring")).toHaveTextContent("true");
      });

      await act(async () => {
        await userEvent.click(screen.getByText("logout"));
      });
      await act(async () => {
        logoutCall.resolve(new Response(null, { status: 204 }));
      });

      // Logout committed: anonymous and back on /login.
      expect(screen.getByTestId("user-name")).toHaveTextContent("未登录");
      expect(screen.getByTestId("current-path")).toHaveTextContent("/login");

      // The stale probe's success must not restore the session.
      await act(async () => {
        meProbe.resolve(jsonResponse(adminUser));
      });

      expect(screen.getByTestId("user-name")).toHaveTextContent("未登录");
      expect(screen.getByTestId("is-restoring")).toHaveTextContent("false");
    });

    it("anonymous first load: probe 401 leaves the visitor logged out with restore settled", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(unauthorizedResponse()));

      renderWithRestore();

      await waitFor(() => {
        expect(screen.getByTestId("is-restoring")).toHaveTextContent("false");
      });
      expect(screen.getByTestId("user-name")).toHaveTextContent("未登录");
    });

    // A reload after the session ended server-side (staff recovery approval,
    // expiry): the tab still knows which lifecycle its session had, and the
    // restore probe's 401 is the request that reports the end. An anonymous
    // probe means "not restored", not "ended by logout" — erasing the
    // principal here would send a reloaded credential session to the account
    // login, the page it can never leave.
    it("an anonymous probe does not erase the tab's last known principal", async () => {
      setSessionPrincipal("candidate_session");
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(unauthorizedResponse()));

      renderWithRestore();

      await waitFor(() => {
        expect(screen.getByTestId("is-restoring")).toHaveTextContent("false");
      });
      expect(screen.getByTestId("user-name")).toHaveTextContent("未登录");
      expect(getSessionPrincipal()).toBe("candidate_session");
    });

    it("probe 200 restores the session", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(jsonResponse(adminUser)),
      );

      renderWithRestore();

      await waitFor(() => {
        expect(screen.getByTestId("user-name")).toHaveTextContent("管理员");
      });
      expect(screen.getByTestId("is-restoring")).toHaveTextContent("false");
    });
  });

  describe("useAuthContext", () => {
    it("throws when used outside AuthProvider", () => {
      const consoleSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});

      expect(() => {
        render(
          <MemoryRouter>
            <AuthProbe />
          </MemoryRouter>,
        );
      }).toThrow("useAuth must be used within AuthProvider");

      consoleSpy.mockRestore();
    });
  });
});
