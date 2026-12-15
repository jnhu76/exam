import { useEffect } from "react";
import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
} from "react-router";
import { Toaster } from "@/components/ui/sonner";
import { AdminLayout } from "@/components/layout/AdminLayout";
import { BrandProvider, useBranding } from "@/components/layout/BrandProvider";
import { ExamLayout } from "@/components/layout/ExamLayout";
import { AuthProvider } from "@/contexts/AuthContext";
import { useAuth } from "@/hooks/useAuth";
import { DateTimeProvider } from "@/contexts/DateTimeContext";
import { ProductProjectionProvider } from "@/contexts/ProductProjectionContext";
import { ErrorBoundary } from "@/components/shared/ErrorBoundary";
import { getDocumentTitle } from "@/lib/pageMeta";
import { LoginPage } from "@/pages/LoginPage";
import { LaunchpadPage } from "@/pages/LaunchpadPage";
import { InviteAcceptPage } from "@/pages/InviteAcceptPage";
import { ForgotPasswordPage } from "@/pages/ForgotPasswordPage";
import { ResetPasswordPage } from "@/pages/ResetPasswordPage";
import { AdmissionSessionEndedPage } from "@/pages/AdmissionSessionEndedPage";
import { AdmissionRedeemPage } from "@/pages/AdmissionRedeemPage";
import { FederatedLaunchPage } from "@/pages/FederatedLaunchPage";
import { PlaceholderPage } from "@/pages/PlaceholderPage";
import { SettingsPage } from "@/pages/admin/SettingsPage";
import { CandidateFieldsPage } from "@/pages/admin/CandidateFieldsPage";
import { UsersPage } from "@/pages/admin/UsersPage";
import { CandidatesPage } from "@/pages/admin/CandidatesPage";
import { CoursePage } from "@/pages/admin/CoursePage";
import { QuestionPage } from "@/pages/admin/QuestionPage";
import { QuestionEditPage } from "@/pages/admin/QuestionEditPage";
import { QuestionImportPage } from "@/pages/admin/QuestionImportPage";
import { ExamPage } from "@/pages/admin/ExamPage";
import { ExamCreatePage } from "@/pages/admin/ExamCreatePage";
import { ExamDetailPage } from "@/pages/admin/ExamDetailPage";
import { AdmissionConsolePage } from "@/pages/admin/AdmissionConsolePage";
import { ExamEditPage } from "@/pages/admin/ExamEditPage";
import { ExamProfilePage } from "@/pages/admin/ExamProfilePage";
import { ExamProfileEditPage } from "@/pages/admin/ExamProfileEditPage";
import { ExamListPage } from "@/pages/exam/ExamListPage";
import { ExamSettingsPage } from "@/pages/exam/ExamSettingsPage";
import { StartExamPage } from "@/pages/exam/StartExamPage";
import { TakeExamPage } from "@/pages/exam/TakeExamPage";
import { ResultPage } from "@/pages/exam/ResultPage";
import { ScoreListPage } from "@/pages/admin/ScoreListPage";
import { ResultsOverviewPage } from "@/pages/admin/ResultsOverviewPage";
import { AttemptDetailPageRoute } from "@/pages/admin/AttemptDetailPage";
import { ProctorDashboardPageRoute } from "@/pages/admin/ProctorDashboardPage";
import { ExamMonitoringPage } from "@/pages/admin/ExamMonitoringPage";
import { ProctorWorkspacePage } from "@/pages/admin/ProctorWorkspacePage";
import { DashboardPage } from "@/pages/admin/DashboardPage";
import { SystemDiagnosticsPage } from "@/pages/admin/SystemDiagnosticsPage";
import { OperationsPage } from "@/pages/admin/OperationsPage";
import { GradingQueuePage } from "@/pages/admin/GradingQueuePage";
import { GradingDetailPageRoute } from "@/pages/admin/GradingDetailPage";
import { AuditLogPage } from "@/pages/admin/AuditLogPage";
import { PermissionRegistryPage } from "@/pages/admin/PermissionRegistryPage";
import { ImportLogsPage } from "@/pages/admin/ImportLogsPage";
import { RecoveryQueuePage } from "@/pages/admin/RecoveryQueuePage";
import { RecoveryIncidentDetailPage } from "@/pages/admin/RecoveryIncidentDetailPage";
import { RecoveryAttemptDetailPage } from "@/pages/admin/RecoveryAttemptDetailPage";
import { RecoveryExamDetailPage } from "@/pages/admin/RecoveryExamDetailPage";
import { ProctorRecoveryPage } from "@/pages/admin/ProctorRecoveryPage";
import { ProctorRecoveryIncidentDetailPage } from "@/pages/admin/ProctorRecoveryIncidentDetailPage";
import { adminLandingPath } from "@/lib/capabilities";

export function AdminIndexRoute() {
  const { user } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  const landingPath = adminLandingPath(user);
  return landingPath ? (
    <Navigate to={landingPath} replace />
  ) : (
    <PlaceholderPage />
  );
}

