# SSM — Audit & Fix List

> Senior review of the Student Manager System.
> Date: 2026-12-03
> Scope: architecture, security, data layer, performance, code quality, runtime smoke test.
> Status of the app: **builds and runs**, but **not safe to deploy publicly as a SaaS** until the P0 items below are fixed.

---

## How this list was produced

- `npx tsc -b` — passes
- `npm run lint` — only the 4 pre-existing warnings
- `npm run build` — passes, but one 2.76 MB main chunk
- Runtime test: launched the app, logged in as operator, opened all 13 operator sections in a real browser
- Database probe: queried the Supabase REST API with **only the public anon/publishable key**, without logging in

---

## Verdict

The frontend is visually coherent and functionally broad. The blocker is the security model: anyone who opens the site can read and modify the entire center's data. Everything else is secondary to that.

---

# P0 — Critical (do not deploy without these)

## 1. The whole database is public

`supabase/schema.sql` creates a permissive policy on the core tables:

```sql
create policy "<table>_anon_all" on public.<table>
  for all to anon using (true) with check (true);
```

Tables covered include `students`, `teachers`, `payments`, `grades`, `attendance`, `exams`, `publications`, `planning`, `quizzes`, `quiz_responses`, `absence_billets` and `center_settings`.

The anon/publishable key is shipped inside the JavaScript bundle, by design. A plain unauthenticated request with that key returned:

- **62 students**
- **29 payments**
- **1 `center_settings` row** (license, branding, all settings)

Because the policy is `for all`, the same key can also **insert, update and delete** any row — including payments, grades, attendance and the license.

Passwords are a plaintext column. `listStudents()` uses `select *` (`src/lib/api.ts:428`), so the login screen downloads every student's and teacher's password into the browser. The same request can select `password` directly.

**Impact:** complete data breach and data-loss risk for any deployment with a public URL.

**Fix:**
- Create Supabase Auth users (or use a small backend / Edge Function) and add an `auth_user_id` mapping to `students` / `teachers`.
- Replace the `anon_all` policies with per-user/per-role policies, e.g. a student can only select their own rows, a teacher only their classes, operators through a role claim.
- Remove anon access to `payments`, `grades`, `attendance`, `quizzes` internals and `center_settings` writes.
- Lock Storage buckets: today `anon` can publicly read and upload to `cours-covers`, `cours-PDF`, `cours-videos`, `exam`, `profilePictuer`, etc.
- Rotate the anon key and any DB password that has ever been exposed.

---

## 2. Authentication is not real authentication

- Passwords are stored and compared in plaintext.
- Operator login is hardcoded: `admin` / `admin123` (`src/pages/LoginPage.tsx:38`).
- The "session" is only a client-set cookie (`src/lib/session.ts`): `role`, `currentStudentId`, `currentTeacherId`.
- Route guards only read that cookie (`src/App.tsx`).
- Anyone can type this in DevTools and become the operator:

```js
document.cookie = "role=operator; path=/";
```

- Cookies are neither `HttpOnly` nor `Secure`.
- No server session, no rate limit, no lockout, no audit of failed logins.
- Default passwords are `std123` / `tch123`.
- Changing `currentStudentId` shows another student's grades/payments.

**Fix:**
- Use Supabase Auth (or a backend) for real credentials and sessions.
- Hash passwords; never ship them to the client.
- Remove the hardcoded admin and the documented default credentials.
- Put authorization on the server (RLS), not in React route components.
- Make logout invalidate a server session.

---

## 3. Licensing is decorative

`src/lib/license.ts` accepts any key matching the pattern `M-XXXX-...`, `3-...` or `Y-...`; there is no signature or server check. The expiry is stored in `center_settings`, which the `anon` role can write. The gate runs only in the browser.

**Impact:** anyone can unlock the app, and anyone can change/extend the expiry.

**Fix:** validate signed license keys on a backend, store the license outside client-writable tables, or remove the licensing feature from the product promise.

---

## 4. Student privacy and QCM cheating

- Students receive all students' data and filter it client-side; the REST API is directly queryable.
- `StudentQcmPage.tsx` receives `correctIndex` for every question (`src/lib/api.ts:6310`) and computes the score in the browser (`StudentQcmPage.tsx:390`).
- `submitQuizResponse()` accepts a `score` from the client (`src/lib/api.ts:6687`).

**Impact:** a student can read the answers in DevTools or submit `score: 100` directly with the public key.

**Fix:**
- Do not send `correctIndex` to the student; send a sanitized quiz payload.
- Score on the server (RPC/Edge Function) and reject client-provided scores.
- Make `quiz_responses` insert-only for the owning student and read-only for the teacher.

