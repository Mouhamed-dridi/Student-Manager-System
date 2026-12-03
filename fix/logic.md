# SSM SaaS Logic Review & Feedback (`logic.md`)

> Review of the core SaaS logic in **Student Manager System (SSM)**, with focused feedback on **Main Login**, **Authentication & Sessions**, **Authorization / Data Model**, **What Is Bad**, **What Needs to Change**, and **What We Can Make Better**.

---

## 1. Current SaaS Logic Overview

| Area | Current Implementation | Where |
| --- | --- | --- |
| **Auth / Login** | Hardcoded `admin` / `admin123` + client-side table scan (`listTeachers()`, `listStudents()`) with plaintext `password` comparison | [LoginPage.tsx](src/pages/LoginPage.tsx) |
| **Session** | Plain client-side `document.cookie` (`role`, `currentStudentId`, `currentTeacherId`), fixed `max-age=86400` | [session.ts](src/lib/session.ts) |
| **Route Guards** | React wrapper components (`OperatorRoute`, `TeacherRoute`, `StudentRoute`) reading `getRole()` from cookies | [App.tsx](src/App.tsx) |
| **Database Access** | Direct Supabase REST calls from browser using the public `anon`/publishable key; `schema.sql` uses `<table>_anon_all` (`using (true) with check (true)`) | [supabase.ts](src/lib/supabase.ts), [api.ts](src/lib/api.ts) |
| **Operators** | No `operators` table in DB; only the single hardcoded `admin` login works (`AddOperatorDialog` is not persisted) | [userAccounts.ts](src/pages/users/userAccounts.ts), [AddOperatorDialog.tsx](src/pages/users/AddOperatorDialog.tsx) |
| **Licensing** | Client-side regex check (`M-`, `3-`, `Y-`) writing `license_expires_at` to `center_settings` id `1`, gated in React (`LicenseGate`) | [license.ts](src/lib/license.ts), [App.tsx](src/App.tsx) |
| **Multi-tenancy** | Single-center design (`center_settings` pinned to `id = 1`, no `organization_id` / `center_id` column on tables) | [supabase/schema.sql](supabase/schema.sql) |

---

## 2. Deep Feedback on Main Login (`src/pages/LoginPage.tsx`)

### What happens on submit today
1. If `name.trim() === "admin"` and `password === "admin123"`, it sets `document.cookie = "role=operator"` and navigates to `/dashboard`.
2. Otherwise, it calls `Promise.all([listTeachers(), listStudents()])`, which runs `SELECT *` on both tables and downloads **every active teacher and student row (including `password`)** into the browser.
3. It searches `teachers` by **exact, case-sensitive** `fullName.trim() === query` and compares `teacher.password === password`.
4. If not matched, it searches `students` by **case-insensitive** `fullName.trim().toLowerCase() === query.toLowerCase()` and compares `student.password === password`.
5. Only **after** the password matches does it check `blocked === true` and show `"Access has been blocked by the center."`.

### Specific problems with Main Login
1. **All user passwords are sent to the browser on every login attempt**
   - `listTeachers()` (`SELECT *`) and `listStudents()` (`*, programs(code), trainings(...)`) return the `password` column to any unauthenticated visitor who opens `/login` and clicks Login.
   - Even without clicking Login, anyone with the public anon key from the JS bundle can query `students` and `teachers` directly.
2. **Hardcoded backdoor operator credentials (`admin` / `admin123`)**
   - Shipped in plaintext in the frontend bundle (`src/pages/LoginPage.tsx:33`).
   - There is no real `operators` table or multi-admin support, and no way to change the admin password from the UI.
3. **Name-based login causes collisions and brittle UX**
   - Two students (or a teacher and a student) with the same `fullName` will collide: `.find()` silently picks the first row returned by Postgres. If the first matching student has a different password, the second student can **never** log in.
   - Teacher login is case-sensitive (`"Lobna Ouertani"` works, `"lobna ouertani"` fails), while student login is case-insensitive. Users get confused because there is no hint explaining why one fails and the other doesn't.
   - Using `email` (or a unique `username` / `code`) is standard and avoids name collisions and case-sensitivity surprises, especially when a user edits their first/last name in Settings.
