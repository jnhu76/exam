import { afterEach, describe, expect, it, vi } from "vitest";
import { setSessionPrincipal } from "./sessionPrincipal";

/**
 * A full page reload re-creates every module, so a registry that lives only
 * in memory forgets which lifecycle the tab's session had at exactly the
 * wrong moment: the first request after the reload is the one that learns
 * the session was revoked or expired server-side (ADR-030 D3). These cases
 * re-instantiate the modules the way a reload does.
 */
describe("session principal registry across a page reload (#645)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
    window.sessionStorage.clear();
    setSessionPrincipal(null);
  });

  /** The registry as a reload re-creates it (fresh module, same tab). */
  async function reloadedRegistry(): Promise<
    typeof import("./sessionPrincipal")
  > {
    vi.resetModules();
    return import("./sessionPrincipal");
  }

  /** The api client as a reload re-creates it (fresh module, same tab). */
  async function reloadedApi(): Promise<typeof import("./api")> {
    vi.resetModules();
    return import("./api");
  }

  it("keeps the tab's last known principal", async () => {
    setSessionPrincipal("candidate_session");

    const registry = await reloadedRegistry();

    expect(registry.getSessionPrincipal()).toBe("candidate_session");
  });

  // The next known session replaces it: after an account signs in in the
  // same tab, a reload must land an unauthenticated request on the account's
  // page again — the credential marker is gone.
  it("is replaced by the next known session", async () => {
    setSessionPrincipal("candidate_session");
    setSessionPrincipal("user");

    const registry = await reloadedRegistry();

    expect(registry.unauthenticatedLanding()).toBe("/login");
  });

  it("names the landing of each lifecycle", async () => {
    setSessionPrincipal("candidate_session");
    const credential = await reloadedRegistry();

    setSessionPrincipal("user");
    const account = await reloadedRegistry();
    setSessionPrincipal(null);
    const anonymous = await reloadedRegistry();

    expect(credential.unauthenticatedLanding()).toBe("/admission/ended");
    expect(account.unauthenticatedLanding()).toBe("/login");
    expect(anonymous.unauthenticatedLanding()).toBe("/login");
  });

  // Only the non-default fact is persisted. An account's landing is the
  // default one, so an account tab leaves the tab's session storage
  // untouched — other features key that storage by name and own their key
  // count.
  it("persists exactly the credential marker and nothing for an account", () => {
    setSessionPrincipal("candidate_session");
    expect(window.sessionStorage.length).toBe(1);

    setSessionPrincipal("user");
    expect(window.sessionStorage.length).toBe(0);
  });

  it("ignores a stored marker outside the principal vocabulary", async () => {
    window.sessionStorage.setItem("exam.credentialSession", "superadmin");

    const registry = await reloadedRegistry();

    expect(registry.getSessionPrincipal()).toBeNull();
  });

  it("stays a plain in-memory registry while the tab's session storage is blocked", async () => {
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(blocked);

    const registry = await reloadedRegistry();
    registry.setSessionPrincipal("user");

    expect(registry.getSessionPrincipal()).toBe("user");
    expect(() => registry.setSessionPrincipal(null)).not.toThrow();
    expect(registry.getSessionPrincipal()).toBeNull();
  });

  // The regression itself: a credential session ended server-side (staff
  // recovery approval, expiry) comes back as a 401 on the first request
  // after the reload — the api layer's redirect must still know which page
  // that lifecycle ends on.
  it("lands a reloaded credential session's 401 on the session-ended page, not the account login", async () => {
    setSessionPrincipal("candidate_session");
    const { api, setNavigate } = await reloadedApi();
    const navigateMock = vi.fn();
    setNavigate(navigateMock);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 401 })),
    );

    await expect(api.get("/api/auth/me")).rejects.toThrow("401");

    expect(navigateMock).toHaveBeenCalledWith("/admission/ended");
  });
});
