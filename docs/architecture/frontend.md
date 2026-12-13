# Frontend Architecture

> Current as-built authority for the `apps/web` frontend. Describes what is
> implemented today, not future work. For UI visual-system constraints, see
> [`docs/standards/ui-system.md`](../standards/ui-system.md). The UI
> design-system / responsive / accessibility campaigns (#305–#308) are
> CLOSED; the former `ui-open-items` file is historical evidence only.

## Tech stack (frozen)

| Layer | Tech |
| --- | --- |
| Framework | React 19 (`react` / `react-dom` `^19.1.0`) |
| Build / dev server | Vite (`^8.0.16`) |
| Language | TypeScript (`^5.8.3`, strict) |
| Styling | TailwindCSS v4 (`^4.1.7`, CSS-only, no JS config; utility classes only) |
| Primitives | shadcn/ui (new-york style) on `radix-ui` (`^1.4.3`); `react-day-picker` for calendars |
| Icons | `lucide-react` (wrapped by `AppIcon`) |
| Toasts | `sonner` |
| i18n | `i18next` + `react-i18next` |
| Routing | `react-router` `^7.6.1` (`<BrowserRouter>` + `<Routes>`) |
| Class composition | `cn()` (clsx + tailwind-merge) |
| Tables | `@tanstack/react-table` (row/header model only — no column sizing) |
| Forms | `react-hook-form` + `zod` (`@hookform/resolvers`) |
| Rich content | `@tiptap/*` (edit surfaces, lazy chunk) + bundled KaTeX (read path) |
| Dates | `date-fns`; dark mode via `next-themes` |
| Path alias | `@/` → `apps/web/src/` |

The stack is frozen. Introducing Ant Design / MUI / Chakra / Headless UI or any
other component framework, or replacing Tailwind, is forbidden. See
[`docs/standards/ui-system.md`](../standards/ui-system.md) §Forbidden dependencies.

## Frontend package boundaries

`apps/web` declares `@exam/contracts`, `@exam/domain`, and `@exam/authz` as
workspace dependencies (the capability catalog is consumed client-side for
UX-only nav/capability projection). It **must not** import `@exam/db` or any
server-side package — all data access goes through the API client. Database
access is repository-pattern server-side (`repo.method(ctx, …)`).

## Application shell and layout boundary

There are **two layout boundaries**, both React components in
`apps/web/src/components/layout/`:

- `AdminLayout` (`/admin/*`) — the admin-console chrome.
- `ExamLayout` (`/exam/*`) — the candidate exam-runtime chrome.

The two layouts are distinct chrome surfaces; the candidate exam runtime is
task-focused and does not inherit the dense admin-table composition.

`AdminLayout` renders a sticky topbar that owns `shadow-xs` — the only
non-overlay elevation owner (excluded from the `exam-ui/no-business-shadow` rule
via the `layoutGlobs` config).

## Routing

React Router v7 nested layout routes (`apps/web/src/App.tsx`):

- `/login`, `/launchpad` (first-install bootstrap), `/invite/accept`,
  `/forgot-password`, `/reset-password`, `/admission/redeem` (public
  one-time-credential redemption; a QR lands with the code in the URL
  fragment, ADR-030 D3), `/admission/ended` (the anonymous end state of a
  credential session, ADR-030 D3) (no layout).
- `/admin` → `<AdminLayout>` layout route; index (`AdminIndexRoute`, redirects by
  capability) plus child routes: `dashboard`, `system`, `operations`,
  `diagnostics`, `settings`, `candidate-fields`, `users`, `candidates`,
  `courses`, `questions` (+ new/edit/import), `exams` (+
  new/detail/admission/edit/scores/proctor/monitor), `exam-profiles` (+
  new/edit), `proctor` (+ monitor),
  `permissions`, `results`, `grading-queue` (+ detail), `audit-logs`,
  `import-logs`, `attempts/:id`, `recovery` (+ incidents/attempts/exams detail),
  `proctor/recovery` (+ incident detail), `*` (capability-denied placeholder).
- `/exam` → `<ExamLayout>` layout route; child routes: `list`, `settings`,
  `:examId/start`, `:attemptId/take`, `:attemptId/result`, `*`.
- `*` → redirect to `/login`.

The route table above is descriptive; the executable composition in
`apps/web/src/App.tsx` is the as-built authority when they disagree.

`AdminIndexRoute` resolves `adminLandingPath(user)` and navigates there. Page
titles sync to `document.title` via `AppTitle`.

The root `App` wraps everything in `ErrorBoundary` → `BrowserRouter` →
`BrandProvider loadRemote` → `AuthProvider restoreSession` → `DateTimeProvider`
→ `ProductProjectionProvider` → `AppTitle` + `AppRoutes` + `<Toaster>`. The
product projection provider (ADR-022 Phase 3) fetches the deployment's public
`/api/system/public-config` projection once per shell; `allows()` prunes
NEW-commitment authoring (question types, Rich slots) and capability-scoped
nav surfaces, is fail-closed before load/failure, never gates obligation
faces, and consumers never branch on the preset/presentation name.

## Responsive structure and spatial authority map

The admin shell is a **three-state** layout using the `lg` / `xl` boundaries:

- **below `lg`**: a navigation drawer (`Sheet`, reusing the same `SidebarContent`
  as the desktop rail); topbar trigger is a `lg:hidden` button.
- **`lg` to `xl`**: fixed compact desktop rail (`w-14`, 56px — no expanded
  state at this width).
- **`xl` and above**: full sidebar (`w-[232px]`), user-controlled collapse to
  the 56px rail.

No document-level horizontal overflow; wide tables scroll locally.
Table archetypes with an explicit mobile slot switch representation at `lg`
(CSS-only, both representations from one data source): management-list derives
the shared card list from one column declaration, a detail-comparison result
sheet may declare a per-question stacked view over the same business data
(see ui-system.md §Table archetypes), and every other archetype keeps local
scroll at every width. The candidate
exam runtime shares tokens, primitives, status, icons, and clarity but stays
task-focused.

### Navigation shell continuity wiring

The normative NAV-1…NAV-6 contract lives in
[`docs/standards/ui-system.md`](../standards/ui-system.md)
(§Navigation shell continuity). Implementation ownership:

| Contract | Owning module (`apps/web/src/`) |
| --- | --- |
| NAV-1/3/5/6 shell structure, region ownership, responsive bands | `components/layout/AdminLayout.tsx` + `components/layout/AppSidebar.tsx` (`SidebarContent` is the single navigation authority for desktop sidebar and mobile drawer) |
| NAV-4 vertical overflow facts (facts-only measurement) | `hooks/useVerticalOverflowObservation.ts` — sibling of `useOverflowObservation`, must never learn nav/role/route vocabulary |
| NAV-2 current-destination reveal (minimum reveal on route change; never centers, never resets scroll) | `components/layout/AppSidebar.tsx` (`SidebarContent` consumes the vertical overflow facts) |
| NAV-2 semantic current state (exactly one `aria-current="page"`; destinations represent route families, derived from `location.pathname`) | `lib/navMatch.ts` (single route→destination authority — do not duplicate; `SidebarLink` renders `aria-current` from its result) |

`SidebarLink`/nav groups are capability-filtered (UX-only, see
§Authentication and authorization projection); filtering removes
destinations but must not reorder survivors or emit empty group headings
(NAV-3).

The normative contract for everything spatial lives in
[`docs/standards/ui-system.md`](../standards/ui-system.md) (§Spatial
governance boundary, §Page geometry, §Tables). Implementation ownership:

| Contract | Owning module (`apps/web/src/`) |
| --- | --- |
| page-root width, closed six-role vocabulary | `components/shared/PageContainer.tsx` (`roleClasses`; pages declare, layouts never infer from route) |
| table archetype vocabulary + mobile eligibility | `components/shared/DataTableShell.tsx` (`isMobileRepresentationAllowed`); the archetype/tier facts themselves live in `table/tableTiers.ts` (`TableArchetype`, `ARCHETYPE_TIER_BOUNDS`, `negotiateTier`) |
| scroll-region contract: measurement, tier negotiation, allocation scope (`availableWidth` + `widthMode`), local scroll, fades/hint | `components/shared/TableScrollSurface.tsx` (consumed by BOTH shells — #601 Phase F) |
| composition width intent (`fill` / `intrinsic`) | declared by whoever composes the surface — never an archetype property |
| ordinary table-page surface composition | `DataTableShell` (title band / toolbar band / footer around the shared region) |
| continuous workbench surface composition | `components/shared/DataWorkbench.tsx` (toolbar → table → footer as one shell; Question Management) |
| column allocation (`{ floor, basis }` bands, three regimes, one table-level expansion cap) | `table/columnAllocation.ts` (`ROLE_GEOMETRY`, `EXPANSION_CAP`, `allocateTableColumns` — the single width authority) |
| compressible-role floor calibration (token grid over a glyph-run + chrome budget) | `table/roleCalibration.ts` |
| header-capacity channel (`basis ≥ declared header vocabulary`) | `table/headerCapacity.ts` (declared bound gated against the i18n catalog) |
| permission-matrix geometry (roles × capabilities, derived key column) | `table/permissionMatrix.ts` + `components/shared/PermissionMatrixTable.tsx` |
| column role/overflow/priority + presenters + clipped-value hover reveal | `components/shared/DataTableContract.tsx` (`ROLE_OVERFLOW`, `ROLE_ALLOWED_OVERFLOW`, `DataTableOverflowText`, `middleTruncate`) |
| data-view footer (count/range + navigation, band or continuous variant) | `components/shared/DataViewFooter.tsx` |
| text-entry commit choreography (draft → debounce → flush → clear) | `hooks/useDataViewTextCommit.ts`, consumed by `DataViewSearch` and `TextFilterInput` |
| viewport representation switch (the only owner of the table representation-switch `lg` policy) | `components/shared/ResponsiveRepresentation.tsx` |
| mobile card list + priority→slot derivation | `components/shared/MobileRecordList.tsx` (`deriveMobileCardFields`) / `MobileRecordCard.tsx` |
| container-overflow facts, horizontal table regions (facts-only ResizeObserver owner) | `hooks/useOverflowObservation.ts` |
| vertical overflow facts, navigation scroll regions (facts-only ResizeObserver owner) | `hooks/useVerticalOverflowObservation.ts` — these two are the only ResizeObserver measurement owners |
| table CSS (alignment, typography, overflow, sticky context column, the expanded-regime trailing cell) | `table/recipes.css` (fixed layout is scoped to allocated tables; NO width/min-width rules — the allocator owns widths) |
| desktop table rendering | `components/shared/DesktopDataTable.tsx` (TanStack stays a row/header model — no column sizing) |

`DataTableShell` and `DataWorkbench` differ in **visual composition only**
(stack of bordered surfaces vs one continuous surface). They must share the
semantic authorities above — both compose `TableScrollSurface` and
`ResponsiveRepresentation`, and both read the archetype/tier facts from
`table/tableTiers.ts` (neither re-exports them); forking a second breakpoint,
tier, or measurement policy is a governance violation.

Measurement order is fixed: `ResponsiveRepresentation` decides the
representation first (viewport); only the desktop branch enters table
measurement — overflow observation → tier negotiation → allocation scope →
local scroll. Mobile cards are siblings of, never descendants of, the
measurement node, so they cannot participate in overflow or allocation
decisions. The desktop table width is computed, never negotiated by CSS:
`useColumnAllocation` renders the colgroup and the exact table width from the
measured scope, and publishes the allocation's own facts
(`data-geometry-state` / `-floor` / `-basis` / `-spacer` / `-roles`) so runtime
fixtures assert the contract instead of re-deriving it. A governed table
outside a scroll surface fails loud in every build — there is no auto-layout
fallback, because a second layout system is exactly the dual authority this
chain exists to prevent.

## API client boundary

- **Single HTTP client** in `apps/web/src/lib/api.ts` (`ApiError` + `request<T>`
  with get/post/patch/delete helpers). Supporting modules: `apiErrors.ts`, telemetry
  (`clientEvents.ts` / `clientEventBuffer.ts` / `clientSessionId.ts` /
  `sanitizeClientEvent.ts`), `download.ts`, `examTelemetry.ts`, `dateTime.ts`,
  `pageMeta.ts`, `routes.ts`, `sessionPrincipal.ts`, `logger.ts`.
- **Cookie-based auth.** Every request sets `credentials: "include"`. No
  `Authorization: Bearer` header, no client-side token storage.
- **Unauthenticated landing.** `unauthenticatedLanding()`
  (`sessionPrincipal.ts`) is the one authority for where a tab without a
  session goes. The server selects the 401 code by the cookie the request
  PRESENTED (zero-oracle split): no `auth-token` plus an `admission-session`
  cookie whose session is ended/unknown → `401 ADMISSION_SESSION_ENDED`;
  every other unauthenticated request → `401 AUTH_REQUIRED`. The helper
  resolves an explicit or last-recorded `ADMISSION_SESSION_ENDED` code to
  `/admission/ended` — a credential session (ADR-030 D3) is account-less and
  can never sign in again, and a full reload still lands correctly because
  the code comes from the server, not client memory. Without such a code, a
  same-page known `candidate_session` principal (published by
  `AuthProvider`) also lands on `/admission/ended`; every other case goes to
  `/login`. Public credential surfaces (`/admission/redeem`,
  `/admission/ended`) are anonymous-legal in the api client, so the root
  session-restore probe's by-design 401 cannot bounce the page the visitor
  opened. Two readers route through the helper — the api client's 401
  interceptor (which records the response code) and `ExamLayout`'s no-user
  guard — and they must agree: logout is two navigations racing for one tab
  (`AuthProvider`'s own and the shell guard's, which is still mounted for
  the render in which the user is already cleared), so a guard with its own
  hard-coded target wins that race for the candidate who can never leave
  the login form. There is NO `sessionStorage` marker: a fresh tab does not
  guess the principal kind; its first authenticated request reports the
  server-selected code, and the in-memory principal registry is only a
  same-page hint. The server stays the sole session authority.
- **401 handling.** On HTTP 401 the client calls a registered
  `navigateFn?.(unauthenticatedLanding())` unless the request's caller already
  aborted it (`init.signal?.aborted` — a superseded request must not navigate
  on the caller's behalf, e.g. the session-restore probe revoked by
  login/logout) or the current location is an anonymous-legal surface
  (`ANONYMOUS_LEGAL_PATHS` in `api.ts`: login, launchpad, invite accept,
  forgot/reset password, admission session ended). Error codes come from
  `@exam/contracts`
  (`isErrorCode`, `ErrorResponse`); known-code presentation resolves through
  Web i18n (C3 browser message authority) and the server compatibility
  message is only the unknown-code fallback.
- **Client events.** `clientEvents.ts` is the only module that calls
  `/api/client-events`. A credential session's tab sends nothing (ADR-030
  Q11-c: the server keeps that entry account-only and answers 403); the
  transport settles such batches without a round-trip, so the buffer never
  retries what the server will always refuse. The roster path's facts live
  in server-side audit.
- **Base URL** from `import.meta.env.VITE_API_BASE_URL`.

## Authentication and authorization projection

- **Auth context:** `AuthProvider restoreSession`
  (`apps/web/src/contexts/AuthContext.tsx`) exposes `useAuth()` → `{ user, … }`.
  `user` carries role, the capability set and `principal` — the only
  lifecycle discriminator (`user` vs `candidate_session`; role and name look
  the same for both). `isCredentialSession` keys the logout landing and
  account-only shell entries on it. The anonymous `/api/auth/me` restore
  probe is superseded by login/logout commits and by effect teardown (session
  epoch + `AbortSignal`); a late probe settlement can never write session
  state.
- **Capability-derived shell nav.** `apps/web/src/lib/capabilities.ts` is the
  frontend UX authority. It is **UX-only**: hidden nav entries remain reachable
  by direct URL; the backend 403/404s them. `adminLandingPath(user)` resolves
  the first admin surface a principal may land on; nav grouping
  (Exams = Admin + Teacher; Grading queue = Admin + Grader; Results = Admin +
  Teacher; Proctor monitoring = Admin + Proctor) is derived from the
  **capability set**, not role labels. Role labels (`user.role`) are used only
  where the contract genuinely keys on role.
- **Deployment product projection (second, independent nav/authoring
  authority).** `ProductProjectionContext` +
  `apps/web/src/lib/productProjection.ts` expose the deployment ceiling
  (ADR-022 Phase 3). Nav items declare an optional `productCapability` — only
  capability-scoped OPTIONAL surfaces (监考工作台 → `operator.monitoring`)
  carry one; obligation faces (待评分, 恢复审查, 监考处置, 成绩查询) never do
  and stay visible under every ceiling. Question authoring prunes types via
  the single domain mapping `capabilityForQuestionType` and hides Rich
  prompt/option/answer slots beyond `content.*.rich`/`answer.text.rich`;
  legacy material stays displayed (D5: new commitments only). Per-exam
  policy (frozen `controlFlags.requireQueue`) drives the candidate queue
  regardless of the projection.

## State and data ownership

- **No global store library** (no zustand / redux / jotai). State is plain React:
  server state fetched via the API client and held in page/component state;
  cross-tree concerns use React Context providers (`AuthContext`,
  `DateTimeContext`, `BrandProvider`, `ProductProjectionContext`).
- **Exam runtime uses a reducer, not a store.**
  `apps/web/src/exam/transientReducer.ts` is the exam-runtime transient state
  machine.
- **`deriveTakeExamView` is a pure projection function**
  (`apps/web/src/exam/deriveTakeExamView.ts`):
  `deriveTakeExamView(snapshot: CandidateTakeSnapshot): TakeExamView`. The
  backend snapshot is the business truth source; this function never copies raw
  DB state and never invents business rules — it projects the snapshot's
  derived-capability fields (`isLocked`, `canSave`, `canSubmit`, `canResume`,
  `showResult`, `showAnswers`, `effectiveDeadline`, per-question `disabled`).
- **Answer protocol client** flows through the API client against the backend
  answer endpoints; the exam runtime composes `transientReducer` for optimistic
  UI with snapshot-derived truth. The answer protocol contract lives in
  `@exam/contracts`; the frontend never re-implements business rules.

## Page composition

Business pages (`apps/web/src/pages/admin/**`, `apps/web/src/pages/exam/**`) are
route-level components that compose **shared business components** from
`apps/web/src/components/shared/` plus shadcn primitives. Pages never hand-write
interaction state machines or focus traps — those come from Radix/shadcn
primitives. See [`docs/standards/ui-system.md`](../standards/ui-system.md)
§Component authority for the per-component role ownership.

### Admission console (Mode B / Mode C)

`apps/web/src/pages/admin/AdmissionConsolePage.tsx` is the exam-scoped staff
console (`/admin/exams/:id/admission`). The provisional-panel and
session/recovery action resolution lives in the pure module
`apps/web/src/lib/admissionConsoleProvisional.ts` so it is testable without
rendering; the per-table gates that only hide a read surface
(`canManageRoster`, `canManageCredentials`, `canReadLeases`) remain inline on
the page:

- Each read model is fetched only under its own backend read gate. The
  session list follows `exam.admission.session.view`; revoking a session
  follows `exam.admission.session.revoke`; recovery approval follows
  `exam.admission.session.reissue` (ADR-031 D2.7). Holding one action never
  implies another.
- The provisional-ticket panel renders only when the actor holds
  `exam.admission.credential.issue` **and** the deployment product projection
  allows `admission.provisional` (ADR-031 D2.3/D11.1). Issuing uses the same
  `POST /exams/:examId/admission-credentials` command with the discriminated
  `kind: "provisional"` body; the raw token is revealed exactly once and on an
  idempotent replay the dialog says no new token was minted. There is no
  per-exam provisional toggle.
- Credential and session rows show their provenance (`roster` / `provisional`,
  derived from `roster_entry_id` at read time). Session rows also show the
  display-only candidate short code and the nullable granting credential id,
  so the ticket → session → candidate chain is visible for single-person
  disposal (ADR-031 D2.5/D13); credential rows show source, status and expiry.
- The public `/admission/redeem` page is provenance-blind: it submits the
  ticket body and performs the same full-page jump after redemption. The URL
  fragment is read once and wiped before candidate interaction (ADR-031 D14).
