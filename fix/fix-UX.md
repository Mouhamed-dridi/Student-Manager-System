### Task: Audit & Fix UX and Product-Logic Issues in Small, Safe Steps

Work **step by step** and do **not** rewrite everything blindly. First inspect the actual files in this repository (`src/`, `index.html`, `src/lib/i18n.ts`, `src/lib/session.ts`, `src/pages/LoginPage.tsx`, `src/pages/dashboard/DashboardPage.tsx`, `src/pages/student-portal/StudentDashboardPage.tsx`, `src/main.tsx`, `src/App.tsx`). Report what you find before making large edits, and keep existing routes, portals (admin, teacher, student), payments/receipts, attendance tickets, timetables, exam dates/grades, and Excel import/export working.

Execute in this exact order:

#### Step 1: Audit Only (No Edits Yet)

Inspect the files above and summarize:

1. Where currency formatting uses hardcoded `"USD"` vs `center_settings.currency` (e.g., `TND`).
2. Where render errors could white-screen and how `src/main.tsx` / `App.tsx` / portals are wrapped.
3. Dead or misleading settings/controls: how `center_settings.session_timeout_minutes` is (or isn't) used, how `AddOperatorDialog` / operator creation works, and any leftover/unaligned UI controls (such as QCM if removed from scope).
4. How login identifies users (full-name collisions/case issues vs unique identifier like email/code/username), how `LoginPage.tsx` handles translations via `useI18n()`, and where `document.documentElement.lang` and `document.title` (`system_name`) are set.
5. How active sections/tabs persist across browser refresh, and where slow sequential fetches or broad `select *` + client-side filtering happen on heavy views (like Branches and lists).

#### Step 2: Currency & Crash Recovery (`ErrorBoundary`)

- Replace hardcoded `"USD"` in `src/pages/dashboard/DashboardPage.tsx` and `src/pages/student-portal/StudentDashboardPage.tsx` so amounts format with `center_settings.currency` (such as `TND`) consistently with the Payments view.
- Add a reusable `ErrorBoundary` in `src/main.tsx` (and wrap key portal areas where helpful) showing a clear localized fallback message and a reset/reload action.

#### Step 3: Dead Controls & Settings Alignment

- Wire `center_settings.session_timeout_minutes` into session inactivity/timeout handling (or clearly align/remove unused settings so no control looks active when it does nothing).
- Align `AddOperatorDialog` / operator creation and remove or fix any leftover/unaligned controls (such as QCM if out of scope) to match actual behavior.

#### Step 4: Login UX & Localization

- Support a unique identifier (such as email or unique account code/username) cleanly to avoid full-name collision or case-sensitivity issues.
- Localize `LoginPage.tsx` using `useI18n()` (`t(...)`), update `document.documentElement.lang` dynamically when the language changes, and sync `document.title` with `system_name`.

#### Step 5: Navigation Persistence & Query Responsiveness

- Preserve the active section cleanly across browser refreshes where appropriate (e.g., URL search params or persisted view state) without breaking normal navigation or resetting unexpectedly to the dashboard.
- Optimize heavy views (such as Branches and lists) by reducing unnecessary sequential waterfalls and overly broad `select *` + heavy client-side filtering where targeted queries/fields work cleanly.

#### Step 6: Verification & Summary

- Run `npx tsc -b`, `npm run lint`, and `npm run build` after changes and fix any issues introduced.
- End with a concise summary of what changed, any remaining risks/edge cases, and any manual steps needed (such as SQL/migrations or settings checks).
