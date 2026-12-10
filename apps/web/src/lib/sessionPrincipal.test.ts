import { afterEach, describe, expect, it, vi } from "vitest";
import { getSessionPrincipal, setSessionPrincipal } from "./sessionPrincipal";

/**
 * ADR-030 D3 (2026-12-10 revision): the landing of an unauthenticated tab is
 * derived from the SERVER's 401 code, not from a tab-scoped storage marker.
 * A reloaded credential session gets `ADMISSION_SESSION_ENDED` on its first
 * request, which is sufficient to land on `/admission/ended`; the in-memory
 * principal only serves same-page decisions (client-events suppression and
 * the logout navigation race).
 */
describe("session principal registry (no storage guessing)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
    window.sessionStorage.clear();
    setSessionPrincipal(null);
  });

  async function reloadedRegistry(): Promise<
    typeof import("./sessionPrincipal")
  > {
    vi.resetModules();
    return import("./sessionPrincipal");
  }

  async function reloadedApi(): Promise<typeof import("./api")> {
    vi.resetModules();
    return import("./api");
  }

  it("keeps the tab's last known principal in memory", () => {
    setSessionPrincipal("candidate_session");
    expect(getSessionPrincipal()).toBe("candidate_session");
    setSessionPrincipal("user");
    expect(getSessionPrincipal()).toBe("user");
    setSessionPrincipal(null);
    expect(getSessionPrincipal()).toBeNull();
  });

  it("writes nothing to sessionStorage", () => {
    setSessionPrincipal("candidate_session");
    expect(window.sessionStorage.length).toBe(0);
    setSessionPrincipal("user");
    expect(window.sessionStorage.length).toBe(0);
  });

  it("derives the landing from the server code, surviving a reload", async () => {
    setSessionPrincipal("candidate_session");
    const registry = await reloadedRegistry();

    // The fresh module has no memory, but the code is sufficient.
    expect(registry.getSessionPrincipal()).toBeNull();
    expect(registry.unauthenticatedLanding("ADMISSION_SESSION_ENDED")).toBe(
      "/admission/ended",
    );
    expect(registry.unauthenticatedLanding("AUTH_REQUIRED")).toBe("/login");
  });

  it("uses the in-memory principal when no code exists (logout race)", async () => {
    setSessionPrincipal("candidate_session");
    const registry = await reloadedRegistry();
    registry.setSessionPrincipal("candidate_session");
    expect(registry.unauthenticatedLanding()).toBe("/admission/ended");

    registry.setSessionPrincipal("user");
    expect(registry.unauthenticatedLanding()).toBe("/login");
  });

  it("lands a reloaded credential session's coded 401 on the ended page", async () => {
    setSessionPrincipal("candidate_session");
    const { api, setNavigate } = await reloadedApi();
    const navigateMock = vi.fn();
    setNavigate(navigateMock);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              code: "ADMISSION_SESSION_ENDED",
              message: "ended",
              requestId: "r1",
            },
          }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    await expect(api.get("/api/auth/me")).rejects.toThrow();

    expect(navigateMock).toHaveBeenCalledWith("/admission/ended");
  });

  it("keeps an account 401 on the login page", async () => {
    const { api, setNavigate } = await reloadedApi();
    const navigateMock = vi.fn();
    setNavigate(navigateMock);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 401 })),
    );

    await expect(api.get("/api/me")).rejects.toThrow();
    expect(navigateMock).toHaveBeenCalledWith("/login");
  });

  it("never navigates on the account-only client-events 401", async () => {
    const { api, setNavigate } = await reloadedApi();
    const navigateMock = vi.fn();
    setNavigate(navigateMock);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              code: "ADMISSION_SESSION_ENDED",
              message: "ended",
              requestId: "r1",
            },
          }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    await expect(
      api.post("/api/client-events", { events: [] }),
    ).rejects.toThrow();
    expect(navigateMock).not.toHaveBeenCalled();
  });
});
