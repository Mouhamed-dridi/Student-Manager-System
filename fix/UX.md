# SSM — UX & Logic Architecture (`UX.md`)

> Describes **how the User Experience (UX) and application logic work together** in **Student Manager System (SSM)** today, where the current client-side logic creates UX/security gaps, and how the target UX + backend logic should behave after the P0/P1 fixes.

---

## 1. High-Level UX & Logic Flow

```mermaid
flowchart TD
    Boot["App Boot (main.tsx)\nLoad cached dark_mode, language, branding\nFetch center_settings row 1"] --> Gate{"LicenseGate (App.tsx)\nlicense_expires_at valid?"}
    Gate -- "Checking" --> LockChecking["LicenseLockScreen (checking)"]
    Gate -- "Expired / Missing" --> LockScreen["LicenseLockScreen (locked)\nAny role sees activation screen"]
    Gate -- "Valid" --> Routes{"Session Check\n(getRole() cookie)"}

    Routes -- "null" --> Login["/login (LoginPage.tsx)"]
    Routes -- "operator" --> Op["/dashboard (Operator Layout)"]
    Routes -- "teacher" --> Tch["/teacher (TeacherLayout)"]
    Routes -- "student" --> Std["/student (StudentLayout)"]

    Login --> AuthChoice{"Credentials"}
    AuthChoice -- "admin / admin123" --> Op
    AuthChoice -- "Teacher match" --> Tch
    AuthChoice -- "Student match" --> Std
```

### Why UX and Logic Are Tightly Coupled Here
- **Single-center branded entry:** Before `/login` even renders, `main.tsx` reads `center_settings` (`id = 1`) so the login card and lock screen display the center's `system_name`, `university_name`, `logo_url`, theme, and language.
- **State-driven portals (not URL sub-routes):** Once inside `/dashboard`, `/teacher`, or `/student`, clicking sidebar items swaps sections in memory via `ViewHistoryProvider` (`pushSection()`), rather than changing the URL path.
- **Instant feedback over optimistic/local stores:** Settings (`branding.ts`, `i18n.ts`, `theme.ts`, `userProfile.ts`) use module-level `useSyncExternalStore` stores so changing an avatar, language, or dark mode updates headers/sidebars immediately.

---

## 2. Screen-by-Screen UX & Underlying Logic

### A. License Gate (`LicenseGate` + `LicenseLockScreen.tsx`)
- **User Experience:**
  - On first load, if a valid cached expiry exists, the app renders immediately while re-checking `center_settings` in the background.
  - If `license_expires_at` is missing or in the past, the entire route tree is replaced by a dark-zinc `LicenseLockScreen` showing an activation key input (`M-` 30d, `3-` 90d, `Y-` 365d) and support contact info.
  - Entering a valid key unlocks the workspace in-place (and across open tabs via Supabase Realtime) without a page reload.
- **Underlying Logic & Gap:**
  - **Current:** Key validation is a client-side regex (`src/lib/license.ts`), and `center_settings` is writable by `anon`. Also, **students and teachers** see the admin activation form if the center's license expires.
  - **Target UX + Logic:** Keep the clean lock screen UX, but validate keys through a server-side Edge Function / RPC, block `anon` writes to `center_settings`, and show a non-admin "Contact your center administrator" message for teachers/students instead of an activation box.

---

### B. Main Login (`LoginPage.tsx`)
- **User Experience:**
  - Single unified login card for all three roles (Operator, Teacher, Student) with `Name`, `Password` (with show/hide toggle), and `Login`.
  - No role selector dropdown — the system infers who you are from your credentials and routes you to `/dashboard`, `/teacher`, or `/student`.
  - Blocked users see `"Access has been blocked by the center."` only after entering the correct password; wrong credentials show `"Incorrect name or password."`.
- **Underlying Logic & UX Friction:**
  - **Current:**
    1. Checks hardcoded `admin` / `admin123` first.
    2. Downloads **all** teachers and students (`SELECT *` including plaintext `password`) into the browser.
    3. Matches teachers **case-sensitively** by `fullName`, and students **case-insensitively** by `fullName`.
    4. Sets plain `document.cookie` values (`role`, `currentStudentId`, `currentTeacherId`).
  - **Why this hurts UX as well as security:**
    - **Duplicate names lock users out:** Two students with the same name collide; the second student can never sign in.
    - **Name edits break login:** If a student or teacher updates their first/last name in Settings, their login username silently changes.
    - **Case-sensitivity surprise:** Teachers typing lowercase fail while students succeed.
    - **Slow login:** Scales linearly with total student/teacher count.
    - **Untranslated screen:** `LoginPage.tsx` uses hardcoded English strings even when the center language is French.
  - **Target UX + Logic:**
    - Keep the unified single-card login UX (no confusing role dropdown), but authenticate by **Email** (or unique username/code) via **Supabase Auth** (`signInWithPassword`), localized with `useI18n()`.
    - Derive role and linked profile (`operator` / `teacher` / `student`) from the authenticated session + server-side JWT/RLS, never from editable cookies.

---

