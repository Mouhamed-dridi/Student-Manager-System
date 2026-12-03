Inspect the actual files in this repository first (`src/main.tsx`, `src/App.tsx`, `src/pages/LoginPage.tsx`, `src/pages/dashboard/DashboardPage.tsx`, `src/pages/student-portal/StudentDashboardPage.tsx`, `src/lib/i18n.ts`, `src/lib/branding.ts`, `src/hooks/viewHistory.ts`, `src/components/ViewHistoryProvider.tsx`, `index.html`, and the operator/teacher/student portal components). Do NOT guess or rewrite the app blindly—list what you find and apply safe, incremental fixes.

Tasks to Execute:

1. Unify Currency Across Dashboards:
   - Find where hardcoded `"USD"` or `$US` is used in `src/pages/dashboard/DashboardPage.tsx` and `src/pages/student-portal/StudentDashboardPage.tsx` (and any other dashboard/summary cards).
   - Format financial/amount values using `center_settings.currency` (such as `TND`) consistently with the Payments view, respecting the active locale/formatting helper where available.
2. French Localization & Document Metadata (`lang` and `title`):
   - Audit `LoginPage.tsx` and operator/student/teacher views where English strings are hardcoded or French translations are missing when `fr` is active.
   - Translate `LoginPage.tsx` and missing UI strings using `useI18n()` (`t(...)`), update `document.documentElement.lang` dynamically when the language changes, and keep `document.title` synchronized with `system_name` (and localized label if needed).
3. Root ErrorBoundary & Suspense Fallbacks:
   - Create/add a clean `ErrorBoundary` component with localized fallback text and a reset/reload button (plus an option to return to a safe view).
   - Wrap the application root in `src/main.tsx` and key portal/lazy sections in `Suspense` so render errors never produce a blank white screen.
4. Preserve Active Section Across Browser Refreshes:
   - Inspect how `viewHistory.ts` / `ViewHistoryProvider.tsx` and portal layouts store the active section.
   - Persist/sync the active section cleanly (for example via URL search params or scoped state per role/route) so refreshing the browser keeps the user in their current section instead of unexpectedly resetting them to the dashboard.

Rules & Verification:

- Preserve all existing routes (`/login`, `/dashboard`, `/teacher`, `/student`), payments/receipts, attendance tickets, timetables, exam dates/grades, and Excel import/export flows.
- After making changes, run `npm run lint`, `npx tsc -b`, and `npm run build`, and summarize every file changed and any manual checks needed.
