# Supabase migrations — security & RLS

Ordered, idempotent SQL for the security and performance work. Read this file
before running anything here: **only `0001` and `0007` are safe to apply to the
current app.**

---

## 1. What the audit actually found

Reviewed: `supabase/schema.sql`, every `supabase/*.sql` patch,
`src/lib/supabase.ts`, `src/lib/session.ts`, `src/lib/api.ts`,
`src/pages/LoginPage.tsx`, `src/App.tsx`, and every storage upload/read caller.

### The blocker: there is no Supabase Auth

| Finding | Evidence |
| --- | --- |
| The client is a plain anon client | `src/lib/supabase.ts` — `createClient(url, anon/publishable key)`, no session persisted |
| "Login" is a client-side string comparison | `src/pages/LoginPage.tsx` — `listTeachers()` + `listStudents()`, then `teacher.password === password` |
| The session is three forgeable cookies | `src/lib/session.ts` — `role`, `currentStudentId`, `currentTeacherId`, `max-age=86400` |
| Route guards read those cookies | `src/App.tsx` — `getRole() === "operator"`, etc. |
| Passwords are plaintext columns | `students.password` / `teachers.password`, defaults `std123` / `tch123` |

Consequence: **`auth.uid()` is always `NULL`** and every request runs as
`anon`. An RLS policy has no identity to scope to, and "students only see their
own data" cannot be enforced at the database while the client is trusted to
declare who it is.

### RLS state

* 16 tables in `schema.sql` carry `for all to anon using (true) with check (true)`
  (`*_anon_all`): `students, teachers, payments, attendance, courses, exams,
  grades, publications, planning, settings, course_reviews, events, quizzes,
  quiz_responses, absence_billets, center_settings`.
* `user_profiles`, `branches`, `branch_materials` repeat the same permissive
  policy in their own patch files.
* **`programs`, `trainings` and the legacy `settings` table had no RLS at all** —
  exposed purely by Supabase's default `anon` grants.
* **`operators` is a new table** (`supabase/operators-auth-migration.sql`),
  created for the Phase 2 auth rollout. It is also listed as an *optional* table
  in the Backup & Export list.

### Storage state

Nine buckets exist and all are `public = true`. `storage.objects` granted
`anon` `SELECT` + `INSERT` on all of them, plus `UPDATE` + `DELETE` on
`profilePictuer`. Any holder of the publishable key could overwrite or delete
exam PDFs and student avatars.

Upload paths the client actually writes (they are what makes owner scoping
possible later):

| Bucket | Path written by `src/lib/api.ts` |
| --- | --- |
| `cours-covers`, `cours-PDF`, `cours-videos`, `exam` | `teacher-<teachers.id>/<uuid-or-timestamp>-<name>` |
| `profilePictuer` | `<userId>-<uuid>.<ext>` at the bucket root |
| `Logo`, `event-covers`, `university-logo` | random UUID path (operator-only flow) |
| `cours` | legacy read-only; still serves old absolute `thumbnail_url`s |

### Functions

`public.reconcile_attendance_profiles()` is `SECURITY DEFINER` **and** granted to
`anon` with no role check — any publishable-key holder could rewrite
program/training across the whole attendance log. No views exist in the schema.

---

## 2. Why the lockdown is staged

Task 1–3 of the security brief cannot be *activated* without an identity
provider. Denying `anon` on `students`/`teachers` today breaks login for
everyone; scoping rows to `auth.uid()` returns zero rows for everyone. So:

* **`0001` is a consolidation that is safe to run now.** It turns RLS on for
  every public table (closing the three tables that had none) and replaces the
  scattered permissive policies with one identically-permissive policy per
  table. Effective access is unchanged; the later lockdown becomes a clean
  drop-and-replace.
* **`0002`–`0005` are the real lockdown** and are written but **inactive until
  the auth rollout below is done**. Running them early locks every portal out.

