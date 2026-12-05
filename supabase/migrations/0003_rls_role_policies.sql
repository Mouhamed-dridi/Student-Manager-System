-- ============================================================================
-- 0003 — Role- and ownership-scoped RLS policies (REQUIRES AUTH ROLLOUT)
-- ============================================================================
-- Apply ONLY after 0002 and after README.md STEP 2 (Supabase Auth live and the
-- frontend logging in through `supabase.auth.signInWithPassword`). Running it
-- while the app still authenticates with the cookie session will lock every
-- portal out, because `anon` is denied on all of these tables below and
-- `authenticated` has no mapped actor, so every policy evaluates to false.
--
-- Requires 0002 (private.app_actors + actor helpers) and 0001. It also replaces
-- the temporary `<table>_authenticated_all` policies created by
-- `supabase/operators-auth-migration.sql`.
--
-- PRE-CONDITIONS (run their patches first on a database that lacks them):
--   branches / branch_materials   -> teacher scoping below reads them
--   user_profiles                 -> avatar/social-link policies
--   absence_billets               -> absence-ticket policies
--   operators                     -> Phase 2 (operators-auth-migration.sql)
--
-- Idempotent: every policy on the target tables is dropped first, so re-running
-- replaces the previous set rather than failing with "policy already exists".
--
-- POLICY MODEL
--
--   operator  — full read/write of centre operations. `private.is_operator()`.
--   teacher   — owns their planning sessions, exams, courses, quizzes and the
--               reviews/grades that hang off them; may read the roster of a
--               class they are staffed on. Ownership is the person id resolved
--               from `private.app_actors`, never a value sent by the client.
--   student   — reads own row, own payments/grades/attendance/billets/reviews,
--               the courses/planning/exams of their own class, and published
--               quizzes through `student_quizzes()` (never the raw answer key).
--               Writes only their own profile row, their own reviews and their
--               own quiz responses through `submit_quiz_response()`.
--
--   Anything not explicitly granted is denied (RLS default-deny), and 0005
--   removes the `anon` table grants for every table here.
--
-- SERVICE ROLE: `service_role` bypasses RLS by design and is never shipped to
-- the browser (src/lib/supabase.ts only ever reads the anon/publishable key).
-- ============================================================================

-- ------------------------------------------------------------ domain helpers --

-- Staffed on this class? Two sources, mirroring `teacherExamClasses()` in
-- src/lib/api.ts: `branch_materials` (the official staffing) and `planning` (a
-- teacher can hold sessions — or an exam — for a class whose material row was
-- never filled in). Without the second source a teacher would lose access to
-- their own exam rosters on a branch_materials gap.
--
-- `planning.training_id` comes from an optional patch, so it is read through
-- jsonb: referencing the column directly would make this function raise 42703
-- on a database that has not run planning-program-training-migration.sql, and
-- every policy calling it would fail.
create or replace function private.teacher_can_access_training(p_training_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.branches b
      join public.branch_materials bm on bm.branch_id = b.id
     where b.training_id = p_training_id
       and bm.teacher_id = private.actor_person_id()
  )
  or exists (
    select 1
      from public.planning p
     where (to_jsonb(p) ->> 'training_id')::uuid = p_training_id
       and (
         p.teacher_id = private.actor_person_id()
         -- `?` tests array membership of a string. `@> to_jsonb(uuid)` would
         -- compare an array against a scalar, which is always false (jsonb
         -- containment needs arrays on both sides for the array form).
         or coalesce(to_jsonb(p) -> 'jury_teacher_ids', '[]'::jsonb)
              ? private.actor_person_id()::text
       )
  )
$$;

-- Staffed on the class the student belongs to?
create or replace function private.teacher_can_access_student(p_student_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.students s
     where s.id = p_student_id
       and private.teacher_can_access_training(s.training_id)
  )
$$;