4. **Slow and unscalable login**
   - Every login fetches 100% of teachers and 100% of students plus capability probes (`generalTrashCapabilities()`). As the center grows, login gets slower and transfers more PII.
5. **Blocked-account timing leak / UX**
   - Checking `blocked === true` after password match prevents unauthenticated user enumeration, which is good, *except* `listStudents()`/`listTeachers()` already leaked the entire user list and `blocked` flags in the network response anyway.
6. **Hardcoded English UI strings on Login**
   - `LoginPage.tsx` does not use `useI18n()` (`"Login"`, `"Name"`, `"Password"`, `"Incorrect name or password."`, `"Access has been blocked by the center."`, `"Checking…"` are all hardcoded English), even though the rest of the app supports French (`fr`) and English (`en`).
7. **No password recovery, no rate limiting, no login audit**
   - There is no "Forgot password" flow, no brute-force throttling, and no record of who logged in and when.

---

## 3. What Is Bad (Core Logic & Architecture Problems)

### A. Security & Privacy (Showstoppers for a real SaaS)
- **Public database (`anon_all` RLS):** Any anonymous client with the bundled Supabase key can `SELECT`, `INSERT`, `UPDATE`, and `DELETE` all `students`, `teachers`, `payments`, `grades`, `attendance`, `exams`, `quizzes`, and `center_settings`.
- **Fake client-side sessions:** `src/lib/session.ts` sets plain `document.cookie` values (`role`, `currentStudentId`, `currentTeacherId`). Running `document.cookie = "role=operator; path=/"` in DevTools immediately grants full operator access. Changing `currentStudentId` exposes another student's grades, absences, and payments.
- **Plaintext passwords & shared defaults:** Passwords (`std123`, `tch123`, `opr123`) are stored as plaintext strings in `students`/`teachers`.
- **Client-side QCM grading:** `StudentQcmPage` receives `correctIndex` from the DB and submits `score` from the browser — trivially cheatable via DevTools or REST API.
- **Decorative licensing:** `src/lib/license.ts` only validates a regex (`M-`/`3-`/`Y-`) and writes `license_expires_at` to a publicly writable `center_settings` row. Anyone can bypass or extend it.
- **Unprotected Storage buckets:** Buckets (`exam`, `cours-PDF`, `profilePictuer`, etc.) allow `anon` reads/writes without server-side role verification.

### B. Broken / Incomplete Logic in App Features
- **`session_timeout_minutes` is ignored:** `center_settings.session_timeout_minutes` can be configured in Settings, but `src/lib/session.ts` hardcodes `max-age=86400` (24 hours) and never checks inactivity or setting changes.
- **Operators tab is disconnected from login:** `UserManagement` has an `operators` concept (`OPERATOR_ROLES`, `DEFAULT_OPERATOR_PASSWORD`), but there is no persisted `operators` table and `LoginPage` only checks `admin` / `admin123`.
- **Single-tenant data model disguised as SaaS:** `center_settings` is hardcoded to `id = 1`. Every table lacks a `tenant_id` / `center_id`. You cannot host multiple schools/centers on one database without either spinning up a separate Supabase project per customer or adding tenant isolation.
- **Client-side filtering everywhere:** `listPlanningForClass`, `listStudents`, `listTeachers`, and dashboard stats frequently pull full tables (`select *`) and filter in JS.
- **Runtime schema probing instead of real migrations:** `api.ts` (~7,000 lines) has dozens of `hasColumn` / capability probes because 30+ SQL files in `supabase/` are applied manually.

---

## 4. What Needs to Change (Prioritized)

### P0 — Must Fix Before Any Public / Production SaaS Launch
1. **Replace custom cookie/plaintext login with Supabase Auth (or a real backend API):**
   - Use `supabase.auth.signInWithPassword({ email, password })` (or a server-side auth endpoint issuing `HttpOnly`, `Secure`, `SameSite=Lax` cookies).
   - Link `students`, `teachers`, and `operators` to `auth.users(id)` (`auth_user_id uuid unique`).
   - Store role (`operator` / `teacher` / `student`) in JWT `app_metadata` or a server-protected `user_roles` table — never in a user-editable cookie.