Nothing in `src/` was changed by this work: the working app is untouched.

---

## 3. Apply order

### Step 1 — today, safe

Run `0001_baseline_rls_coverage.sql` in the Supabase SQL Editor. Verify with the
drift-guard query at the bottom of that file (must return zero rows).

### Step 2 — the auth rollout (prerequisite, manual)

1. **Enable an auth provider** — Dashboard → Authentication → Providers →
   Email. Turn **"Allow new users to sign up" OFF** (accounts are provisioned by
   an operator, not self-service).
2. **Create one auth user per person** (Dashboard → Authentication → Users, or
   `supabase.auth.admin.createUser` from a trusted environment with the
   **service-role** key — never from this SPA).
3. **Map each user to an app role and person row** — run the `insert into
   private.app_actors ...` block at the bottom of `0002_actor_mapping.sql`, then
   run its unmapped-person validation queries until both return empty.
4. **Switch the frontend login** to `supabase.auth.signInWithPassword`, resolve
   the actor from the mapping, and stop reading `password` columns. This is
   implemented already, behind `VITE_AUTH_MODE`:
   * run `supabase/operators-auth-migration.sql` (operators table, `auth_user_id`
     links, `current_actor()`, `legacy_login()`, `list_accounts()`);
   * set `VITE_AUTH_MODE=auth` in `.env.local` and restart Vite;
   * `clearSession()` calls `supabase.auth.signOut()`, and `AuthGate` in
     `src/App.tsx` rewrites the cookie role from `current_actor()` on every
     load — the cookies stay a UI hint, never the authorisation;
   * `LoginPage` signs in by email; operator rows are managed in
     User Management → Operators and linked by email on first sign-in.
   The legacy path (`legacy_login()` RPC, no table downloads) stays available
   until this flag is flipped.
5. **The hardcoded operator is already gone.** `admin`/`admin123` and the
   `std123`/`tch123` defaults were removed from the client: operators sign in
   with a Supabase Auth account linked to a `public.operators` row (both modes),
   and every new person gets a generated password. Create each person's auth
   user *before* they need to sign in, and keep `legacy_login()` until every
   teacher/student has one.

`supabase/schema.sql` is the reference snapshot for a **fresh pre-auth**
install; do not edit its permissive RLS block until step 2 is complete.

### Step 3 — the lockdown

Run, in order, in the SQL Editor:

```
license-activation-migration.sql
0002_actor_mapping.sql
0003_rls_role_policies.sql
0004_storage_policies.sql
0005_grants_and_functions.sql
0006_qcm_and_event_rpcs.sql
0007_performance_indexes.sql
```

`license-activation-migration.sql` only needs `center_settings`, so it can run
before or after `0005` (which re-grants `activate_license_key()` to `anon` when
the function exists). Skipping it leaves the four `license_*` columns writable
with the publishable key.

Each is idempotent and drops its own policies first, so re-running is safe.
`0007` only builds indexes, so it can be applied on its own, before or after
the auth rollout.
`0006` must run **after** `0003` (it relies on the QCM lockdown) and after
`0002` (it uses the actor helpers).

### Step 4 — dashboard settings to confirm by hand

| Setting | Where | Expected |
| --- | --- | --- |
| Email provider, sign-ups disabled | Authentication → Providers | sign-ups off |
| JWT expiry | Authentication → Sessions | 24h (matches the old cookie lifetime) |
| Bucket visibility | Storage → each bucket | `cours*`, `event-covers`, `Logo`, `university-logo`, `exam`, `profilePictuer` public-read (see limits) |
| Realtime publication | Database → Publications | unchanged: `students, teachers, courses, publications, course_reviews, events, quizzes, quiz_responses` (+ `center_settings` after its patch) |
| `service_role` key | anywhere | **never** in `.env.local`, `src/`, or a `VITE_*` variable |

---

## 4. What each file does