-- Teacher owns this exam / quiz? Used instead of a subquery so the policy does
-- not re-enter the target table's own RLS.
create or replace function private.teacher_owns_exam(p_exam_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.exams e
     where e.id = p_exam_id
       and e.teacher_id = private.actor_person_id()
  )
$$;

-- A published, non-deleted quiz is the only kind a student may answer.
create or replace function private.quiz_is_live(p_quiz_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.quizzes q
     where q.id = p_quiz_id
       and q.is_published
       and coalesce((to_jsonb(q) ->> 'is_deleted')::boolean, false) = false
  )
$$;

-- Is this exam visible to the calling student's class?
--
-- Takes the whole row as jsonb so the policy still works on databases where the
-- optional `exams-class-migration.sql` columns (`branch_id`, `training_id`) do
-- not exist. Mirrors `listExamsForStudentClass()` in src/lib/api.ts: the branch
-- id wins, then the stable training FK, then the legacy text snapshot, and a row
-- with no scope at all stays visible instead of disappearing.
create or replace function private.student_can_see_exam(p_exam jsonb)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.students s
     where s.id = private.actor_person_id()
       and (
         -- explicit branch snapshot
         ((p_exam ->> 'branch_id') is not null and exists (
            select 1 from public.branches b
             where b.id = (p_exam ->> 'branch_id')::uuid
               and b.training_id = s.training_id))
         -- stable FK snapshot
         or ((p_exam ->> 'branch_id') is null
             and (p_exam ->> 'training_id') is not null
             and (p_exam ->> 'training_id')::uuid = s.training_id)
         -- legacy text snapshot, compared with the student's training name
         or ((p_exam ->> 'branch_id') is null
             and (p_exam ->> 'training_id') is null
             and (p_exam ->> 'training') is not null
             and lower(p_exam ->> 'training') = lower(coalesce(
                   (select t.name from public.trainings t where t.id = s.training_id), '')))
         -- fully unscoped legacy row
         or ((p_exam ->> 'branch_id') is null
             and (p_exam ->> 'training_id') is null
             and (p_exam ->> 'training') is null)
       )
  )
$$;

revoke execute on function private.teacher_can_access_training(uuid) from public, anon;
revoke execute on function private.teacher_can_access_student(uuid) from public, anon;
revoke execute on function private.teacher_owns_exam(uuid) from public, anon;
revoke execute on function private.quiz_is_live(uuid) from public, anon;
revoke execute on function private.student_can_see_exam(jsonb) from public, anon;

grant execute on function private.teacher_can_access_training(uuid) to authenticated;
grant execute on function private.teacher_can_access_student(uuid) to authenticated;
grant execute on function private.teacher_owns_exam(uuid) to authenticated;
grant execute on function private.quiz_is_live(uuid) to authenticated;
grant execute on function private.student_can_see_exam(jsonb) to authenticated;

-- --------------------------------------------- remove the permissive policies --
-- Drop EVERY policy on the tables this file owns. That removes 0001's
-- `<table>_open_all`, schema.sql's `<table>_anon_all`, the Phase 2
-- `<table>_authenticated_all` mirror and any hand-written leftovers, which makes
-- this file genuinely re-runnable.
do $$
declare
  r record;
begin
  for r in
    select tablename, policyname
      from pg_policies
     where schemaname = 'public'
       and tablename = any (array[
         'programs', 'trainings', 'students', 'teachers', 'payments', 'settings',
         'center_settings', 'attendance', 'absence_billets', 'courses',
         'course_reviews', 'events', 'exams', 'grades', 'publications',
         'planning', 'quizzes', 'quiz_responses', 'branches', 'branch_materials',
         'user_profiles', 'operators'
       ])
  loop
    execute format('drop policy if exists %I on public.%I', r.policyname, r.tablename);
  end loop;
end $$;

do $$
declare
  t text;
begin
  foreach t in array array[
    'programs', 'trainings', 'students', 'teachers', 'payments', 'settings',
    'center_settings', 'attendance', 'absence_billets', 'courses',
    'course_reviews', 'events', 'exams', 'grades', 'publications', 'planning',
    'quizzes', 'quiz_responses', 'branches', 'branch_materials', 'user_profiles',
    'operators'
  ]
  loop
    continue when to_regclass('public.' || t) is null;
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

