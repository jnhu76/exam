import { useEffect, useState } from "react";
import { useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Permission } from "@exam/authz";
import type {
  AdmissionConsoleCredential,
  AdmissionConsoleLease,
  AdmissionConsoleRosterEntry,
  AdmissionConsoleSession,
  IssueAdmissionCredentialRequest,
  IssuedAdmissionCredential,
  LeaseTakeoverStaffRequest,
} from "@exam/contracts";
import { useAuth } from "@/hooks/useAuth";
import { api } from "@/lib/api";
import { getApiErrorMessage } from "@/lib/apiErrors";
import { can } from "@/lib/capabilities";
import { createContextSafeUuid } from "@/lib/uuid";
import { useProductDateTime } from "@/contexts/DateTimeContext";
import { useProductProjection } from "@/contexts/ProductProjectionContext";
import {
  admissionCredentialIdText,
  admissionShortCodeText,
  admissionSourceLabelKey,
  resolveAdmissionConsoleActions,
} from "@/lib/admissionConsoleProvisional";
import { PageHeader } from "@/components/shared/PageHeader";
import { PageContainer } from "@/components/shared/PageContainer";
import { PageSection } from "@/components/shared/PageSection";
import { LoadingState } from "@/components/shared/LoadingState";
import { ErrorState } from "@/components/shared/ErrorState";
import { StatusBadge } from "@/components/shared/StatusBadge";
import type { StatusKey } from "@/lib/statusMeta";
import {
  DesktopDataTable,
  type DataViewColumnDef,
} from "@/components/shared/DesktopDataTable";
import { DataTableOverflowText } from "@/components/shared/DataTableContract";
import { DataTableShell } from "@/components/shared/DataTableShell";
import { Field, FieldGroup } from "@/components/shared/FieldGroup";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/**
 * Exam-scoped admission console (ADR-030 D6, ADR-031 D2, #645).
 *
 * READ model: the four existing AdmissionConsole endpoints, each fetched only
 * when the actor holds that endpoint's backend read capability — an actor
 * without the capability never issues a request the server would 403. The
 * session read follows `ExamAdmissionSessionView`, separately from the
 * `ExamAdmissionSessionRevoke` action (ADR-031 D2.7).
 *
 * WRITE surface: every command is rendered only under its own capability
 * (issue/reissue credential, revoke credential, revoke session, approve a
 * recovery request, authorize a device handoff). Provisional ticket issuance
 * additionally requires the deployment's `admission.provisional` product
 * ceiling (ADR-031 D2.3/D11.1). The backend remains the authorization
 * authority; this page is UX gating only.
 *
 * Recovery approval and device handoff take a request id the candidate relays
 * from their own device: the four AdmissionConsole reads expose roster,
 * credential, session and lease state but no pending-request list, so the
 * operator enters that non-bearer locator out-of-band.
 */

const ROSTER_STATUS_KEY: Record<
  AdmissionConsoleRosterEntry["status"],
  StatusKey
> = {
  registered: "admissionRegistered",
  claimed: "admissionClaimed",
  revoked: "admissionRevoked",
};

const CREDENTIAL_STATUS_KEY: Record<
  AdmissionConsoleCredential["status"],
  StatusKey
> = {
  issued: "admissionIssued",
  consumed: "admissionConsumed",
  revoked: "admissionRevoked",
  expired: "expired",
};

const SESSION_STATUS_KEY: Record<AdmissionConsoleSession["status"], StatusKey> =
  {
    active: "admissionSessionActive",
    revoked: "admissionRevoked",
    expired: "expired",
    ended: "admissionEnded",
  };

function snapshotName(snapshot: Record<string, unknown>): string {
  const name = snapshot.name;
  return typeof name === "string" && name.trim().length > 0 ? name : "—";
}

