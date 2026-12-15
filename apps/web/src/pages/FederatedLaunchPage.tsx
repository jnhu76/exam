import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import type {
  FederatedLaunchRequest,
  FederatedLaunchResponse,
} from "@exam/contracts";
import { BrandHeader } from "@/components/layout/BrandHeader";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { PageContainer } from "@/components/shared/PageContainer";
import { InlineErrorBanner } from "@/components/shared/InlineErrorBanner";
import { ApiError, api } from "@/lib/api";
import { getApiErrorMessage } from "@/lib/apiErrors";
import { routes } from "@/lib/routes";

/**
 * Public federated launch entry (ADR-031 D7 :1247-1252, #645).
 *
 * A ONE-TIME LaunchGrant issued by the upstream system is the admission
 * proof, so this page is anonymous: the grant is submitted in the request
 * body and the resulting admission session arrives only as an HttpOnly
 * cookie.
 *
 * PROTOCOL (frozen): the upstream system lands here with `#grant=<grant>` in
 * the URL FRAGMENT; the fragment is read once, then immediately cleared from
 * the address bar — before any network activity. A `?grant=` query parameter
 * is never read: query strings can reach server/proxy logs, the fragment
 * cannot (ADR-031 I4 :349-351).
 *
 * The whole-page navigation after a successful launch is deliberate: the
 * session arrived as a cookie, and the exam shell's AuthProvider restores it
 * on a fresh document load. An in-SPA navigate would still hold `user: null`
 * and bounce the candidate back to the login landing. The response `examId`
 * is the only navigation anchor (D7 :1249-1251).
 */
export function FederatedLaunchPage() {
  const { t } = useTranslation();
  const location = useLocation();
  const [error, setError] = useState<string | null>(null);
  const grantConsumed = useRef(false);

  useEffect(() => {
    if (grantConsumed.current) return;
    grantConsumed.current = true;
    const fragment = location.hash.startsWith("#")
      ? location.hash.slice(1)
      : "";
    if (!fragment) return;
    const grant = new URLSearchParams(fragment).get("grant");
    if (!grant) return;
    // Clear the credential-bearing fragment from the address bar BEFORE the
    // grant is submitted (D7 :1248-1249) — the erase must not wait on the
    // network outcome.
    window.history.replaceState(
      null,
      "",
      `${location.pathname}${location.search}`,
    );
    const launch = async () => {
      try {
        const result = await api.post<
          FederatedLaunchResponse,
          FederatedLaunchRequest
        >("/api/federation/launch", { grant });
        window.location.assign(routes.exam.start(result.examId));
      } catch (err) {
        setError(resolveError(err));
      }
    };
    void launch();
  }, [location.hash, location.pathname, location.search]);

  function resolveError(err: unknown): string {
    if (err instanceof ApiError) {
      if (err.status === 0) return t("auth.federatedLaunch.networkError");
      if (err.code === "LAUNCH_GRANT_INVALID") {
        // Unknown issuer / bad signature / expired / replayed / in-transaction
        // refusal all share ONE server response on purpose; never try to tell
        // them apart (ADR-031 D4.2 :1026-1030).
        return t("auth.federatedLaunch.grantInvalid");
      }
    }
    return getApiErrorMessage(err, t, t("auth.federatedLaunch.failed"));
  }

  return (
    <main
      data-testid="federated-launch-layout"
      className="flex min-h-screen items-center justify-center bg-background p-4 sm:p-6"
    >
      <PageContainer role="auth">
        <Card className="w-full">
          <CardHeader>
            <BrandHeader textClassName="text-foreground" />
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div className="space-y-1">
                <h1 className="type-page-title min-w-0 break-words">
                  {t("auth.federatedLaunch.title")}
                </h1>
                <p className="type-body">
                  {t("auth.federatedLaunch.description")}
                </p>
              </div>
              {error && <InlineErrorBanner>{error}</InlineErrorBanner>}
            </div>
          </CardContent>
        </Card>
      </PageContainer>
    </main>
  );
}