-- ============================================================================
-- Reference data — readable by every signed-in user, written by operators only
-- ============================================================================
-- programs / trainings / branches / branch_materials feed every dropdown, the
-- class grid and the teacher-staffing match in `materialSpecialty.ts`, so all
-- three portals need to read them. None of them carries personal data.

do $$
declare
  t text;
begin
  foreach t in array array['programs', 'trainings', 'branches', 'branch_materials'] loop
    continue when to_regclass('public.' || t) is null;

    execute format(
      'create policy %I on public.%I for select to authenticated using (true)',
      t || '_select_authenticated', t
    );

    execute format(
      'create policy %I on public.%I for all to authenticated
         using (private.is_operator()) with check (private.is_operator())',
      t || '_write_operator', t
    );
  end loop;
end $$;

-- ============================================================================
-- operators — persisted admin/operator accounts (Phase 2 table)
-- ============================================================================
-- An operator row is a privilege grant: a student who could insert one with
-- their own email would be resolved as an operator by `current_actor()`. Only
-- an existing operator (or the service role / SQL Editor) may touch the table.
do $$
begin
  if to_regclass('public.operators') is not null then
    execute $p$
      create policy operators_select_operator on public.operators
        for select to authenticated
        using (private.is_operator())
    $p$;
    execute $p$
      create policy operators_write_operator on public.operators
        for all to authenticated
        using (private.is_operator())
        with check (private.is_operator())
    $p$;
  end if;
end $$;

-- ============================================================================
-- students
-- ============================================================================
create policy students_select_scoped on public.students
  for select to authenticated
  using (
    private.is_operator()
    or id = private.actor_person_id()
    or private.teacher_can_access_student(id)
  );

-- A student edits their own profile; the operator edits anyone. Column-level
-- abuse (password, blocked, class assignment) is stopped by the guard trigger
-- at the bottom of this file, because RLS is row-scoped, not column-scoped.
create policy students_update_scoped on public.students
  for update to authenticated
  using (private.is_operator() or id = private.actor_person_id())
  with check (private.is_operator() or id = private.actor_person_id());

create policy students_write_operator on public.students
  for all to authenticated
  using (private.is_operator())
  with check (private.is_operator());

-- ============================================================================
-- teachers
-- ============================================================================
-- The whole directory is readable: student timetables resolve teacher names,
-- event cards resolve organizers, and the operator roster needs it. The
-- plaintext `password` column is removed from client reads in 0005.
create policy teachers_select_authenticated on public.teachers
  for select to authenticated
  using (true);

create policy teachers_update_scoped on public.teachers
  for update to authenticated
  using (private.is_operator() or id = private.actor_person_id())
  with check (private.is_operator() or id = private.actor_person_id());

create policy teachers_write_operator on public.teachers
  for all to authenticated
  using (private.is_operator())
  with check (private.is_operator());

-- ============================================================================
-- payments — an operator ledger; a student sees their own receipts only
-- ============================================================================
create policy payments_select_scoped on public.payments
  for select to authenticated
  using (private.is_operator() or student_id = private.actor_person_id());

create policy payments_write_operator on public.payments
  for all to authenticated
  using (private.is_operator())
  with check (private.is_operator());

-- ============================================================================
-- settings (legacy key/value) + center_settings
-- ============================================================================
-- Both are read on boot BEFORE login (`src/main.tsx` -> getSettings), so `anon`
-- keeps a read policy here even after the lockdown. Branding, language, theme,
-- the logo URL, the academic year and the license stamp are the only values in
-- these tables; there is no personal data to protect.
create policy settings_select_boot on public.settings
  for select to anon, authenticated
  using (true);

create policy settings_write_operator on public.settings
  for all to authenticated
  using (private.is_operator())
  with check (private.is_operator());