| File | Scope | Safe today? |
| --- | --- | --- |
| `0001_baseline_rls_coverage.sql` | RLS on all 21 public tables, one permissive policy per table, drift-guard query | **yes** |
| `0002_actor_mapping.sql` | `private.app_actors` (auth user → role + person id), `private.actor_*` / `is_*` helpers, `public.auth_role()` / `current_student_id()` / `current_teacher_id()`, idempotent mapping backfill from `auth_user_id` + unique emails, validation snippets | no (auth) |
| `0003_rls_role_policies.sql` | operator / teacher / student policies for all 21 tables (including `operators`), drops every previous policy first, column guard on the person tables, plus `teacher_can_access_*` (branch staffing **or** planning enrolment), `teacher_owns_exam`, `quiz_is_live`, `student_can_see_exam`. Write policies are per command on `attendance` / `absence_billets` so they cannot widen the scoped SELECT | no (auth) |
| `0004_storage_policies.sql` | read kept public, writes restricted to owner path prefixes and operators; `cours` becomes read-only. Drops every policy that mentions one of the nine buckets by catalogue (not by guessed name), so it is re-runnable and a leftover permissive policy cannot survive | no (auth) |
| `0005_grants_and_functions.sql` | `anon` reduced to `select` on `center_settings` + `settings`; operator guard on `reconcile_attendance_profiles()`; table-level `select` rebuilt per column on `students`/`teachers` without `password`; `center_settings` insert/update rebuilt per column without the four `license_*` columns (only `activate_license_key()` may stamp them); `list_accounts()` no longer anon-callable | no (auth) |
| `0006_qcm_and_event_rpcs.sql` | `student_quizzes()`, `submit_quiz_response()`, `student_quiz_result()` (server-side QCM scoring, no answer key before submission) and `set_event_attendance()` (atomic teacher RSVP) | no (auth) |
| `0007_performance_indexes.sql` | Secondary indexes on the columns the SPA filters/orders by: `students(training_id)`, `courses(training_id)`, `payments(student_id, created_at)`, `grades(exam_id, student_id)`, `planning(training_id, date)` + the order/scope pairs for the Pay list, teacher Planning and `exams.teacher_id`. No policy or column change | **yes** |

---

## 5. Verification checklist

Replace `$URL` with `VITE_SUPABASE_URL` and `$KEY` with the publishable key.

### A. Unauthenticated (`anon`) denial — must all fail after step 3

| # | Check | Command | Expected |
| --- | --- | --- | --- |
| A1 | Students table | `curl -s -o /dev/null -w '%{http_code}' "$URL/rest/v1/students?select=id" -H "apikey: $KEY"` | `401`/`403` (not `200`) |
| A2 | Teachers table | same, `/teachers?select=id` | `401`/`403` |
| A3 | Payments | same, `/payments?select=id` | `401`/`403` |
| A4 | Grades | same, `/grades?select=id` | `401`/`403` |
| A5 | Attendance | same, `/attendance?select=id` | `401`/`403` |
| A6 | Absence billets | same, `/absence_billets?select=id` | `401`/`403` |
| A7 | Exams | same, `/exams?select=id` | `401`/`403` |
| A8 | Quizzes | same, `/quizzes?select=id` | `401`/`403` |
| A9 | `quiz_responses` | same, `/quiz_responses?select=id` | `401`/`403` |
| A10 | `user_profiles` | same, `/user_profiles?select=id` | `401`/`403` |
| A11 | Private mapping table | same, `/app_actors?select=*` | `404` (schema not exposed) |
| A12 | Anonymous write | `curl -s -X POST "$URL/rest/v1/students" -H "apikey: $KEY" -H 'Content-Type: application/json' -d '{"full_name":"x"}'` | `401`/`403` |
| A13 | Anonymous storage write | `curl -s -X POST "$URL/storage/v1/object/cours-covers/probe.txt" -H "apikey: $KEY" -H 'Content-Type: text/plain' --data 'x'` | `400`/`403` |
| A14 | Anonymous RPC | `curl -s -X POST "$URL/rest/v1/rpc/reconcile_attendance_profiles" -H "apikey: $KEY" -H 'Content-Type: application/json' -d '{}'` | `401`/`403`/`42501` |
| A15 | Boot reads still work | `curl -s "$URL/rest/v1/center_settings?select=system_name,logo_url&id=eq.1" -H "apikey: $KEY"` | `200` with the row |

