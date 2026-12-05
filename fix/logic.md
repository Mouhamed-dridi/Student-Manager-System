# SSM SaaS Logic Review & Feedback (`logic.md`)

> Review of the core SaaS logic in **Student Manager System (SSM)**, with focused feedback on **Main Login**, **Authentication & Sessions**, **Authorization / Data Model**, **What Is Bad**, **What Needs to Change**, and **What We Can Make Better**.

---

## 0. Status — reconciled against the code (Phase 0 + Phase 2)

This document was written before several fixes landed. The table below is the
authoritative status; the sections underneath keep the original reasoning.

| Claim in this review | Status now | Evidence |
| --- | --- | --- |
| Login scans both tables and leaks every `password` | **Fixed** — no `password` in any `select`; the legacy check runs in the `legacy_login()` RPC | `src/lib/api.ts`, `supabase/operators-auth-migration.sql` |
| Hardcoded `admin` / `admin123` | **Legacy mode only** — gone as soon as `VITE_AUTH_MODE=auth` (the legacy branch is deleted in the follow-up) | `src/pages/LoginPage.tsx` |
| Teacher login case-sensitive, student case-insensitive | **Fixed** — both lowercased, email tried before name, ambiguity reported | `src/pages/LoginPage.tsx`, `legacy_login()` |
| Login strings hardcoded in English | **Fixed** — `useI18n()` + FR dictionary entries | `src/pages/LoginPage.tsx`, `src/lib/i18n.ts` |
| `session_timeout_minutes` ignored | **Fixed** — enforced by `SessionTimeoutGuard`; cookie is still a flat 24 h and the timer does not re-arm after a Settings save | `src/components/SessionTimeoutGuard.tsx`, `src/lib/session.ts` |
| Hardcoded `"USD"` on dashboards | **Fixed** — `formatMoney(amount, center_settings.currency)` everywhere | `src/pages/pay/paymentTypes.ts` |
| No root `ErrorBoundary` | **Fixed** — root + one per portal section | `src/main.tsx`, `src/components/Layout.tsx`, both portal layouts |
| Licensing writes `license_expires_at` from the client | **Fixed** — `activate_license_key()` RPC owns the write; client UPDATE revoked | `src/lib/api.ts`, `supabase/license-activation-migration.sql` |
| `AddOperatorDialog` / operators UI not persisted | **Fixed in Phase 2** — `public.operators` + a wired Operators tab (auth mode) | `supabase/operators-auth-migration.sql`, `src/pages/users/OperatorsPanel.tsx` |
| QCM grading in the browser | **Open but out of scope** — the QCM pages are not mounted in any portal; feature is disabled | `src/pages/teacher-portal/QcmPage.tsx`, `src/pages/student-portal/StudentQcmPage.tsx` |
| Public `anon_all` RLS and open buckets | **Open, already staged** — `0001` is safe to apply now; `0002`–`0005` wait for Auth. Auth mode adds temporary `*_authenticated_all` policies | `supabase/migrations/README.md`, `supabase/operators-auth-migration.sql` |

---

## 1. Current SaaS Logic Overview

| Area | Current Implementation | Where |
| --- | --- | --- |
| **Auth / Login** | Legacy mode: `legacy_login()` RPC (server-side password check, no table download). Auth mode (`VITE_AUTH_MODE=auth`): `supabase.auth.signInWithPassword` + `current_actor()` | [LoginPage.tsx](src/pages/LoginPage.tsx), [auth.ts](src/lib/auth.ts) |
| **Session** | Plain client-side `document.cookie` (`role`, `currentStudentId`, `currentTeacherId`), fixed `max-age=86400`. In auth mode the cookies are a UI hint and `clearSession()` signs out | [session.ts](src/lib/session.ts) |
| **Route Guards** | React wrapper components (`OperatorRoute`, `TeacherRoute`, `StudentRoute`) reading `getRole()` from cookies; auth mode rewrites them from `current_actor()` in `AuthGate` | [App.tsx](src/App.tsx) |
| **Database Access** | Direct Supabase REST calls from browser using the public `anon`/publishable key; `schema.sql` uses `<table>_anon_all` (`using (true) with check (true)`) | [supabase.ts](src/lib/supabase.ts), [api.ts](src/lib/api.ts) |
| **Operators** | `public.operators` table (Phase 2) + a wired Operators tab in auth mode; the auth user is created in the Supabase dashboard with the same email | [operators-auth-migration.sql](supabase/operators-auth-migration.sql), [OperatorsPanel.tsx](src/pages/users/OperatorsPanel.tsx) |
| **Licensing** | Key shape checked in `license.ts`, but activation is server-side: the `activate_license_key()` RPC stamps key/plan/status/expiry (see §0) | [license.ts](src/lib/license.ts), [App.tsx](src/App.tsx), [license-activation-migration.sql](supabase/license-activation-migration.sql) |
| **Multi-tenancy** | Single-center design (`center_settings` pinned to `id = 1`, no `organization_id` / `center_id` column on tables) | [supabase/schema.sql](supabase/schema.sql) |

---

## 2. Deep Feedback on Main Login (`src/pages/LoginPage.tsx`)

### What happens on submit today
1. **Legacy mode** (`VITE_AUTH_MODE` unset): the single built-in operator (`admin` / `admin123`) is accepted first; everything else goes to the `legacy_login()` RPC, which checks the identifier against `teachers` then `students` (email before display name, both case-insensitive) and returns only the matched identity plus a `blocked`/`ambiguous` flag. No row and no password reaches the browser.
2. **Auth mode** (`VITE_AUTH_MODE=auth`): `supabase.auth.signInWithPassword` signs the user in, then `current_actor()` resolves the app role and person id. An unlinked or blocked account is signed out immediately, and "Forgot password?" sends a reset email.
3. Both modes then write the cookie session and navigate to the matching portal.