create policy center_settings_select_boot on public.center_settings
  for select to anon, authenticated
  using (true);

create policy center_settings_write_operator on public.center_settings
  for all to authenticated
  using (private.is_operator())
  with check (private.is_operator());

-- ============================================================================
-- attendance — denormalised log, so scoping uses ids first and names as fallback
-- ============================================================================
-- `user_id` / `training_id` come from absences-migration.sql, so they are read
-- through jsonb to keep the policy valid on older databases.
create policy attendance_select_scoped on public.attendance
  for select to authenticated
  using (
    private.is_operator()
    -- own absence, matched by id or (legacy rows) by the stored name snapshot
    or (private.is_student() and (
          (to_jsonb(attendance) ->> 'user_id')::uuid = private.actor_person_id()
          or ((to_jsonb(attendance) ->> 'user_id') is null
              and lower(full_name) = lower(private.actor_full_name()))
       ))
    -- a teacher's own log entries and the classes they are staffed on
    or (private.is_teacher() and (
          full_name = private.actor_full_name()
          or ((to_jsonb(attendance) ->> 'training_id') is not null
              and private.teacher_can_access_training(
                    (to_jsonb(attendance) ->> 'training_id')::uuid))
       ))
  );

-- Teachers record absences for their classes; the operator records anything.
--
-- Split by command on purpose: a `for all` policy is ALSO a SELECT policy, and
-- permissive policies are OR-ed, so `for all ... using (is_teacher)` would hand
-- every teacher the whole attendance log and silently defeat the scoped read
-- policy above. INSERT/UPDATE/DELETE only here.
create policy attendance_insert_scoped on public.attendance
  for insert to authenticated
  with check (private.is_operator() or private.is_teacher());

create policy attendance_update_scoped on public.attendance
  for update to authenticated
  using (private.is_operator() or private.is_teacher())
  with check (private.is_operator() or private.is_teacher());

create policy attendance_delete_scoped on public.attendance
  for delete to authenticated
  using (private.is_operator() or private.is_teacher());

-- ============================================================================
-- absence_billets — printable tickets are a per-student archive
-- ============================================================================
create policy absence_billets_select_scoped on public.absence_billets
  for select to authenticated
  using (
    private.is_operator()
    or (private.is_student() and student_id = private.actor_person_id())
    or (private.is_teacher() and (
          (student_id is not null and private.teacher_can_access_student(student_id))
          or teacher_name = private.actor_full_name()
       ))
  );

-- Same split as the attendance log: `for all` would re-open the SELECT scope
-- above and let any teacher list every student's tickets.
create policy absence_billets_insert_scoped on public.absence_billets
  for insert to authenticated
  with check (private.is_operator() or private.is_teacher());

create policy absence_billets_update_scoped on public.absence_billets
  for update to authenticated
  using (private.is_operator() or private.is_teacher())
  with check (private.is_operator() or private.is_teacher());

create policy absence_billets_delete_scoped on public.absence_billets
  for delete to authenticated
  using (private.is_operator() or private.is_teacher());

-- ============================================================================
-- courses + course_reviews
-- ============================================================================
-- A student sees the courses of their own class (plus legacy rows with no
-- training FK, which the client already filters by class name). A teacher sees
-- their own rows; the operator sees everything.
create policy courses_select_scoped on public.courses
  for select to authenticated
  using (
    private.is_operator()
    or (private.is_teacher() and teacher_id = private.actor_person_id())
    or (private.is_student() and (
          training_id is null
          or training_id = private.student_training_id()
       ))
  );

create policy courses_write_scoped on public.courses
  for all to authenticated
  using (
    private.is_operator()
    or (private.is_teacher() and teacher_id = private.actor_person_id())
  )
  with check (
    private.is_operator()
    or (private.is_teacher() and teacher_id = private.actor_person_id())
  );

create policy course_reviews_select_authenticated on public.course_reviews
  for select to authenticated
  using (true);