### B. Cross-user denial — sign in as a *student* and repeat

| # | Check | Expected |
| --- | --- | --- |
| B1 | `GET /rest/v1/students?select=id` | only your own row |
| B2 | `GET /rest/v1/payments?select=student_id` | only rows where `student_id` = you |
| B3 | `GET /rest/v1/grades?select=student_id` | only your scores |
| B4 | `GET /rest/v1/absence_billets?select=student_id` | only your tickets |
| B5 | `PATCH /rest/v1/students?id=eq.<other id>` | `0` rows updated / `403` |
| B6 | `GET /rest/v1/quiz_responses?select=student_id` | only your responses |
| B7 | `POST /rest/v1/quizzes` | `403` (students never author quizzes) |
| B8 | `GET /rest/v1/exams` | only your class's exams (plus unscoped legacy rows) |
| B9 | `POST /storage/v1/object/exam/teacher-<other>/probe.pdf` | `403` |
| B10 | `GET /rest/v1/quizzes?select=questions` | `[]` (no student SELECT policy — the answer key is unreachable) |
| B11 | `POST /rest/v1/rpc/student_quizzes` | questions with `correctIndex = -1` |
| B12 | `POST /rest/v1/quiz_responses` with `{"score":100}` | `403` (no student write policy; the RPC computes the score) |
| B13 | `POST /rest/v1/rpc/submit_quiz_response` twice for one quiz | second call raises `23505` |
| B14 | `PATCH /rest/v1/students?id=eq.<your id>` with `{"blocked":false}` | `42501` (column guard) |
| B15 | `GET /rest/v1/students?select=password` | `42501` — the column is not granted (0005) |
| B16 | `PATCH /rest/v1/center_settings?id=eq.1` with `{"license_expires_at":"2099-01-01T00:00:00Z"}` | `42501` (only `activate_license_key()` may stamp it) |

### C. Cross-user denial — sign in as a *teacher*

| # | Check | Expected |
| --- | --- | --- |
| C1 | `GET /rest/v1/exams?select=teacher_id` | only rows with your id |
| C2 | `PATCH /rest/v1/exams?id=eq.<other exam>` | `0` rows / `403` |
| C3 | `GET /rest/v1/payments` | empty (teachers are not finance) |
| C4 | `POST /rest/v1/planning` with another `teacher_id` | `403` |
| C5 | `GET /rest/v1/students` | only classes you are staffed on via `branch_materials` |
| C6 | `POST /storage/v1/object/cours-covers/teacher-<other>/x.jpg` | `403` |
| C7 | `POST /storage/v1/object/Logo/x.png` | `403` (operator-only) |

### D. Portals still work (regression, after step 3)

- [ ] Operator: login, dashboard widgets, students/teachers lists, payments +
      receipt print, attendance log + billet print, planning grid, branches,
      exams, publications, events, backup export, settings save.
- [ ] Teacher: login, planning add/edit/delete, course save with thumbnail +
      material upload, exam create + attachment + grades, quiz publish,
      profile photo upload.
- [ ] Student: login, timetable (Monday–Saturday), exams list + scores, planned
      sessions dialog, courses + materials, QCM submit/resubmit, own absence
      tickets, settings photo upload.
- [ ] Branding still renders on `/login` while signed out (A15).

---

## 6. Known limits (not fixed here)