2. **Lock down RLS policies & Storage buckets:**
   - Drop all `<table>_anon_all` policies.
   - Enforce per-role / per-user RLS in Postgres:
     - `operator`: full access (within their center).
     - `teacher`: read/write only their assigned classes, planning, exams, grades, courses, and quizzes.
     - `student`: read-only on their own profile, payments, grades, attendance, billets, and class planning/courses; insert-only on `quiz_responses` (without `score`).
   - Restrict Storage bucket policies to authenticated users with matching roles.
3. **Eliminate `admin` / `admin123` and plaintext passwords:**
   - Remove the hardcoded check in `LoginPage.tsx`.
   - Drop `password` columns from `students` and `teachers` once migrated to `auth.users` (or if keeping custom auth temporarily behind an RPC, hash with `pgcrypto` `crypt()`/`gen_salt('bf')` and never return `password` in `SELECT`).
4. **Move QCM scoring & license validation to the server:**
   - Strip `correctIndex` from student quiz queries (use a Postgres view or RPC).
   - Compute `quiz_responses.score` inside a Postgres RPC / Edge Function on submit.
   - Validate license keys server-side (Edge Function / signed tokens) and make `center_settings` license columns non-writable by `anon` or regular users.

### P1 — Important Logic & UX Fixes
5. **Login by Email (or unique Username) instead of Full Name:**
   - Avoids duplicate-name collisions and decouples login identity from display-name edits in Settings.
6. **Localize `LoginPage.tsx`:**
   - Wrap all labels, placeholders, buttons, and error messages with `useI18n()` (`t(...)`).
7. **Enforce `session_timeout_minutes` (or remove the UI setting):**
   - Track last-activity timestamp / token expiry and auto-sign out when idle past the configured minutes.
8. **Persist Operators properly:**
   - Either back `operators` with real `auth.users` + `operators` table or remove the unpersisted UI until ready.
9. **Fix currency & ErrorBoundary gaps:**
   - Use `center_settings.currency` consistently on Operator and Student dashboards (instead of hardcoded `"USD"`).
   - Add a root `ErrorBoundary` in `src/main.tsx`.

---

## 5. What We Can Make Better (Next-Level Improvements)

1. **True Multi-Tenant SaaS Architecture (if serving multiple centers from one app):**
   - Add a `centers` (tenants) table and `center_id` foreign key on all core tables (`students`, `teachers`, `programs`, `trainings`, `payments`, `planning`, `exams`, `center_settings`).
   - Scope every RLS policy by `center_id = auth_center_id()`.
   - Support subdomain or center-code routing on `/login` so each center gets its own branded login and isolated data.
2. **Better Onboarding & Account Activation Flow:**
   - Instead of giving everyone `std123` / `tch123`, generate one-time invite links or temporary passwords that force a password change on first login.
   - Add a "Forgot password" email reset flow via Supabase Auth.
3. **Server-Side Queries, Pagination & Caching:**
   - Replace `select *` + client-side `.filter()` in `api.ts` with targeted column selects, `.eq()`/`.range()` pagination, and database indexes on `students(training_id)`, `payments(created_at)`, `grades(exam_id)`, `planning(date)`.
   - Split `src/lib/api.ts` (~7,000 lines) into domain modules (`src/lib/api/auth.ts`, `students.ts`, `planning.ts`, `exams.ts`, `payments.ts`).
4. **Automated Migration & Testing Pipeline:**
   - Consolidate the 30+ manual SQL scripts into ordered Supabase CLI migrations (`supabase/migrations/`) and remove runtime `hasColumn` probes.
   - Add Vitest unit tests for business logic (grade calculation, license validation, planning conflict detection, payment diffs) and Playwright smoke tests for Login → Portal flows.
5. **Security Observability:**
   - Add an `audit_logs` table (or log auth/payment/grade mutations) recording actor, timestamp, action, and target ID so centers have real accountability.