create policy course_reviews_insert_scoped on public.course_reviews
  for insert to authenticated
  with check (
    private.is_operator()
    or (private.is_student() and student_id = private.actor_person_id())
  );

create policy course_reviews_modify_scoped on public.course_reviews
  for update to authenticated
  using (private.is_operator() or (private.is_student() and student_id = private.actor_person_id()))
  with check (private.is_operator() or (private.is_student() and student_id = private.actor_person_id()));

create policy course_reviews_delete_scoped on public.course_reviews
  for delete to authenticated
  using (private.is_operator() or (private.is_student() and student_id = private.actor_person_id()));

-- ============================================================================
-- events — broadcast material, created by operators
-- ============================================================================
create policy events_select_authenticated on public.events
  for select to authenticated
  using (true);

create policy events_write_operator on public.events
  for all to authenticated
  using (private.is_operator())
  with check (private.is_operator());

-- Teachers RSVP through `set_event_attendance()` (0006), not a direct UPDATE,
-- so they cannot edit the event body.

-- ============================================================================
-- exams + grades
-- ============================================================================
create policy exams_select_scoped on public.exams
  for select to authenticated
  using (
    private.is_operator()
    or (private.is_teacher() and teacher_id = private.actor_person_id())
    or (private.is_student() and private.student_can_see_exam(to_jsonb(exams)))
  );

create policy exams_write_scoped on public.exams
  for all to authenticated
  using (private.is_operator() or (private.is_teacher() and teacher_id = private.actor_person_id()))
  with check (private.is_operator() or (private.is_teacher() and teacher_id = private.actor_person_id()));

create policy grades_select_scoped on public.grades
  for select to authenticated
  using (
    private.is_operator()
    or (private.is_student() and student_id = private.actor_person_id())
    or (private.is_teacher() and private.teacher_owns_exam(exam_id))
  );

create policy grades_write_scoped on public.grades
  for all to authenticated
  using (private.is_operator() or (private.is_teacher() and private.teacher_owns_exam(exam_id)))
  with check (private.is_operator() or (private.is_teacher() and private.teacher_owns_exam(exam_id)));

-- ============================================================================
-- publications — operator broadcast, everyone reads
-- ============================================================================
create policy publications_select_authenticated on public.publications
  for select to authenticated
  using (true);

create policy publications_write_operator on public.publications
  for all to authenticated
  using (private.is_operator())
  with check (private.is_operator());

-- ============================================================================
-- planning
-- ============================================================================
-- Students see their own class (plus legacy rows with no training FK, which the
-- client filters by class label). Teachers see their own sessions, the PFE
-- panels they sit on, and the classes they are staffed on — the last one keeps
-- the room/teacher clash warning in planningConflicts.ts meaningful.
create policy planning_select_scoped on public.planning
  for select to authenticated
  using (
    private.is_operator()
    or (private.is_teacher() and (
          teacher_id = private.actor_person_id()
          or coalesce(to_jsonb(planning) -> 'jury_teacher_ids', '[]'::jsonb)
               ? private.actor_person_id()::text
          or ((to_jsonb(planning) ->> 'training_id') is not null
              and private.teacher_can_access_training(
                    (to_jsonb(planning) ->> 'training_id')::uuid))
          or (to_jsonb(planning) ->> 'training_id') is null
       ))
    or (private.is_student() and (
          (to_jsonb(planning) ->> 'training_id') is null
          or (to_jsonb(planning) ->> 'training_id')::uuid = private.student_training_id()
       ))
  );

create policy planning_write_scoped on public.planning
  for all to authenticated
  using (
    private.is_operator()
    or (private.is_teacher() and (
          teacher_id = private.actor_person_id()
          or coalesce(to_jsonb(planning) -> 'jury_teacher_ids', '[]'::jsonb)
               ? private.actor_person_id()::text
       ))
  )
  with check (
    private.is_operator()
    or (private.is_teacher() and (
          teacher_id = private.actor_person_id()
          or coalesce(to_jsonb(planning) -> 'jury_teacher_ids', '[]'::jsonb)
               ? private.actor_person_id()::text
       ))
  );

