import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import type {
  RedeemAdmissionCredentialRequest,
  RedeemAdmissionCredentialResponse,
} from "@exam/contracts";
import { BrandHeader } from "@/components/layout/BrandHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/shared/PageContainer";
import { Field, FieldGroup } from "@/components/shared/FieldGroup";
import { FieldError } from "@/components/shared/FieldError";
import { InlineErrorBanner } from "@/components/shared/InlineErrorBanner";
import { ApiError, api } from "@/lib/api";
import { getApiErrorMessage } from "@/lib/apiErrors";
import { routes } from "@/lib/routes";

/**
 * Public credential redemption (ADR-030 D3, #645).
 *
 * A ONE-TIME high-entropy credential is the admission proof, so this page is
 * anonymous: the staff-issued code is submitted in the request body and the
 * resulting `admission-session` token arrives only as an HttpOnly cookie.
 *
 * PROTOCOL (frozen): a QR code lands here with `#code=<credential>` in the URL
 * FRAGMENT; the fragment is never sent to the server and is cleared from the
 * address bar immediately after it is read. A `?code=` query parameter is
 * never read — query strings can reach server/proxy logs, the fragment cannot.
 *
 * The whole-page navigation after redemption is deliberate: the session
 * arrived as a cookie, and the exam shell's AuthProvider restores it on a
 * fresh document load. An in-SPA navigate would still hold `user: null` and
 * bounce the candidate back to the login landing.
 */
export function AdmissionRedeemPage() {
  const { t } = useTranslation();
  const location = useLocation();
  const [code, setCode] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const fragmentConsumed = useRef(false);

  useEffect(() => {
    if (fragmentConsumed.current) return;
    fragmentConsumed.current = true;
    const fragment = location.hash.startsWith("#")
      ? location.hash.slice(1)
      : "";
    if (!fragment) return;
    const fragmentCode = new URLSearchParams(fragment).get("code");
    if (!fragmentCode) return;
    setCode(fragmentCode);
    // Clear the credential-bearing fragment before the candidate interacts.
    window.history.replaceState(
      null,
      "",
      `${location.pathname}${location.search}`,
    );
  }, [location.hash, location.pathname, location.search]);

  function resolveError(err: unknown): string {
    if (err instanceof ApiError) {
      if (err.status === 0) return t("auth.admissionRedeem.networkError");
      if (err.code === "RESOURCE_CONFLICT") {
        // Unknown / consumed / revoked / expired / disabled all share ONE
        // server response on purpose; never try to tell them apart.
        return t("auth.admissionRedeem.invalidCredential");
      }
    }
    return getApiErrorMessage(err, t, t("auth.admissionRedeem.failed"));
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = code.trim();
    if (!token) {
      setFieldError(t("auth.admissionRedeem.codeRequired"));
      return;
    }
    setFieldError(null);
    setError(null);
    setSubmitting(true);
    try {
      const result = await api.post<
        RedeemAdmissionCredentialResponse,
        RedeemAdmissionCredentialRequest
      >("/api/admission-sessions/redeem", { token });
      window.location.assign(routes.exam.start(result.examId));
    } catch (err) {
      setError(resolveError(err));
      setSubmitting(false);
    }
  }

  return (
    <main
      data-testid="admission-redeem-layout"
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
                  {t("auth.admissionRedeem.title")}
                </h1>
                <p className="type-body">
                  {t("auth.admissionRedeem.description")}
                </p>
              </div>
              {error && <InlineErrorBanner>{error}</InlineErrorBanner>}
              <form onSubmit={(event) => void handleSubmit(event)} noValidate>
                <FieldGroup>
                  <Field>
                    <Label htmlFor="admission-redeem-code">
                      {t("auth.admissionRedeem.codeLabel")}
                    </Label>
                    <Input
                      id="admission-redeem-code"
                      name="code"
                      value={code}
                      placeholder={t("auth.admissionRedeem.codePlaceholder")}
                      autoComplete="one-time-code"
                      spellCheck={false}
                      autoFocus
                      disabled={submitting}
                      aria-invalid={fieldError !== null}
                      aria-describedby={
                        fieldError ? "admission-redeem-code-error" : undefined
                      }
                      onChange={(event) => {
                        setCode(event.target.value);
                        if (fieldError) setFieldError(null);
                        if (error) setError(null);
                      }}
                    />
                    <FieldError id="admission-redeem-code-error">
                      {fieldError}
                    </FieldError>
                  </Field>
                  <Button type="submit" disabled={submitting}>
                    {submitting
                      ? t("auth.admissionRedeem.submitting")
                      : t("auth.admissionRedeem.submit")}
                  </Button>
                </FieldGroup>
              </form>
            </div>
          </CardContent>
        </Card>
      </PageContainer>
    </main>
  );
}
