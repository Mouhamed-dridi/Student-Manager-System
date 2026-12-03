Act as a senior full-stack TypeScript and Supabase engineer working on the SSM (Student Manager System) React + TypeScript + Supabase app.
Do NOT guess or make blind rewrites—first inspect the actual files in the repository (`src/`, `supabase/`, `package.json`, `.gitignore`), list what you find, and implement fixes safely in small, well-verified steps.

Priority 0 (P0 — Security & Access Control — Fix First):

1. Lock down Supabase Row-Level Security (RLS) and role access:
   - Never rely on `for all to anon using (true)` on sensitive tables (`students`, `teachers`, `payments`, `grades`, `attendance`, `exams`, `publications`, `planning`, `quizzes`, `quiz_responses`, `absence_billets`, `center_settings`).
   - Enable RLS on all public tables, write scoped policies per role/operation, and never expose plaintext passwords or `select *` password columns to the client.
   - Restrict Storage buckets (`cours-covers`, `cours-PDF`, `cours-videos`, `exam`, `profilePictuer`, etc.) so unauthenticated `anon` users cannot freely read/write private center files.
   - Never expose `service_role` keys in frontend code.
2. Replace fake cookie/plaintext login:
   - Remove hardcoded `admin` / `admin123` and default plaintext credentials (`std123` / `tch123`), and stop trusting client-set cookies (`role`, `currentStudentId`, `currentTeacherId`) for authorization.
   - Integrate proper authentication / server-side session checks and enforce authorization in RLS rather than only in React route guards.
3. Fix licensing and quiz/exam integrity:
   - Do not allow client-writable license expiry or browser-only key pattern checks to act as a real security gate (either validate server-side or remove/clarify the feature).
   - If quiz/exam grading is present, do not ship `correctIndex` to the client or trust a client-supplied `score`; compute/validate scores server-side.
4. Repository hygiene & secrets cleanup:
   - Remove committed `.tmp-*.mjs` debug files, check for/remove sensitive files like `superbase/passwordBD`, add `.tmp-*` and local secret patterns to `.gitignore`, and note any credentials that must be rotated in the Supabase/Netlify dashboards.

Priority 1 (P1 — Runtime Stability, Accuracy & Bundle):
5. Add a root `ErrorBoundary` in `src/main.tsx` (and around major portal sections) with a clean fallback UI and reset action.
6. Fix hardcoded `"USD"` in `src/pages/dashboard/DashboardPage.tsx` and `src/pages/student-portal/StudentDashboardPage.tsx` so both use `center_settings.currency` (such as `TND`).
7. Enforce `center_settings.session_timeout_minutes` instead of hardcoding a fixed timeout, or clearly align the setting with actual session behavior.
8. Complete missing French translations in `src/lib/i18n.ts` and dynamically update `document.documentElement.lang` and `document.title` (`system_name`).
9. Optimize slow/heavy queries and bundle size:

- Avoid loading full tables (`select *`) on login or every realtime event where targeted queries/pagination work.
- Add missing database indexes on foreign keys and frequently filtered/sorted columns (including columns used in RLS policies).
- Lazy-load routes and heavy export/chart libraries (`xlsx`, `jspdf`, `jspdf-autotable`, `recharts`) when needed.

Rules for execution:

- Preserve existing exports, portal routes, and working features (admin, teacher, student portals, Excel import/export, payments, receipts, attendance tickets, timetables, exam dates/grades).
- After each major change, run `npx tsc -b`, `npm run lint`, and `npm run build` (and summarize any SQL migrations or manual Supabase/Netlify dashboard steps needed).
