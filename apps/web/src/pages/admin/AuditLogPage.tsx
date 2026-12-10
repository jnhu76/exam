import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useProductDateTime } from "@/contexts/DateTimeContext";
import { api } from "@/lib/api";
import { getApiErrorMessage } from "@/lib/apiErrors";
import { downloadFile } from "@/lib/download";
import { isAuditAction } from "@exam/authz";
import type { AuditActionMetadataEntry } from "@exam/contracts";
import { PageHeader } from "@/components/shared/PageHeader";
import { LoadingState } from "@/components/shared/LoadingState";
import { ErrorState } from "@/components/shared/ErrorState";
import { AppIcon } from "@/components/shared/AppIcon";
import { DataTableShell } from "@/components/shared/DataTableShell";
import { DataViewFooter } from "@/components/shared/DataViewFooter";
import {
  DataTableCell,
  DataTableSpanCell,
  DataTableSurface,
  DataTableHead,
  DataTableOverflowText,
} from "@/components/shared/DataTableContract";
import { DataToolbar, ToolbarFilter } from "@/components/shared/DataToolbar";
import { DatePicker } from "@/components/shared/DatePicker";
import { TextFilterInput } from "@/components/shared/TextFilterInput";
import { TableBody, TableHeader, TableRow } from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/shared/PageContainer";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  ScrollText,
  X,
} from "lucide-react";

interface AuditLogItem {
  id: string;
  organizationId: string;
  actorId: string;
  actorName?: string | null;
  action: string;
  targetType: string;
  targetId: string;
  metadata: Record<string, unknown>;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: string;
}

/** Keyset-paginated audit log page response. */
interface AuditLogPageData {
  items: AuditLogItem[];
  nextCursor: string | null;
  /** Frozen upper bound of the window these results were read from. */
  snapshotTo: string;
}

const PAGE_SIZE = 20;

/**
 * The target-type filter vocabulary: every targetType value the backend
 * actually writes (single write sites under apps/api), not a UI-chosen
 * subset. A missing entry hides a whole class of rows from exact filtering
 * ("which operations touched this course" was unanswerable from the UI).
 */
const TARGET_FILTER_KEYS = [
  "all",
  "attempt",
  "exam",
  "exam_profile",
  "user",
  "candidate",
  "candidate_field",
  "candidate_import",
  "staff_invitation",
  "role_assignment",
  "enrollment",
  "course",
  "question",
  "organization",
  "incident",
  "login",
  "session",
  "system",
  "email_outbox",
] as const;

/** ISO datetime for the start (00:00:00.000) of the given date, local time. */
function startOfDayISO(date: Date): string {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

/** ISO datetime for the end (23:59:59.999) of the given date, local time. */
function endOfDayISO(date: Date): string {
  const d = new Date(date);
  d.setHours(23, 59, 59, 999);
  return d.toISOString();
}

/** Builds the shared filter query string for the current filters. */
function buildFilterQuery(filters: {
  action: string;
  target: string;
  targetId: string;
  actorId: string;
  from?: Date;
  to?: Date;
}): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.action !== "all") params.set("action", filters.action);
  if (filters.target !== "all") params.set("targetType", filters.target);
  // Exact-identifier filters map 1:1 onto the backend's exact-match
  // targetId/actorId predicates (same AuditLogFiltersSchema as the export).
  if (filters.targetId) params.set("targetId", filters.targetId);
  if (filters.actorId) params.set("actorId", filters.actorId);
  // Date bounds: inclusive on the server. `from` is the start-of-day of the
  // picked date; `to` is pushed to end-of-day so the same day is included.
  // The server freezes `to` into the snapshot on the first page.
  if (filters.from) params.set("from", startOfDayISO(filters.from));
  if (filters.to) params.set("to", endOfDayISO(filters.to));
  return params;
}