### Specific problems with Main Login
1. **All user passwords are sent to the browser on every login attempt**
   - `listTeachers()` (`SELECT *`) and `listStudents()` (`*, programs(code), trainings(...)`) return the `password` column to any unauthenticated visitor who opens `/login` and clicks Login.
   - Even without clicking Login, anyone with the public anon key from the JS bundle can query `students` and `teachers` directly.
   - **Status:** fixed in Phase 2 — no client `select` includes `password` any more, and the legacy check runs in `legacy_login()`.
2. **Hardcoded backdoor operator credentials (`admin` / `admin123`)**
   - Shipped in plaintext in the frontend bundle (`src/pages/LoginPage.tsx:33`).
   - There is no real `operators` table or multi-admin support, and no way to change the admin password from the UI.
   - **Status:** `public.operators` + the Operators tab now exist; the hardcoded pair survives only in the legacy branch and disappears when `VITE_AUTH_MODE=auth` becomes the default.
3. **Name-based login causes collisions and brittle UX**
   - Two students (or a teacher and a student) with the same `fullName` will collide: `.find()` silently picks the first row returned by Postgres. If the first matching student has a different password, the second student can **never** log in.
   - Teacher login is case-sensitive (`"Lobna Ouertani"` works, `"lobna ouertani"` fails), while student login is case-insensitive. Users get confused because there is no hint explaining why one fails and the other doesn't.
     - **Status:** fixed — both are case-insensitive now, and email is tried before the display name.
   - Using `email` (or a unique `username` / `code`) is standard and avoids name collisions and case-sensitivity surprises, especially when a user edits their first/last name in Settings.
4. **Slow and unscalable login**
   - Every login fetches 100% of teachers and 100% of students plus capability probes (`generalTrashCapabilities()`). As the center grows, login gets slower and transfers more PII.
5. **Blocked-account timing leak / UX**
   - Checking `blocked === true` after password match prevents unauthenticated user enumeration, which is good, *except* `listStudents()`/`listTeachers()` already leaked the entire user list and `blocked` flags in the network response anyway.
6. **Hardcoded English UI strings on Login**
   - `LoginPage.tsx` does not use `useI18n()` (`"Login"`, `"Name"`, `"Password"`, `"Incorrect name or password."`, `"Access has been blocked by the center."`, `"Checking…"` are all hardcoded English), even though the rest of the app supports French (`fr`) and English (`en`).
   - **Status:** fixed — the page uses `useI18n()` and every string has a French entry.
7. **No password recovery, no rate limiting, no login audit**
   - There is no "Forgot password" flow, no brute-force throttling, and no record of who logged in and when.

---

## 3. What Is Bad (Core Logic & Architecture Problems)

### A. Security & Privacy (Showstoppers for a real SaaS)
- **Public database (`anon_all` RLS):** Any anonymous client with the bundled Supabase key can `SELECT`, `INSERT`, `UPDATE`, and `DELETE` all `students`, `teachers`, `payments`, `grades`, `attendance`, `exams`, `quizzes`, and `center_settings`.
- **Fake client-side sessions:** `src/lib/session.ts` sets plain `document.cookie` values (`role`, `currentStudentId`, `currentTeacherId`). Running `document.cookie = "role=operator; path=/"` in DevTools immediately grants full operator access. Changing `currentStudentId` exposes another student's grades, absences, and payments.
- **Plaintext passwords & shared defaults:** Passwords (`std123`, `tch123`, `opr123`) are stored as plaintext strings in `students`/`teachers`.
- **Client-side QCM grading:** `StudentQcmPage` receives `correctIndex` from the DB and submits `score` from the browser — trivially cheatable via DevTools or REST API.
  - **Status:** out of scope — QCM is disabled; the pages are not mounted in any portal menu.
- **Decorative licensing:** `src/lib/license.ts` only validates a regex (`M-`/`3-`/`Y-`) and writes `license_expires_at` to a publicly writable `center_settings` row. Anyone can bypass or extend it.
  - **Status:** fixed — activation runs through `activate_license_key()` and the client lost UPDATE on the four license columns.
- **Unprotected Storage buckets:** Buckets (`exam`, `cours-PDF`, `profilePictuer`, etc.) allow `anon` reads/writes without server-side role verification.

### B. Broken / Incomplete Logic in App Features
- **`session_timeout_minutes` is ignored:** `center_settings.session_timeout_minutes` can be configured in Settings, but `src/lib/session.ts` hardcodes `max-age=86400` (24 hours) and never checks inactivity or setting changes.
  - **Status:** fixed — `SessionTimeoutGuard` enforces idle minutes. Remaining gap: the cookie is still 24 h and the timer does not re-arm when the setting changes.
- **Operators tab is disconnected from login:** `UserManagement` has an `operators` concept (`OPERATOR_ROLES`, `DEFAULT_OPERATOR_PASSWORD`), but there is no persisted `operators` table and `LoginPage` only checks `admin` / `admin123`.
  - **Status:** the dead operator UI and helpers were removed in Phase 0; the hardcoded `admin` login remains until Auth lands.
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
   - **Status:** both fixed — `formatMoney()` reads the center currency, and `main.tsx` renders the app inside `ErrorBoundary`.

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