### C. Session Lifecycle & Timeout (`session.ts` + `SettingsPage.tsx`)
- **User Experience:**
  - Operators can configure `session_timeout_minutes` in Settings.
  - Users stay signed in across page refreshes, and clicking Logout clears the session and returns to `/login`.
  - Browser back-button / exit confirmation (`ExitGuard`) prevents accidental logouts.
- **Underlying Logic & Gap:**
  - **Current:** `session.ts` hardcodes `max-age=86400` (24 hours) on plain cookies; `session_timeout_minutes` is saved to `center_settings` but never enforced.
  - **Target UX + Logic:** Track real activity / token expiry against `session_timeout_minutes` (with a clean "Session expired, please sign in again" notice on `/login`), or remove the setting if Supabase Auth's standard refresh-token lifecycle is preferred.

---

### D. Operator Portal (`/dashboard`)
- **User Experience:**
  - Collapsible sidebar navigation across 13+ sections (Dashboard KPIs, Students, Teachers, Branches/Classes, Planification, Attendance & Absence Billets, Payments & Receipts, Events, Publications, User Management, Trash, Settings, Backup & Export).
  - Row clicks open full-page profiles (`StudentProfilePage`, `TeacherProfilePage`) or side sheets (`EditStudentSheet`, `EditTeacherSheet`) with instant avatar updates.
  - **User Management** includes Students, Teachers, and an `Operators` tab (`AddOperatorDialog`).
- **Underlying Logic & Gaps:**
  - **Operators tab is non-persistent:** Creating an operator in the UI does not create a real DB/Auth account; only `admin/admin123` can log in.
  - **Currency mismatch:** Operator Dashboard (`DashboardPage.tsx`) hardcodes `"USD"` while Payments uses `center_settings.currency` (e.g. `TND`).
  - **Slow Branches load:** Sequential/heavy queries cause ~5s loading times on the Branches view.
  - **Partial French translations:** Several operator tables (Payments, User Management, Trash, Branches) fall back to English when French is active.

---

### E. Teacher Portal (`/teacher`)
- **User Experience:**
  - Focused workspace for **My Class**, **Planning** (Grid & Linear views, day-level `+` actions, free-text course title + suggestions, daily material attachments), **Courses**, **Exams** (`Create Exam`, `Exams Table`, `Exam Score` with strict `Class -> Exam -> Add Score` flow), **QCM** (if enabled), **Events**, and **Settings**.
  - Multi-class/transverse teachers (e.g., ERP/SAP) resolve all assigned `CAP`/`BTP`/`BTS` classes from `branch_materials` + `planning`.
- **Underlying Logic & Gap:**
  - **Current:** Teacher scoping (`teacherId`) is filtered in the React client after fetching shared tables; RLS does not stop another user from querying or mutating another teacher's exams, grades, or planning rows.
  - **Target UX + Logic:** Keep the exact same multi-class UI flow, backed by RLS policies where teachers can only read/write rows for their `teacher_id` or assigned branches.

---

### F. Student Portal (`/student`)
- **User Experience:**
  - Read-only portal for weekly **Planning** (Mon–Sat Notion-style agenda), **Courses** (filtered by branch `branch_materials`), **Absences**, **Announcements**, **My Payments** (KPI cards + printable receipts), **Exams & Exam Scores**, **QCM**, **Events**, and **Settings** (2-column responsive profile + general preferences).
- **Underlying Logic & Gaps:**
  - **Current:**
    - `StudentDashboardPage.tsx` hardcodes `"USD"` instead of `center_settings.currency`.
    - `StudentQcmPage.tsx` receives `correctIndex` in the quiz payload and submits `score` from the browser.
    - All student records/payments/grades are readable via the public `anon` key if queried directly.
  - **Target UX + Logic:**
    - Same student UI, but RLS restricts every query to `auth.uid()`'s student record (`payments`, `grades`, `attendance`, `absence_billets`, `quiz_responses`) and class scope (`planning`, `courses`, `exams`).
    - QCM answers are graded server-side via RPC before returning the result card to the student.

---

## 3. Summary: UX Principles to Preserve vs. Logic to Fix

| Keep (Good UX) | Fix (Bad Logic) |
| --- | --- |
| Unified single-card `/login` without role dropdowns | Replace `admin/admin123`, plaintext passwords, and `SELECT *` table scans with Supabase Auth + email login |
| Instant theme, branding, and language switching | Persist real `operators`, localize `LoginPage.tsx`, set `document.title` & `lang`, and finish French keys |
| Multi-class teacher workflows (`My Class`, `Planning`, `Exam Score`) | Enforce `teacher_id` / `student_id` / `role` access in Postgres RLS & Storage policies |
| Clean student financial KPIs & printable receipts/billets | Unify `center_settings.currency` across dashboards (remove hardcoded `"USD"`) |
| Safe `ErrorBoundary` fallback on Courses | Add root `ErrorBoundary` in `main.tsx` so render errors never cause a blank white screen |
| Fast perceived navigation inside portals | Add DB indexes, targeted column selects, pagination, and lazy-loaded heavy chunks (`xlsx`, `jspdf`, `recharts`) |