/** Builds the search query string: shared filters + keyset page params. */
function buildSearchQuery(
  filters: Parameters<typeof buildFilterQuery>[0],
  cursor?: string,
): string {
  const params = buildFilterQuery(filters);
  params.set("limit", String(PAGE_SIZE));
  if (cursor) params.set("cursor", cursor);
  return params.toString();
}

/**
 * Audit log search + export.
 *
 * The action dropdown is rendered from the BACKEND action vocabulary
 * (`GET /admin/audit-log/actions`) — the web never owns "which actions exist",
 * so a newly shipped action appears automatically. Pagination is a bounded
 * keyset cursor (`nextCursor` is opaque); the page tracks the cursor path so
 * prev/next never skip or repeat rows. Search pages and export are
 * projections of ONE audit window: the server freezes the window's upper
 * bound into `snapshotTo` (and every cursor), and the export echoes that
 * `snapshotTo` so the CSV matches what the admin is looking at — rows
 * written after the list loaded never leak into it. A hard row cap is
 * enforced by the API (no client `limit` on export).
 */
export function AuditLogPage() {
  const { t } = useTranslation();
  const { formatDateTime } = useProductDateTime();

  const [data, setData] = useState<AuditLogPageData | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Backend-driven action vocabulary.
  const [actionOptions, setActionOptions] = useState<
    AuditActionMetadataEntry[]
  >([]);

  const [actionFilter, setActionFilter] = useState("all");
  const [targetFilter, setTargetFilter] = useState("all");
  const [fromDate, setFromDate] = useState<Date | undefined>(undefined);
  const [toDate, setToDate] = useState<Date | undefined>(undefined);
  // Exact-ID filters: draft (live input) + committed (query) split, the same
  // choreography TextFilterInput owns for every exact-identifier control.
  const [targetIdInput, setTargetIdInput] = useState("");
  const [actorIdInput, setActorIdInput] = useState("");
  const [targetIdFilter, setTargetIdFilter] = useState("");
  const [actorIdFilter, setActorIdFilter] = useState("");

  // Keyset cursor path: `currentCursor` fetched the current page (null = the
  // first page); `pastCursors` is the stack of cursors used to get here, with
  // null entries marking the first page (so prev can return to it).
  const [currentCursor, setCurrentCursor] = useState<string | null>(null);
  const [pastCursors, setPastCursors] = useState<(string | null)[]>([]);

  const [exporting, setExporting] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .get<{ actions: AuditActionMetadataEntry[] }>(
        "/api/admin/audit-log/actions",
      )
      .then((result) => {
        if (!cancelled) setActionOptions(result.actions);
      })
      .catch(() => {
        // The vocabulary endpoint is best-effort for rendering: the log list
        // still loads; the action filter degrades to "all actions".
        if (!cancelled) setActionOptions([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const loadLogs = useCallback(
    async (cursor?: string) => {
      setIsLoading(true);
      setError(null);
      try {
        const result = await api.get<AuditLogPageData>(
          `/api/admin/audit-logs?${buildSearchQuery(
            {
              action: actionFilter,
              target: targetFilter,
              targetId: targetIdFilter,
              actorId: actorIdFilter,
              from: fromDate,
              to: toDate,
            },
            cursor,
          )}`,
        );
        setData(result);
      } catch {
        setError(t("admin.audit.loadFailed"));
      } finally {
        setIsLoading(false);
      }
    },
    [
      actionFilter,
      targetFilter,
      targetIdFilter,
      actorIdFilter,
      fromDate,
      toDate,
      t,
    ],
  );

  // Initial load + whenever filters change (resets to the first page).
  useEffect(() => {
    setCurrentCursor(null);
    setPastCursors([]);
    loadLogs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadLogs]);

  const handleDateChange = useCallback(
    (newDate: Date | undefined, isStartDate: boolean) => {
      if (isStartDate && newDate && toDate && newDate > toDate) {
        setFromDate(toDate);
        setToDate(newDate);
      } else if (!isStartDate && newDate && fromDate && newDate < fromDate) {
        setToDate(fromDate);
        setFromDate(newDate);
      } else if (isStartDate) {
        setFromDate(newDate);
      } else {
        setToDate(newDate);
      }
    },
    [fromDate, toDate],
  );

  const hasActiveFilter =
    actionFilter !== "all" ||
    targetFilter !== "all" ||
    targetIdFilter !== "" ||
    actorIdFilter !== "" ||
    fromDate !== undefined ||
    toDate !== undefined;

  const clearFilters = useCallback(() => {
    setActionFilter("all");
    setTargetFilter("all");
    setTargetIdInput("");
    setActorIdInput("");
    setTargetIdFilter("");
    setActorIdFilter("");
    setFromDate(undefined);
    setToDate(undefined);
  }, []);

  const goNext = useCallback(() => {
    if (!data?.nextCursor) return;
    // Remember how to get back to the current page (null = the first page).
    setPastCursors((stack) => [...stack, currentCursor]);
    setCurrentCursor(data.nextCursor);
    setExpandedId(null);
    loadLogs(data.nextCursor);
  }, [data, currentCursor, loadLogs]);

  const goPrev = useCallback(() => {
    if (pastCursors.length === 0) return;
    const prev = pastCursors[pastCursors.length - 1] ?? null;
    setPastCursors((stack) => stack.slice(0, -1));
    setCurrentCursor(prev);
    setExpandedId(null);
    loadLogs(prev ?? undefined);
  }, [pastCursors, loadLogs]);

  const handleExport = useCallback(async () => {
    if (exporting) return;
    setExporting(true);
    try {
      // Echo the snapshot bound of the result set the admin is viewing so
      // the CSV is the same window; before the first successful load there
      // is no window yet and the server opens a fresh one.
      const params = buildFilterQuery({
        action: actionFilter,
        target: targetFilter,
        targetId: targetIdFilter,
        actorId: actorIdFilter,
        from: fromDate,
        to: toDate,
      });
      if (data?.snapshotTo) params.set("snapshotTo", data.snapshotTo);
      await downloadFile(
        `/api/admin/audit-logs/export?${params.toString()}`,
        `audit-logs-${Date.now()}.csv`,
      );
    } catch (err) {
      toast.error(getApiErrorMessage(err, t, t("admin.audit.exportFailed")));
    } finally {
      setExporting(false);
    }
  }, [
    exporting,
    data,
    actionFilter,
    targetFilter,
    targetIdFilter,
    actorIdFilter,
    fromDate,
    toDate,
    t,
  ]);

  const items = data?.items ?? [];
  const hasPrev = pastCursors.length > 0;
  const hasNext = data?.nextCursor != null;

  if (isLoading) return <LoadingState />;
  if (error)
    return (
      <ErrorState
        message={error}
        onRetry={() => {
          // A failed page load leaves the cursor path holding the failed
          // session's cursors (e.g. version-stale cursors after a redeploy
          // → 400 INVALID_CURSOR). Retry restarts at the FIRST page, so the
          // path must restart with it — otherwise prev/next keep navigating
          // with dead cursors and re-fail.
          setCurrentCursor(null);
          setPastCursors([]);
          loadLogs();
        }}
      />
    );

  return (
    <PageContainer role="admin-standard" className="flex flex-col gap-6">
      <PageHeader
        title={t("admin.audit.title")}
        description={t("admin.audit.description")}
      />
      <DataTableShell
        archetype="log-diagnostic"
        toolbar={
          <DataToolbar>
            <Select
              value={actionFilter}
              onValueChange={(v) => setActionFilter(v)}
            >
              <ToolbarFilter size="narrow">
                <SelectTrigger aria-label={t("admin.audit.filterActions.all")}>
                  <SelectValue />
                </SelectTrigger>
              </ToolbarFilter>
              <SelectContent>
                <SelectItem key="all" value="all">
                  {t("admin.audit.filterActions.all")}
                </SelectItem>
                {actionOptions.map(({ action }) => (
                  <SelectItem key={action} value={action}>
                    {t(`admin.audit.filterActions.${action}` as never, action)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={targetFilter}
              onValueChange={(v) => setTargetFilter(v)}
            >
              <ToolbarFilter size="narrow">
                <SelectTrigger aria-label={t("admin.audit.filterTargets.all")}>
                  <SelectValue />
                </SelectTrigger>
              </ToolbarFilter>
              <SelectContent>
                {TARGET_FILTER_KEYS.map((key) => (
                  <SelectItem key={key} value={key}>
                    {t(`admin.audit.filterTargets.${key}` as never)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <ToolbarFilter size="wide">
              <TextFilterInput
                aria-label={t("admin.audit.targetIdPlaceholder")}
                placeholder={t("admin.audit.targetIdPlaceholder")}
                value={targetIdInput}
                onChange={setTargetIdInput}
                onCommit={setTargetIdFilter}
              />
            </ToolbarFilter>
            <ToolbarFilter size="wide">
              <TextFilterInput
                aria-label={t("admin.audit.actorIdPlaceholder")}
                placeholder={t("admin.audit.actorIdPlaceholder")}
                value={actorIdInput}
                onChange={setActorIdInput}
                onCommit={setActorIdFilter}
              />
            </ToolbarFilter>
            <DatePicker
              aria-label={t("admin.audit.startDate")}
              placeholder={t("admin.audit.startDate")}
              value={fromDate}
              onChange={(d) => handleDateChange(d, true)}
            />
            <DatePicker
              aria-label={t("admin.audit.endDate")}
              placeholder={t("admin.audit.endDate")}
              value={toDate}
              onChange={(d) => handleDateChange(d, false)}
            />
            {hasActiveFilter && (
              <Button
                variant="ghost"
                size="sm"
                onClick={clearFilters}
                className="text-muted-foreground"
              >
                <AppIcon icon={X} size="inline" className="mr-1" />
                {t("admin.audit.clearFilter")}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={handleExport}
              disabled={exporting}
              className="ml-auto"
            >
              <AppIcon icon={Download} size="inline" className="mr-1" />
              {exporting ? t("admin.audit.exporting") : t("admin.audit.export")}
            </Button>
          </DataToolbar>
        }
        footer={
          // Cursor navigation stays semantically distinct from page-number
          // pagination; only its placement and surface converge (DataViewFooter).
          <DataViewFooter
            summary={t("admin.audit.pageInfo", { count: items.length })}
            navigation={
              <>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!hasPrev}
                  onClick={goPrev}
                >
                  <AppIcon icon={ChevronLeft} size="inline" className="mr-1" />
                  {t("common.table.prev")}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!hasNext}
                  onClick={goNext}
                >
                  {t("common.table.next")}
                  <AppIcon icon={ChevronRight} size="inline" className="ml-1" />
                </Button>
              </>
            }
          />
        }
      >
        <DataTableSurface
          columns={[
            { role: "date" },
            { role: "primary-text", key: "actor" },
            { role: "action-label", key: "action" },
            { role: "short-id", key: "target" },
            { role: "short-id", key: "detail" },
            { role: "actions", key: "row-expand" },
          ]}
        >
          <TableHeader>
            <TableRow>
              <DataTableHead role="date">
                {t("admin.audit.columns.time")}
              </DataTableHead>
              <DataTableHead role="primary-text">
                {t("admin.audit.columns.actor")}
              </DataTableHead>
              <DataTableHead role="action-label">
                {t("admin.audit.columns.action")}
              </DataTableHead>
              <DataTableHead role="short-id">
                {t("admin.audit.columns.target")}
              </DataTableHead>
              <DataTableHead role="short-id">
                {t("admin.audit.columns.detail")}
              </DataTableHead>
              <DataTableHead role="actions">
                {t("common.rowActions")}
              </DataTableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.length === 0 && (
              <TableRow>
                <DataTableSpanCell colSpan={6} className="h-32">
                  <div className="flex flex-col items-center gap-2 text-center">
                    <div className="text-muted-foreground" aria-hidden="true">
                      <AppIcon icon={ScrollText} size="state" />
                    </div>
                    <div>
                      <p className="font-medium">{t("admin.audit.empty")}</p>
                      <p className="text-sm text-text-muted">
                        {t("admin.audit.emptyDescription")}
                      </p>
                    </div>
                  </div>
                </DataTableSpanCell>
              </TableRow>
            )}
            {items.map((item) => (
              <TableRow key={item.id}>
                <DataTableCell role="date" className="type-secondary">
                  {formatDateTime(item.createdAt)}
                </DataTableCell>
                <DataTableCell role="primary-text">
                  {item.actorName ??
                    (item.actorId.startsWith("candidate:")
                      ? t("admin.audit.rosterCandidate")
                      : item.actorId)}
                </DataTableCell>
                <DataTableCell role="action-label">
                  {/* Two presenter paths, one semantic column: a declared
                          action renders its localized label (copy is pinned
                          complete for the whole registry by
                          actionLabelFixture's guard AND by the typed catalog
                          key — deliberately with no raw-key default, so a
                          missing copy cannot masquerade as the compatibility
                          presentation of an unregistered action), while a
                          historical / version-skew key outside the registry
                          keeps that compatibility channel — never bare
                          unbounded nowrap text, always the accessible machine
                          presenter. */}
                  {isAuditAction(item.action) ? (
                    <span className="inline-flex items-center rounded-md bg-primary-soft px-2 py-0.5 text-xs font-medium text-primary-soft-foreground">
                      {t(`admin.audit.filterActions.${item.action}`)}
                    </span>
                  ) : (
                    <DataTableOverflowText
                      mode="truncate-middle"
                      value={item.action}
                    />
                  )}
                </DataTableCell>
                <DataTableCell role="short-id">
                  <DataTableOverflowText
                    mode="truncate-middle"
                    value={item.targetType}
                  />
                </DataTableCell>
                <DataTableCell role="short-id">
                  <DataTableOverflowText
                    mode="truncate-middle"
                    value={item.targetId}
                  />
                </DataTableCell>
                <DataTableCell role="actions">
                  {/* Real expansion control (keyboard/AT reachable), bound to
                      the detail region below via aria-expanded/aria-controls.
                      The mouse-only row onClick it replaces could not focus,
                      collapsed nothing, and announced nothing. */}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-expanded={expandedId === item.id}
                    aria-controls={`audit-log-detail-${item.id}`}
                    aria-label={t("admin.audit.detailToggle", {
                      action: isAuditAction(item.action)
                        ? t(`admin.audit.filterActions.${item.action}`)
                        : item.action,
                      target: item.targetId,
                    })}
                    onClick={() =>
                      setExpandedId(expandedId === item.id ? null : item.id)
                    }
                  >
                    <AppIcon
                      icon={ChevronDown}
                      size="inline"
                      className={
                        expandedId === item.id
                          ? "rotate-180 transition-transform"
                          : "transition-transform"
                      }
                    />
                  </Button>
                </DataTableCell>
              </TableRow>
            ))}
          </TableBody>
        </DataTableSurface>
      </DataTableShell>
      {expandedId &&
        (() => {
          const item = items.find((i) => i.id === expandedId);
          if (!item) return null;
          return (
            <div
              id={`audit-log-detail-${item.id}`}
              role="region"
              aria-label={t("admin.audit.detailRegion")}
              className="rounded-md border p-4"
            >
              <h3 className="mb-2 text-sm font-medium">
                {t("admin.audit.columns.detail")}
              </h3>
              <pre className="type-code rounded bg-muted p-3">
                {JSON.stringify(item.metadata, null, 2)}
              </pre>
              {item.ipAddress && (
                <p className="mt-2 type-metadata">
                  {t("admin.audit.ipAddress", { address: item.ipAddress })}
                </p>
              )}
            </div>
          );
        })()}
    </PageContainer>
  );
}