1. **All nine buckets stay public-read.** `0004` replaces only the **write**
   policies; every bucket keeps `public = true` because each stored value is an
   `/object/public/...` URL from `getPublicUrl()` rendered directly by the
   portals (course thumbnails, exam attachments, avatars, the login logo).
   Storage RLS cannot restrict reads on a public bucket, so `exam`, `cours-PDF`
   and `cours-videos` are protected against *writes* only. Read isolation needs
   private buckets plus `createSignedUrl()` at every render/click site and, for
   `exam`/`cours-PDF`, per-object class ownership metadata (a `teacher-<id>/…`
   path says who uploaded a file, not which students may download it). That is
   the remaining Step 4 follow-up.
2. **The license stamp is still readable by `anon`.** The boot flow
   (`src/main.tsx` → `getSettings` → `LicenseGate`) reads `center_settings`
   before login, which includes `license_*`. It is no longer *writable* from the
   client once `license-activation-migration.sql` and `0005` have run
   (`activate_license_key()` stamps it server-side and the four columns are
   revoked), so the expiry cannot be forged — only displayed. Until those files
   run, the old client-side upsert of the license columns is still possible.
3. **Login stays client-side until step 2.** Until then the cookie session
   remains forgeable and `0002`–`0006` must not be applied. `0002` backfills the
   actor mapping from `auth_user_id` links and emails that are unique across the
   person tables; ambiguous emails must be mapped by hand before the flip.
4. **`planning` is class-scoped for students, with a legacy escape hatch.** A
   student sees rows whose `training_id` matches their own **or is NULL**; the
   NULL case is what keeps legacy rows visible, and `listPlanningForClass()`
   still filters those client-side by class label. A teacher sees their own
   sessions, their PFE panels, and the classes they are staffed on.
5. **`teachers` is readable by every signed-in user** (name resolution across
   the portals). The `password` column is revoked from `anon`/`authenticated`
   in `0005`, so the directory no longer leaks logins.
6. **`attendance` falls back to name matching** for legacy rows with a NULL
   `user_id`; a renamed student could lose access to those old rows.
7. **No SQL was executed against the live project** while writing these files —
   there is no database connection in this environment. Every policy is written
   to be idempotent, but the checklist above is what proves behaviour.
8. **QCM integrity needs `VITE_AUTH_MODE=auth`.** `student_quizzes()`,
   `submit_quiz_response()` and `student_quiz_result()` derive the student from
   `auth.uid()` and are granted to `authenticated` only. The cookie (legacy)
   mode has no database identity, so there `listPublishedQuizzes()` still reads
   `quizzes` directly (answer key included) and `submitQuizResponse()` still
   scores in the browser. Both paths stop being reachable once `0003`/`0005`
   deny `anon`, so flip the flag in the same window as the migration.
9. **The password and license lockdowns are rebuilt per column.** Supabase's
   default privileges grant table-level INSERT/UPDATE/DELETE, and PostgreSQL
   ignores a column-level REVOKE while a table-level GRANT exists — so `0005`
   and `license-activation-migration.sql` revoke the table grant and re-grant a
   column list that excludes `students.password`, `teachers.password` and the
   four `center_settings.license_*` columns. Two consequences:
   * `select *` on `students` / `teachers` now fails with `42501`. The SPA never
     does it (explicit `STUDENT_COLUMNS` / `TEACHER_COLUMNS`), but a hand-written
     query must name its columns.
   * A **new** column on `students`, `teachers` or `center_settings` is not
     covered by those grants until `0005` / `license-activation-migration.sql`
     is re-run, so `insert`/`select` on it fails with `42501` in the meantime.

## 7. Rollback

* `0001`: run `schema.sql` again — policies are recreated as `*_anon_all`.
* `0002`–`0006`: the fastest safe rollback is to re-run the RLS block at the end
  of `supabase/schema.sql` plus `profile-picture-bucket-migration.sql`, which
  restores the permissive pre-auth policies. `private.app_actors` can be left in
  place; dropping the `private` schema afterwards removes it.