/** Top-level route definitions for admin, candidate exam, and login views. */
export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/launchpad" element={<LaunchpadPage />} />
      <Route path="/invite/accept" element={<InviteAcceptPage />} />
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />
      <Route path="/admission/ended" element={<AdmissionSessionEndedPage />} />
      <Route path="/admission/redeem" element={<AdmissionRedeemPage />} />
      <Route path="/launch" element={<FederatedLaunchPage />} />
      <Route path="/admin" element={<AdminLayout />}>
        <Route index element={<AdminIndexRoute />} />
        <Route path="dashboard" element={<DashboardPage />} />
        <Route path="system" element={<SystemDiagnosticsPage />} />
        <Route path="operations" element={<OperationsPage />} />
        <Route
          path="diagnostics"
          element={<Navigate to="/admin/system" replace />}
        />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="candidate-fields" element={<CandidateFieldsPage />} />
        <Route path="users" element={<UsersPage />} />
        <Route path="candidates" element={<CandidatesPage />} />
        <Route path="courses" element={<CoursePage />} />
        <Route path="questions" element={<QuestionPage />} />
        <Route path="questions/new" element={<QuestionEditPage />} />
        <Route path="questions/:id/edit" element={<QuestionEditPage />} />
        <Route path="questions/import" element={<QuestionImportPage />} />
        <Route path="exams" element={<ExamPage />} />
        <Route path="exams/new" element={<ExamCreatePage />} />
        <Route path="exams/:id" element={<ExamDetailPage />} />
        <Route path="exams/:id/admission" element={<AdmissionConsolePage />} />
        <Route path="exams/:id/edit" element={<ExamEditPage />} />
        <Route path="exams/:id/scores" element={<ScoreListPage />} />
        <Route path="exam-profiles" element={<ExamProfilePage />} />
        <Route path="exam-profiles/new" element={<ExamProfileEditPage />} />
        <Route
          path="exam-profiles/:id/edit"
          element={<ExamProfileEditPage />}
        />
        <Route
          path="exams/:id/proctor"
          element={<ProctorDashboardPageRoute />}
        />
        <Route path="proctor" element={<ProctorWorkspacePage />} />
        <Route
          path="exams/:id/proctor/monitor"
          element={<ExamMonitoringPage />}
        />
        <Route path="results" element={<ResultsOverviewPage />} />
        <Route path="grading-queue" element={<GradingQueuePage />} />
        <Route path="grading-queue/:id" element={<GradingDetailPageRoute />} />
        <Route path="audit-logs" element={<AuditLogPage />} />
        <Route path="permissions" element={<PermissionRegistryPage />} />
        <Route path="import-logs" element={<ImportLogsPage />} />
        <Route path="attempts/:id" element={<AttemptDetailPageRoute />} />
        <Route path="recovery" element={<RecoveryQueuePage />} />
        <Route
          path="recovery/incidents/:incidentId"
          element={<RecoveryIncidentDetailPage />}
        />
        <Route
          path="recovery/attempts/:attemptId"
          element={<RecoveryAttemptDetailPage />}
        />
        <Route
          path="recovery/exams/:examId"
          element={<RecoveryExamDetailPage />}
        />
        <Route path="proctor/recovery" element={<ProctorRecoveryPage />} />
        <Route
          path="proctor/recovery/incidents/:incidentId"
          element={<ProctorRecoveryIncidentDetailPage />}
        />
        <Route path="*" element={<PlaceholderPage />} />
      </Route>
      <Route path="/exam" element={<ExamLayout />}>
        <Route index element={<Navigate to="/exam/list" replace />} />
        <Route path="list" element={<ExamListPage />} />
        <Route path="settings" element={<ExamSettingsPage />} />
        <Route path=":examId/start" element={<StartExamPage />} />
        <Route path=":attemptId/take" element={<TakeExamPage />} />
        <Route path=":attemptId/result" element={<ResultPage />} />
        <Route path="*" element={<PlaceholderPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/login" replace />} />
    </Routes>
  );
}

/** Synchronizes the document title with the current route and branding. */
export function AppTitle() {
  const location = useLocation();
  const branding = useBranding();

  useEffect(() => {
    document.title = getDocumentTitle(location.pathname, branding.productName);
  }, [branding.productName, location.pathname]);

  return null;
}

/**
 * Root application component. Wraps the app in ErrorBoundary, BrowserRouter,
 * BrandProvider, and AuthProvider, then renders routes and the toast layer.
 */
export default function App() {
  return (
    <ErrorBoundary>
      <BrowserRouter>
        <BrandProvider loadRemote>
          <AuthProvider restoreSession>
            <DateTimeProvider>
              {/* Deployment product ceiling (ADR-022 Phase 3): one fetch for
                the whole shell; consumers prune NEW-commitment surfaces via
                allows(). Obligation faces never consult it. */}
              <ProductProjectionProvider>
                <AppTitle />
                <AppRoutes />
                <Toaster />
              </ProductProjectionProvider>
            </DateTimeProvider>
          </AuthProvider>
        </BrandProvider>
      </BrowserRouter>
    </ErrorBoundary>
  );
}
