# Supabase migrations — security & RLS

Ordered, idempotent SQL for the security work. Read this file before running
anything here: **only `0001` is safe to apply to the current app.**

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
* There is **no `operators` table**; `AddOperatorDialog.tsx` documents that
  operators are not persisted. `operators` only appears as an *optional* table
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
   the actor from the mapping, and stop reading `password` columns. Also:
   * `clearSession()` must call `supabase.auth.signOut()`;
   * route guards should read the auth session, not the cookies (keep the
     cookies only as a UI hint, never as authorisation).
   * Point `LoginPage` at the auth user's email (or a unique username) — the
     current "match the exact trimmed full name" rule is a client-side lookup
     and has no server-side equivalent.
5. **Remove the hardcoded operator** (`admin` / `admin123`) and the default
   `std123` / `tch123` passwords once every person has an auth account.

`supabase/schema.sql` is the reference snapshot for a **fresh pre-auth**
install; do not edit its permissive RLS block until step 2 is complete.

### Step 3 — the lockdown

Run, in order, in the SQL Editor:

```
0002_actor_mapping.sql
0003_rls_role_policies.sql
0004_storage_policies.sql
0005_grants_and_functions.sql
```

Each is idempotent and drops its own policies first, so re-running is safe.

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
| `0002_actor_mapping.sql` | `private.app_actors` (auth user → role + person id), `private.actor_*` / `is_*` helpers, mapping + validation snippets | no (auth) |
| `0003_rls_role_policies.sql` | operator / teacher / student policies for all 21 tables, plus `teacher_can_access_student`, `teacher_owns_exam`, `quiz_is_live`, `student_can_see_exam` | no (auth) |
| `0004_storage_policies.sql` | read kept public, writes restricted to owner path prefixes and operators; `cours` becomes read-only | no (auth) |
| `0005_grants_and_functions.sql` | `anon` reduced to `select` on `center_settings` + `settings`; operator guard on `reconcile_attendance_profiles()`; password-column revoke (commented until login is migrated) | no (auth) |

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

1. **`exam` and `profilePictuer` stay public-read.** Every stored URL is an
   `/object/public/...` URL from `getPublicUrl()` rendered directly by the
   portals. Making them private needs signed URLs (`createSignedUrl`) in
   `src/lib/api.ts` plus a re-render path — a separate frontend change.
2. **The licence is client-side.** `anon` must read `center_settings` before
   login, which includes `license_*`. Moving the gate to an Edge Function with
   the service role is the real fix.
3. **Login stays client-side until step 2.** Until then the cookie session
   remains forgeable and `0002`–`0005` must not be applied.
4. **`planning` is readable by every signed-in user.** `listPlanningForClass()`
   fetches all rows and filters client-side because legacy rows have NULL FKs
   and only a text label; RLS class-scoping would hide timetable entries.
5. **`teachers` is readable by every signed-in user** (name resolution across
   the portals). The `password` column must be removed with the two commented
   `revoke select (password)` statements in `0005`.
6. **`attendance` falls back to name matching** for legacy rows with a NULL
   `user_id`; a renamed student could lose access to those old rows.
7. **No SQL was executed against the live project** while writing these files —
   there is no database connection in this environment. Every policy is written
   to be idempotent, but the checklist above is what proves behaviour.

## 7. Rollback

* `0001`: run `schema.sql` again — policies are recreated as `*_anon_all`.
* `0002`–`0005`: the fastest safe rollback is to re-run the RLS block at the end
  of `supabase/schema.sql` plus `profile-picture-bucket-migration.sql`, which
  restores the permissive pre-auth policies. `private.app_actors` can be left in
  place; dropping the `private` schema afterwards removes it.