-- ============================================================================
-- quizzes + quiz_responses
-- ============================================================================
-- Students have NO select on `quizzes`: the row contains `correctIndex`. They
-- read a sanitised copy through `student_quizzes()` and submit through
-- `submit_quiz_response()` (0006), which also computes the score.
create policy quizzes_select_scoped on public.quizzes
  for select to authenticated
  using (
    private.is_operator()
    or (private.is_teacher() and teacher_id = private.actor_person_id())
  );

create policy quizzes_write_scoped on public.quizzes
  for all to authenticated
  using (private.is_operator() or (private.is_teacher() and teacher_id = private.actor_person_id()))
  with check (private.is_operator() or (private.is_teacher() and teacher_id = private.actor_person_id()));

create policy quiz_responses_select_scoped on public.quiz_responses
  for select to authenticated
  using (
    private.is_operator()
    or (private.is_student() and student_id = private.actor_person_id())
    or (private.is_teacher() and exists (
          select 1 from public.quizzes q
           where q.id = quiz_id and q.teacher_id = private.actor_person_id()
       ))
  );

-- Students never write directly: `submit_quiz_response()` is SECURITY DEFINER
-- and validates the quiz, the student and the score itself. Operators keep
-- full access for backup restore and cleanup.
create policy quiz_responses_write_operator on public.quiz_responses
  for all to authenticated
  using (private.is_operator())
  with check (private.is_operator());

-- ============================================================================
-- user_profiles — avatars + social links, one row per (person, role)
-- ============================================================================
do $$
begin
  if to_regclass('public.user_profiles') is not null then
    execute $p$
      create policy user_profiles_select_authenticated on public.user_profiles
        for select to authenticated
        using (true)
    $p$;
    execute $p$
      create policy user_profiles_write_scoped on public.user_profiles
        for all to authenticated
        using (
          private.is_operator()
          or (user_id = private.actor_person_id() and role = private.actor_role())
        )
        with check (
          private.is_operator()
          or (user_id = private.actor_person_id() and role = private.actor_role())
        )
    $p$;
  end if;
end $$;

-- ============================================================================
-- Column guard for the two person tables
-- ============================================================================
-- The update policies above are row-scoped, so a student could otherwise PATCH
-- their own `password`, `blocked`, `auth_user_id` or class assignment. Only an
-- operator (or the service role / SQL Editor) may change those columns.
create or replace function private.guard_people_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old jsonb := to_jsonb(old);
  v_new jsonb := to_jsonb(new);
begin
  if private.is_operator()
     or (select auth.role()) = 'service_role'
     or session_user in ('postgres', 'supabase_admin', 'service_role') then
    return new;
  end if;

  if (v_new ->> 'password') is distinct from (v_old ->> 'password')
     or (v_new ->> 'blocked') is distinct from (v_old ->> 'blocked')
     or (v_new ->> 'auth_user_id') is distinct from (v_old ->> 'auth_user_id')
     or (v_new ->> 'is_deleted') is distinct from (v_old ->> 'is_deleted')
     or (v_new ->> 'deleted_at') is distinct from (v_old ->> 'deleted_at')
     or (tg_table_name = 'students' and (
          (v_new ->> 'program_id') is distinct from (v_old ->> 'program_id')
          or (v_new ->> 'training_id') is distinct from (v_old ->> 'training_id')
       ))
  then
    raise exception '%: only an operator may change login, account or class columns', tg_table_name
      using errcode = '42501';
  end if;

  return new;
end;
$$;

drop trigger if exists guard_people_update on public.students;
create trigger guard_people_update
  before update on public.students
  for each row execute function private.guard_people_update();

drop trigger if exists guard_people_update on public.teachers;
create trigger guard_people_update
  before update on public.teachers
  for each row execute function private.guard_people_update();