---

# P1 — Real bugs / built but bad

## 5. Blank pages have no safety net

`src/main.tsx` renders `<App />` with **no root `ErrorBoundary`**. Only two pages use it:

- `src/pages/student-portal/CoursesPage.tsx`
- `src/components/CourseDetailPage.tsx`

Any render error elsewhere unmounts the React tree → white screen. A missing export (the stale `api.ts` incident) happens before React and cannot be caught by a boundary, but ordinary render errors would be.

**Fix:** wrap the app (and each layout section) with `src/components/ErrorBoundary.tsx`, with a reset and a visible message.

---

## 6. Wrong currency on dashboards

- Payments use `TND` and `center_settings.currency` (`src/pages/pay/paymentTypes.ts:80`).
- `src/pages/dashboard/DashboardPage.tsx:56` hardcodes `currency: "USD"`.
- `src/pages/student-portal/StudentDashboardPage.tsx:101` hardcodes `currency: "USD"`.

Observed at runtime: dashboard shows **“0,00 $US”** while the Payments page shows **“5,350.00 TND”**. The `currency` setting is loaded but ignored by both dashboards.

**Fix:** pass the settings currency (or use a shared `formatCurrency`) and remove the hardcoded USD.

---

## 7. Session timeout setting does nothing

`center_settings.session_timeout_minutes` is read and saved, but never used. `src/lib/session.ts` always sets `max-age=86400` (24 hours).

**Impact:** the Settings page promises a control that has no effect.

**Fix:** either apply the configured timeout to the real session, or remove the setting.

---

## 8. French is incomplete

With French selected, these sections stayed in English at runtime:

- Payments (`Payments`, `Add Payment`, table headers)
- User Management
- Trash
- Branches (`Branches`, `Loading branches…`, descriptions)
- Many table headers and form labels

`index.html` also has a fixed `lang="en"` and the title `student-manager-system`.

The dictionary is keyed by the English copy (`FRENCH["Students"]` in `src/lib/i18n.ts`), so every new string must be translated manually, and missing keys silently fall back to English.

**Fix:**
- Translate the remaining operator sections.
- Set `document.documentElement.lang` from the active language.
- Set `document.title` from `system_name`.
- Consider stable translation keys instead of English copy (or at least add a missing-key check in dev).

---

## 9. Login is slow and over-fetches

Every login fetches **all** teachers and **all** students with `select *`, plus capability probes, then filters in the browser (`src/pages/LoginPage.tsx` + `listTeachers`/`listStudents` in `src/lib/api.ts`). Passwords travel to the client.

**Impact:** slow login, password exposure, and a query that gets worse with every new student.

**Fix:** replace it with a single server-side RPC that checks one username/password and returns one user (or Supabase Auth).

---

## 10. Branches loads slowly

Runtime test: “Loading branches…” stayed for about **5 seconds** before the 6 class cards appeared. It is not crashed — just slow, likely several sequential queries (branches, materials, teachers, students).

**Fix:** fetch the branch page data in parallel, or build one view/RPC that returns the grid in one round trip.

---

## 11. Full-table reads and weak indexes

- The data layer repeatedly does `select *` and filters client-side (`listPlanning`, `listStudents`, dashboard stats, etc.).
- `schema.sql` defines only **10 indexes**. Common lookups are not indexed, e.g. `students.training_id`, `payments.created_at`, `grades.exam_id`, `planning.date`.
- `withTimeout()` rejects the promise but does **not** cancel the request, so abandoned queries keep running.
- Realtime events refetch the whole table.

**Fix:** add pagination, select only needed columns, add indexes on foreign keys and date filters, and use `AbortController` for cancellations.

---

## 12. Bundle size and vulnerable dependency

Build output: **2,763.51 kB main JS (807 kB gzip) in one chunk**.

- `xlsx`, `jspdf`, `jspdf-autotable`, `recharts` and the export helpers are imported eagerly.
- `xlsx@0.18.5` has known **high-severity** prototype-pollution and ReDoS advisories with no npm fix, and it parses user-uploaded files.
- `npm audit` also reports vulnerabilities in transitive tooling (`dompurify`, `cross-spawn`, etc.).

**Fix:**
- Lazy-load routes (`React.lazy` / `Suspense`).
- Dynamically import export modules only when the user clicks Export.
- Split vendor chunks in `vite.config.ts`.
- Replace `xlsx` with a maintained library (or the patched SheetJS build) and validate uploaded files.

---

## 13. Migration drift

