import { useTranslation } from "react-i18next";
import { BrandHeader } from "@/components/layout/BrandHeader";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { PageContainer } from "@/components/shared/PageContainer";

/**
 * Public end state of a candidate credential session — roster or provisional
 * (ADR-030 D3 / ADR-031 D3).
 *
 * Reached whenever such a session ends — by the candidate's own logout, or
 * by the 401 that follows a staff revocation or expiry. A credential session
 * has no account: nothing here could sign it in again, so the page offers no
 * form on purpose. Re-entry is the staff-verified recovery (ADR-030 D3 /
 * ADR-031 D2.7).
 *
 * The page reads no session state (the session is already gone when it
 * renders), which keeps it truthful for both triggers that lead here.
 */
export function AdmissionSessionEndedPage() {
  const { t } = useTranslation();
  return (
    <main
      data-testid="admission-session-ended-layout"
      className="flex min-h-screen items-center justify-center bg-background p-4 sm:p-6"
    >
      <PageContainer role="auth">
        <Card className="w-full">
          <CardHeader>
            <BrandHeader textClassName="text-foreground" />
          </CardHeader>
          <CardContent>
            <div className="space-y-4" data-testid="admission-session-ended">
              <h1 className="type-page-title min-w-0 break-words">
                {t("auth.admissionEnded.title")}
              </h1>
              <p className="type-body">
                {t("auth.admissionEnded.description")}
              </p>
              <p className="type-secondary">
                {t("auth.admissionEnded.reentry")}
              </p>
            </div>
          </CardContent>
        </Card>
      </PageContainer>
    </main>
  );
}