export function AdmissionConsolePage() {
  const { t } = useTranslation();
  const { id: examId } = useParams<{ id: string }>();
  const { user } = useAuth();
  const dateTime = useProductDateTime();
  const { allows } = useProductProjection();

  const canManageRoster =
    user !== null && can(user, Permission.ExamRosterManage);
  const canManageCredentials =
    user !== null && can(user, Permission.ExamAdmissionCredentialRevoke);
  const canViewSessions =
    user !== null && can(user, Permission.ExamAdmissionSessionView);
  const canRevokeSessions =
    user !== null && can(user, Permission.ExamAdmissionSessionRevoke);
  const canReadLeases =
    user !== null && can(user, Permission.AttemptDeviceTakeover);
  const canIssueCredential =
    user !== null && can(user, Permission.ExamAdmissionCredentialIssue);
  const canApproveRecovery =
    user !== null && can(user, Permission.ExamAdmissionSessionReissue);
  const canAuthorizeTakeover =
    user !== null && can(user, Permission.AttemptDeviceTakeover);

  const {
    issueProvisionalTicket,
    viewSessions,
    revokeSessions,
    approveRecovery: approveRecoveryByAction,
  } = resolveAdmissionConsoleActions({
    canIssueCredential,
    canViewSessions,
    canRevokeSessions,
    canApproveRecovery,
    allowsProvisionalAdmission: allows("admission.provisional"),
  });

  const [roster, setRoster] = useState<AdmissionConsoleRosterEntry[]>([]);
  const [credentials, setCredentials] = useState<AdmissionConsoleCredential[]>(
    [],
  );
  const [sessions, setSessions] = useState<AdmissionConsoleSession[]>([]);
  const [leases, setLeases] = useState<AdmissionConsoleLease[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  const [issuingEntryId, setIssuingEntryId] = useState<string | null>(null);
  const [issuingProvisional, setIssuingProvisional] = useState(false);
  const [issuedToken, setIssuedToken] = useState<string | null>(null);
  const [issueReplay, setIssueReplay] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const [recoveryRequestId, setRecoveryRequestId] = useState("");
  const [recoveryBasis, setRecoveryBasis] = useState("");
  const [approvingRecovery, setApprovingRecovery] = useState(false);

  const [takeoverTarget, setTakeoverTarget] =
    useState<AdmissionConsoleLease | null>(null);
  const [takeoverRequestId, setTakeoverRequestId] = useState("");
  const [takeoverBasis, setTakeoverBasis] = useState("");
  const [submittingTakeover, setSubmittingTakeover] = useState(false);

  function reload() {
    setReloadToken((value) => value + 1);
  }

  useEffect(() => {
    if (!examId) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    const base = `/api/exams/${examId}`;
    const jobs: Promise<void>[] = [];
    if (canManageRoster) {
      jobs.push(
        api
          .get<AdmissionConsoleRosterEntry[]>(`${base}/roster`)
          .then((data) => {
            if (!cancelled) setRoster(data);
          }),
      );
    }
    if (canManageCredentials) {
      jobs.push(
        api
          .get<AdmissionConsoleCredential[]>(`${base}/admission-credentials`)
          .then((data) => {
            if (!cancelled) setCredentials(data);
          }),
      );
    }
    if (viewSessions) {
      jobs.push(
        api
          .get<AdmissionConsoleSession[]>(`${base}/admission-sessions`)
          .then((data) => {
            if (!cancelled) setSessions(data);
          }),
      );
    }
    if (canReadLeases) {
      jobs.push(
        api
          .get<AdmissionConsoleLease[]>(`${base}/attempt-leases`)
          .then((data) => {
            if (!cancelled) setLeases(data);
          }),
      );
    }
    Promise.all(jobs)
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoadError(
            getApiErrorMessage(
              error,
              t,
              t("admin.admissionConsole.toast.operationFailed"),
            ),
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    examId,
    canManageRoster,
    canManageCredentials,
    viewSessions,
    canReadLeases,
    reloadToken,
    t,
  ]);

  function presentIssuedCredential(result: IssuedAdmissionCredential) {
    if (result.newlyIssued && result.token !== null) {
      setIssuedToken(result.token);
      setIssueReplay(false);
    } else {
      setIssuedToken(null);
      setIssueReplay(true);
    }
    toast.success(t("admin.admissionConsole.toast.credentialIssued"));
    reload();
  }

  async function issueCredential(rosterEntryId: string) {
    if (!examId) return;
    setIssuingEntryId(rosterEntryId);
    try {
      const result = await api.post<
        IssuedAdmissionCredential,
        IssueAdmissionCredentialRequest
      >(`/api/exams/${examId}/admission-credentials`, {
        rosterEntryId,
        operationId: createContextSafeUuid(),
        ttlSeconds: 3600,
      });
      presentIssuedCredential(result);
    } catch (error) {
      toast.error(
        getApiErrorMessage(
          error,
          t,
          t("admin.admissionConsole.toast.operationFailed"),
        ),
      );
    } finally {
      setIssuingEntryId(null);
    }
  }

  /**
   * Provisional (unrostered) ticket issuance (ADR-031 D2.3). The command is
   * the SAME endpoint with the discriminated `kind` branch; the ticket's raw
   * token is re-revealed only on the issuing request, exactly like the
   * roster form.
   */
  async function issueProvisionalCredential() {
    if (!examId) return;
    setIssuingProvisional(true);
    try {
      const result = await api.post<
        IssuedAdmissionCredential,
        IssueAdmissionCredentialRequest
      >(`/api/exams/${examId}/admission-credentials`, {
        kind: "provisional",
        operationId: createContextSafeUuid(),
        ttlSeconds: 3600,
      });
      presentIssuedCredential(result);
    } catch (error) {
      toast.error(
        getApiErrorMessage(
          error,
          t,
          t("admin.admissionConsole.toast.operationFailed"),
        ),
      );
    } finally {
      setIssuingProvisional(false);
    }
  }

  async function copyIssuedToken() {
    if (issuedToken === null) return;
    try {
      await navigator.clipboard.writeText(issuedToken);
      toast.success(t("admin.admissionConsole.issueDialog.copied"));
    } catch {
      // Clipboard is unavailable in plain-HTTP LAN deployments (an explicitly
      // supported shape). Tell the operator to copy the still-selectable
      // token manually instead of failing silently.
      toast.error(t("admin.admissionConsole.issueDialog.copyFailed"));
    }
  }

  async function revokeCredential(credentialId: string) {
    if (!examId) return;
    setRevokingId(credentialId);
    try {
      await api.delete(
        `/api/exams/${examId}/admission-credentials/${credentialId}`,
      );
      toast.success(t("admin.admissionConsole.toast.credentialRevoked"));
      reload();
    } catch (error) {
      toast.error(
        getApiErrorMessage(
          error,
          t,
          t("admin.admissionConsole.toast.operationFailed"),
        ),
      );
    } finally {
      setRevokingId(null);
    }
  }

  async function revokeSession(sessionId: string) {
    if (!examId) return;
    setRevokingId(sessionId);
    try {
      await api.delete(`/api/exams/${examId}/admission-sessions/${sessionId}`);
      toast.success(t("admin.admissionConsole.toast.sessionRevoked"));
      reload();
    } catch (error) {
      toast.error(
        getApiErrorMessage(
          error,
          t,
          t("admin.admissionConsole.toast.operationFailed"),
        ),
      );
    } finally {
      setRevokingId(null);
    }
  }

  async function approveRecovery() {
    if (
      !examId ||
      recoveryRequestId.trim().length === 0 ||
      recoveryBasis.trim().length === 0
    ) {
      return;
    }
    setApprovingRecovery(true);
    try {
      // ADR-031 D2.7: the operator states the verification basis; the
      // session comes from the request row and is never chosen here.
      await api.post(
        `/api/exams/${examId}/admission-sessions/recovery-requests/${recoveryRequestId.trim()}/approve`,
        { verificationBasis: recoveryBasis.trim() },
      );
      toast.success(t("admin.admissionConsole.recovery.approved"));
      setRecoveryRequestId("");
      setRecoveryBasis("");
      reload();
    } catch (error) {
      toast.error(
        getApiErrorMessage(
          error,
          t,
          t("admin.admissionConsole.toast.operationFailed"),
        ),
      );
    } finally {
      setApprovingRecovery(false);
    }
  }

  async function authorizeTakeover() {
    if (
      takeoverTarget === null ||
      takeoverRequestId.trim().length === 0 ||
      takeoverBasis.trim().length === 0
    ) {
      return;
    }
    setSubmittingTakeover(true);
    try {
      await api.post<unknown, LeaseTakeoverStaffRequest>(
        `/api/attempts/${takeoverTarget.attemptId}/lease/takeover`,
        {
          operationId: createContextSafeUuid(),
          mode: "handoff",
          expectedGeneration: takeoverTarget.leaseGeneration,
          requestId: takeoverRequestId.trim(),
          basis: takeoverBasis.trim(),
        },
      );
      toast.success(t("admin.admissionConsole.toast.takeoverApplied"));
      setTakeoverTarget(null);
      setTakeoverRequestId("");
      setTakeoverBasis("");
      reload();
    } catch (error) {
      toast.error(
        getApiErrorMessage(
          error,
          t,
          t("admin.admissionConsole.toast.operationFailed"),
        ),
      );
    } finally {
      setSubmittingTakeover(false);
    }
  }

  const rosterColumns: DataViewColumnDef<AdmissionConsoleRosterEntry>[] = [
    {
      id: "registrationKey",
      meta: { role: "primary-text" },
      header: t("admin.admissionConsole.roster.registrationKey"),
      cell: ({ row }) => row.original.registrationKey,
    },
    {
      id: "name",
      meta: { role: "primary-text" },
      header: t("admin.admissionConsole.roster.name"),
      cell: ({ row }) => snapshotName(row.original.snapshot),
    },
    {
      id: "status",
      meta: { role: "status" },
      header: t("admin.admissionConsole.roster.status"),
      cell: ({ row }) => (
        <StatusBadge status={ROSTER_STATUS_KEY[row.original.status]} />
      ),
    },
    ...(canIssueCredential
      ? [
          {
            id: "actions",
            meta: { role: "actions" as const },
            header: t("admin.admissionConsole.roster.actions"),
            cell: ({
              row,
            }: {
              row: { original: AdmissionConsoleRosterEntry };
            }) => (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={issuingEntryId === row.original.id}
                onClick={() => void issueCredential(row.original.id)}
              >
                {issuingEntryId === row.original.id
                  ? t("admin.admissionConsole.roster.issuing")
                  : t("admin.admissionConsole.roster.issue")}
              </Button>
            ),
          },
        ]
      : []),
  ];

  const credentialColumns: DataViewColumnDef<AdmissionConsoleCredential>[] = [
    {
      id: "source",
      meta: { role: "type" },
      header: t("admin.admissionConsole.credentials.source"),
      cell: ({ row }) => t(admissionSourceLabelKey(row.original.source)),
    },
    {
      id: "status",
      meta: { role: "status" },
      header: t("admin.admissionConsole.credentials.status"),
      cell: ({ row }) => (
        <StatusBadge status={CREDENTIAL_STATUS_KEY[row.original.status]} />
      ),
    },
    {
      id: "expiresAt",
      meta: { role: "date" },
      header: t("admin.admissionConsole.credentials.expiresAt"),
      cell: ({ row }) => dateTime.formatDateTime(row.original.expiresAt),
    },
    ...(canManageCredentials
      ? [
          {
            id: "actions",
            meta: { role: "actions" as const },
            header: t("admin.admissionConsole.credentials.actions"),
            cell: ({
              row,
            }: {
              row: { original: AdmissionConsoleCredential };
            }) => (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={revokingId === row.original.credentialId}
                onClick={() => void revokeCredential(row.original.credentialId)}
              >
                {t("admin.admissionConsole.credentials.revoke")}
              </Button>
            ),
          },
        ]
      : []),
  ];

  const sessionColumns: DataViewColumnDef<AdmissionConsoleSession>[] = [
    {
      id: "source",
      meta: { role: "type" },
      header: t("admin.admissionConsole.sessions.source"),
      cell: ({ row }) => t(admissionSourceLabelKey(row.original.source)),
    },
    {
      id: "candidateShortCode",
      meta: { role: "short-id" },
      header: t("admin.admissionConsole.sessions.candidateShortCode"),
      cell: ({ row }) => (
        <DataTableOverflowText
          value={admissionShortCodeText(row.original.candidateShortCode)}
          mode="truncate-middle"
        />
      ),
    },
    {
      id: "credentialId",
      meta: { role: "short-id" },
      header: t("admin.admissionConsole.sessions.credentialId"),
      cell: ({ row }) => (
        <DataTableOverflowText
          value={admissionCredentialIdText(row.original.credentialId)}
          mode="truncate-middle"
        />
      ),
    },
    {
      id: "status",
      meta: { role: "status" },
      header: t("admin.admissionConsole.sessions.status"),
      cell: ({ row }) => (
        <StatusBadge status={SESSION_STATUS_KEY[row.original.status]} />
      ),
    },
    {
      id: "boundAttempt",
      meta: { role: "short-id" },
      header: t("admin.admissionConsole.sessions.boundAttempt"),
      cell: ({ row }) => (
        <DataTableOverflowText
          value={row.original.boundAttemptId ?? "—"}
          mode="truncate-middle"
        />
      ),
    },
    {
      id: "issuedAt",
      meta: { role: "date" },
      header: t("admin.admissionConsole.sessions.issuedAt"),
      cell: ({ row }) => dateTime.formatDateTime(row.original.issuedAt),
    },
    ...(revokeSessions
      ? [
          {
            id: "actions",
            meta: { role: "actions" as const },
            header: t("admin.admissionConsole.sessions.actions"),
            cell: ({ row }: { row: { original: AdmissionConsoleSession } }) => (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={revokingId === row.original.sessionId}
                onClick={() => void revokeSession(row.original.sessionId)}
              >
                {t("admin.admissionConsole.sessions.revoke")}
              </Button>
            ),
          },
        ]
      : []),
  ];

  const leaseColumns: DataViewColumnDef<AdmissionConsoleLease>[] = [
    {
      id: "attempt",
      meta: { role: "short-id" },
      header: t("admin.admissionConsole.leases.attempt"),
      cell: ({ row }) => (
        <DataTableOverflowText
          value={row.original.attemptId}
          mode="truncate-middle"
        />
      ),
    },
    {
      id: "generation",
      meta: { role: "number" },
      header: t("admin.admissionConsole.leases.generation"),
      cell: ({ row }) => row.original.leaseGeneration,
    },
    {
      id: "holder",
      meta: { role: "short-id" },
      header: t("admin.admissionConsole.leases.holder"),
      cell: ({ row }) => (
        <DataTableOverflowText
          value={row.original.holderSessionId}
          mode="truncate-middle"
        />
      ),
    },
    {
      id: "status",
      meta: { role: "status" },
      header: t("admin.admissionConsole.leases.status"),
      cell: ({ row }) => (
        <StatusBadge
          status={
            row.original.active
              ? "admissionLeaseActive"
              : "admissionLeaseInactive"
          }
        />
      ),
    },
    ...(canAuthorizeTakeover
      ? [
          {
            id: "actions",
            meta: { role: "actions" as const },
            header: t("admin.admissionConsole.leases.actions"),
            cell: ({ row }: { row: { original: AdmissionConsoleLease } }) => (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!row.original.active}
                onClick={() => {
                  setTakeoverTarget(row.original);
                  setTakeoverRequestId("");
                  setTakeoverBasis("");
                }}
              >
                {t("admin.admissionConsole.leases.takeover")}
              </Button>
            ),
          },
        ]
      : []),
  ];

  return (
    <PageContainer
      role="admin-wide"
      data-testid="admission-console"
      className="flex flex-col gap-6"
    >
      <PageHeader
        title={t("admin.admissionConsole.title")}
        description={t("admin.admissionConsole.description")}
      />
      {loading ? (
        <LoadingState />
      ) : loadError !== null ? (
        <ErrorState message={loadError} onRetry={reload} />
      ) : (
        <>
          {issueProvisionalTicket && (
            <div data-testid="admission-provisional-section">
              <PageSection
                title={t("admin.admissionConsole.provisional.title")}
                description={t(
                  "admin.admissionConsole.provisional.description",
                )}
              >
                <Button
                  type="button"
                  disabled={issuingProvisional}
                  onClick={() => void issueProvisionalCredential()}
                >
                  {issuingProvisional
                    ? t("admin.admissionConsole.provisional.issuing")
                    : t("admin.admissionConsole.provisional.issue")}
                </Button>
              </PageSection>
            </div>
          )}
          {canManageRoster && (
            <div data-testid="admission-roster-section">
              <DataTableShell title={t("admin.admissionConsole.roster.title")}>
                <DesktopDataTable
                  columns={rosterColumns}
                  data={roster}
                  getRowId={(row) => row.id}
                  empty={roster.length === 0}
                  emptyTitle={t("admin.admissionConsole.roster.emptyTitle")}
                  emptyDescription={t(
                    "admin.admissionConsole.roster.emptyDescription",
                  )}
                />
              </DataTableShell>
            </div>
          )}
          {canManageCredentials && (
            <div data-testid="admission-credentials-section">
              <DataTableShell
                title={t("admin.admissionConsole.credentials.title")}
              >
                <DesktopDataTable
                  columns={credentialColumns}
                  data={credentials}
                  getRowId={(row) => row.credentialId}
                  empty={credentials.length === 0}
                  emptyTitle={t(
                    "admin.admissionConsole.credentials.emptyTitle",
                  )}
                  emptyDescription={t(
                    "admin.admissionConsole.credentials.emptyDescription",
                  )}
                />
              </DataTableShell>
            </div>
          )}
          {viewSessions && (
            <div data-testid="admission-sessions-section">
              <DataTableShell
                title={t("admin.admissionConsole.sessions.title")}
              >
                <DesktopDataTable
                  columns={sessionColumns}
                  data={sessions}
                  getRowId={(row) => row.sessionId}
                  empty={sessions.length === 0}
                  emptyTitle={t("admin.admissionConsole.sessions.emptyTitle")}
                  emptyDescription={t(
                    "admin.admissionConsole.sessions.emptyDescription",
                  )}
                />
              </DataTableShell>
            </div>
          )}
          {approveRecoveryByAction && (
            <PageSection
              title={t("admin.admissionConsole.recovery.title")}
              description={t("admin.admissionConsole.recovery.description")}
            >
              <FieldGroup>
                <Field>
                  <Label htmlFor="admission-recovery-request-id">
                    {t("admin.admissionConsole.recovery.requestIdLabel")}
                  </Label>
                  <Input
                    id="admission-recovery-request-id"
                    value={recoveryRequestId}
                    onChange={(event) =>
                      setRecoveryRequestId(event.target.value)
                    }
                  />
                </Field>
                <Field>
                  <Label htmlFor="admission-recovery-basis">
                    {t("admin.admissionConsole.recovery.basisLabel")}
                  </Label>
                  <Input
                    id="admission-recovery-basis"
                    value={recoveryBasis}
                    onChange={(event) => setRecoveryBasis(event.target.value)}
                    placeholder={t(
                      "admin.admissionConsole.recovery.basisPlaceholder",
                    )}
                  />
                </Field>
                <Button
                  type="button"
                  disabled={
                    approvingRecovery ||
                    recoveryRequestId.trim().length === 0 ||
                    recoveryBasis.trim().length === 0
                  }
                  onClick={() => void approveRecovery()}
                >
                  {approvingRecovery
                    ? t("admin.admissionConsole.recovery.approving")
                    : t("admin.admissionConsole.recovery.approve")}
                </Button>
              </FieldGroup>
            </PageSection>
          )}
          {canReadLeases && (
            <div data-testid="admission-leases-section">
              <DataTableShell title={t("admin.admissionConsole.leases.title")}>
                <DesktopDataTable
                  columns={leaseColumns}
                  data={leases}
                  getRowId={(row) => row.attemptId}
                  empty={leases.length === 0}
                  emptyTitle={t("admin.admissionConsole.leases.emptyTitle")}
                  emptyDescription={t(
                    "admin.admissionConsole.leases.emptyDescription",
                  )}
                />
              </DataTableShell>
            </div>
          )}
        </>
      )}

      <Dialog
        open={issuedToken !== null || issueReplay}
        onOpenChange={(open) => {
          if (!open) {
            setIssuedToken(null);
            setIssueReplay(false);
          }
        }}
      >
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>
              {t("admin.admissionConsole.issueDialog.title")}
            </DialogTitle>
          </DialogHeader>
          <p className="type-secondary">
            {t("admin.admissionConsole.issueDialog.description")}
          </p>
          {issuedToken !== null ? (
            <code
              data-testid="admission-issued-token"
              className="break-all rounded-md border border-border bg-muted px-3 py-2 font-mono text-sm"
            >
              {issuedToken}
            </code>
          ) : (
            <p className="type-secondary">
              {t("admin.admissionConsole.issueDialog.replay")}
            </p>
          )}
          <DialogFooter>
            {issuedToken !== null && (
              <Button
                type="button"
                variant="outline"
                onClick={() => void copyIssuedToken()}
              >
                {t("admin.admissionConsole.issueDialog.copy")}
              </Button>
            )}
            <Button
              type="button"
              onClick={() => {
                setIssuedToken(null);
                setIssueReplay(false);
              }}
            >
              {t("admin.admissionConsole.issueDialog.done")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={takeoverTarget !== null}
        onOpenChange={(open) => {
          if (!open) setTakeoverTarget(null);
        }}
      >
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>
              {t("admin.admissionConsole.takeoverDialog.title")}
            </DialogTitle>
          </DialogHeader>
          <p className="type-secondary">
            {t("admin.admissionConsole.takeoverDialog.description")}
          </p>
          <FieldGroup>
            <Field>
              <Label htmlFor="admission-takeover-request-id">
                {t("admin.admissionConsole.takeoverDialog.requestIdLabel")}
              </Label>
              <Input
                id="admission-takeover-request-id"
                value={takeoverRequestId}
                onChange={(event) => setTakeoverRequestId(event.target.value)}
              />
            </Field>
            <Field>
              <Label htmlFor="admission-takeover-basis">
                {t("admin.admissionConsole.takeoverDialog.basisLabel")}
              </Label>
              <Input
                id="admission-takeover-basis"
                value={takeoverBasis}
                placeholder={t(
                  "admin.admissionConsole.takeoverDialog.basisPlaceholder",
                )}
                onChange={(event) => setTakeoverBasis(event.target.value)}
              />
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button
              type="button"
              onClick={() => setTakeoverTarget(null)}
              variant="outline"
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              disabled={
                submittingTakeover ||
                takeoverRequestId.trim().length === 0 ||
                takeoverBasis.trim().length === 0
              }
              onClick={() => void authorizeTakeover()}
            >
              {submittingTakeover
                ? t("admin.admissionConsole.takeoverDialog.confirming")
                : t("admin.admissionConsole.takeoverDialog.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageContainer>
  );
}