There are **31 SQL files** in `supabase/`, applied manually in the SQL Editor, plus runtime column probes (`hasColumn`, `hasExamSemesterColumn`, `hasEventAttendeesColumn`, `missingQuizColumns`, etc.).

**Impact:** features silently depend on whether a patch was run. Writes fail with “run `<file>.sql`”, and schema and code can disagree.

**Fix:** move to the Supabase CLI migration workflow (`supabase migration new`, `supabase db push`), keep `schema.sql` as a snapshot, and stop probing columns at runtime.

---

## 14. Repository hygiene

- **20 `.tmp-*.mjs` debug scripts are committed** (Chrome DevTools leftovers). Remove them.
- `superbase/passwordBD` and `superbase/install.ps1` are committed. `passwordBD` was **not opened**, but a file with that name must be removed from git history and any contained password rotated.
- `src/pages/events/AddEventModal.tsx` is unused (near-duplicate of `EventsView`).
- `jszip` and `@supabase/ssr` are installed but never imported.
- `shadcn` (a CLI) is in `dependencies` instead of `devDependencies`.
- `dist/` is correctly ignored; `.env.local` is correctly ignored by `*.local`.
- **Zero test files and no CI.**

**Fix:** delete dead files, prune unused dependencies, add a `.gitignore` rule for `.tmp-*`, and add a minimal CI pipeline (`lint`, `tsc -b`, `build`).

---

## 15. Architecture / maintainability

- `src/lib/api.ts` is **6,590 lines** — one file for every table and every operation.
- Some components are 1,000+ lines:
  - `src/pages/teacher-portal/MyCoursesPage.tsx` (~48 KB)
  - `src/pages/teacher-portal/PlanningPage.tsx` (~44 KB)
  - `src/components/PlanningEntryForm.tsx` (~44 KB)
- Sections are state, not routes: refresh always returns to the dashboard, and screens cannot be shared as links.
- No tests for money/grades/auth flows.

**Fix:**
- Split `api.ts` by domain (`students.ts`, `payments.ts`, `planning.ts`, …) with a shared client and helpers.
- Extract large forms/tables into smaller components.
- Decide whether deep-linkable sections are needed; if yes, move them to routes or sync the active section to the query string.
- Add Vitest + React Testing Library for units and Playwright for the critical journeys (login → payment → exam → QCM).

---

# What is actually good

- Clean, consistent visual design.
- Centralized data layer: almost all Supabase calls really do live in `api.ts`.
- Good use of realtime + refetch-on-focus instead of polling.
- `withTimeout()` prevents pages from hanging on Loading forever.
- Guarded schema probes produce actionable “run this migration” errors.
- No `dangerouslySetInnerHTML` / raw HTML injection found.
- Typecheck, lint and production build pass.
- Comments explain the non-obvious business rules well.

---

# Recommended order

## P0 — security (do not skip)

1. Replace the cookie/plaintext login with Supabase Auth (or a backend) and per-user RLS.
2. Remove `admin/admin123`, hash passwords, kill the default passwords.
3. Stop exposing `payments`, `grades`, `password` and `quizzes.correctIndex` to the anon role; lock Storage buckets.
4. Remove `superbase/passwordBD` from git and rotate that password.
5. Score quizzes on the server; never trust a client-submitted score.
6. Make licensing server-validated, or remove the feature.

## P1 — quick, visible wins

7. Add a root `ErrorBoundary` (and one per section).
8. Use `settings.currency` in both dashboards.
9. Finish the French translations; set `lang` and `title` dynamically.
10. Enforce `session_timeout_minutes` (or remove the setting).
11. Lazy-load routes and export modules; replace `xlsx`.
12. Speed up the Branches page.

## P2 — engineering health

13. Split `api.ts` by domain, add pagination and indexes.
14. Add Vitest/Playwright tests for login, payments, exams and QCM.
15. Move to Supabase CLI migrations.
16. Delete dead files, unused dependencies and committed debug scripts.
17. Decide on deep-linkable routes for sections.

---

# Practical note

The original “empty page” report was caused by a stale `src/lib/api.ts`: the working copy was an older version missing exports (`resolvePlanningTeacherNames`, `listGradesForExam`, `registrationUrl`, `materialId`, …). That file was restored with `git checkout -- src/lib/api.ts` and the app renders again. Keep an eye on this: a corrupted/stale file in the working tree breaks the whole app at module load, and no error boundary can catch it.

---

# Verification commands

```bash
npm run lint
npx tsc -b
npm run build
```

All three currently pass (build warns only about the large chunk).
