Inspect the actual files in this repository first (`src/`, `index.html`, `src/lib/i18n.ts`, `src/lib/session.ts`, `src/pages/LoginPage.tsx`, `src/pages/dashboard/DashboardPage.tsx`, `src/pages/student-portal/StudentDashboardPage.tsx`, `src/main.tsx`, `src/App.tsx`). Do NOT guess or rewrite everything blindly—list what you find and fix the UX and product-logic issues safely in small steps.

UX & Product-Logic Scope to Fix:

1. Currency consistency: Replace hardcoded `"USD"` in `src/pages/dashboard/DashboardPage.tsx` and `src/pages/student-portal/StudentDashboardPage.tsx` so both dashboards format amounts using `center_settings.currency` (such as `TND`) consistently with the Payments view.
2. Root ErrorBoundary & crash recovery: Add a root `ErrorBoundary` in `src/main.tsx` (and around key portal areas) that catches render errors, displays a clear localized message, and provides a reset/reload action instead of showing a blank white screen.
3. Dead or misleading settings/controls:
   - Wire `center_settings.session_timeout_minutes` into actual session inactivity/timeout handling instead of leaving it ignored, or clearly align/remove unused settings so no control looks active when it does nothing.
   - Check `AddOperatorDialog` / operator creation and any leftover/unaligned UI controls (such as QCM if removed from scope) so the UI matches real behavior and your updated contract.
4. Login UX & localization:
   - Avoid fragile full-name login collisions/case-sensitivity quirks where possible by supporting a unique identifier (such as email or unique account code/username) cleanly.
   - Localize `LoginPage.tsx` with `useI18n()` (`t(...)`), update `document.documentElement.lang` dynamically when language changes, and set `document.title` from `system_name`.
5. Navigation & query responsiveness:
   - Preserve the active section cleanly across browser refreshes where appropriate (e.g., URL search params or persisted active view state) instead of unexpectedly kicking users back to the dashboard on refresh.
   - Reduce slow sequential loading and full-table `select *` + client-side filtering on heavy views (such as Branches and lists) by fetching needed fields/queries efficiently.

Rules:

- Keep existing routes, portals (admin, teacher, student), payments/receipts, attendance tickets, timetables, exam dates/grades, and Excel import/export working.
- Run `npx tsc -b`, `npm run lint`, and `npm run build` after changes, and summarize any manual steps needed.
