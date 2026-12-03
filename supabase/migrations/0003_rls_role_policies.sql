-- ============================================================================
-- 0003 — Role- and ownership-scoped RLS policies (REQUIRES AUTH ROLLOUT)
-- ============================================================================
-- Apply ONLY after 0002 and after README.md STEP 2 (Supabase Auth live and the
-- frontend logging in through `supabase.auth.signInWithPassword`). Running it
-- while the app still authenticates with the cookie session will lock every
-- portal out, because `anon` is denied on all of these tables below and
-- `authenticated` has no mapped actor, so every policy evaluates to false.
--
-- Requires 0002 (private.app_actors + actor helpers) and 0001.
-- Idempotent: every policy is dropped before it is created.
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
--               quizzes. Writes only their own profile row, their own reviews
--               and their own quiz responses.
--
--   Anything not explicitly granted is denied (RLS default-deny), and 0005
--   removes the `anon` table grants for every table here.
--
-- SERVICE ROLE: `service_role` bypasses RLS by design and is never shipped to
-- the browser (src/lib/supabase.ts only ever reads the anon/publishable key).
-- ============================================================================

-- ------------------------------------------------------------ domain helpers --

-- Staffed on this class? A teacher is staffed through `branch_materials`, which
-- is how one class ends up taught by several teachers (see AGENTS.md).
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

-- A published, non-deleted quiz is the only kind a student may read or answer.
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
       and coalesce(q.is_deleted, false) = false
  )
$$;

-- Is this exam visible to the calling student's class?
--
-- Mirrors `listExamsForStudentClass()` in src/lib/api.ts: the branch id wins,
-- then the stable training FK, then the legacy text snapshot, and a row with no
-- scope at all stays visible instead of disappearing from the student portal.
create or replace function private.student_can_see_exam(
  p_branch_id uuid,
  p_training_id uuid,
  p_training text
)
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
         (p_branch_id is not null and exists (
            select 1 from public.branches b
             where b.id = p_branch_id
               and b.training_id = s.training_id))
         -- stable FK snapshot
         or (p_branch_id is null and p_training_id is not null
             and p_training_id = s.training_id)
         -- legacy text snapshot, compared with the student's training name
         or (p_branch_id is null and p_training_id is null and p_training is not null
             and lower(p_training) = lower(coalesce(
                   (select t.name from public.trainings t where t.id = s.training_id), '')))
         -- fully unscoped legacy row
         or (p_branch_id is null and p_training_id is null and p_training is null)
       )
  )
$$;

revoke execute on function private.teacher_can_access_training(uuid) from public, anon;
revoke execute on function private.teacher_can_access_student(uuid) from public, anon;
revoke execute on function private.teacher_owns_exam(uuid) from public, anon;
revoke execute on function private.quiz_is_live(uuid) from public, anon;
revoke execute on function private.student_can_see_exam(uuid, uuid, text) from public, anon;

grant execute on function private.teacher_can_access_training(uuid) to authenticated;
grant execute on function private.teacher_can_access_student(uuid) to authenticated;
grant execute on function private.teacher_owns_exam(uuid) to authenticated;
grant execute on function private.quiz_is_live(uuid) to authenticated;
grant execute on function private.student_can_see_exam(uuid, uuid, text) to authenticated;

-- --------------------------------------------- remove the permissive policies --

do $$
declare
  t text;
begin
  foreach t in array array[
    'programs', 'trainings', 'students', 'teachers', 'payments', 'settings',
    'center_settings', 'attendance', 'absence_billets', 'courses',
    'course_reviews', 'events', 'exams', 'grades', 'publications', 'planning',
    'quizzes', 'quiz_responses', 'branches', 'branch_materials', 'user_profiles'
  ]
  loop
    continue when to_regclass('public.' || t) is null;
    execute format('drop policy if exists %I on public.%I', t || '_open_all', t);
    execute format('drop policy if exists %I on public.%I', t || '_anon_all', t);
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
-- students
-- ============================================================================
create policy students_select_scoped on public.students
  for select to authenticated
  using (
    private.is_operator()
    or id = private.actor_person_id()
    or private.teacher_can_access_student(id)
  );

-- A student edits their own social links in the student Settings page; the
-- operator edits anyone. Nobody else may touch a student row (notably not the
-- operator-only `password`/`blocked` columns from another student's session —
-- 0005 removes the `password` column from client reads entirely).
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
-- plaintext `password` column is excluded from client reads in 0005.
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
create policy attendance_select_scoped on public.attendance
  for select to authenticated
  using (
    private.is_operator()
    -- own absence, matched by id or (legacy rows) by the stored name snapshot
    or (private.is_student() and (
          user_id = private.actor_person_id()
          or (user_id is null and lower(full_name) = lower(private.actor_full_name()))
       ))
    -- a teacher's own log entries and the classes they are staffed on
    or (private.is_teacher() and (
          full_name = private.actor_full_name()
          or private.teacher_can_access_training(training_id)
       ))
  );

-- Teachers record absences for their classes; the operator records anything.
create policy attendance_write_scoped on public.attendance
  for all to authenticated
  using (private.is_operator() or private.is_teacher())
  with check (private.is_operator() or private.is_teacher());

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

create policy absence_billets_write_scoped on public.absence_billets
  for all to authenticated
  using (private.is_operator() or private.is_teacher())
  with check (private.is_operator() or private.is_teacher());

-- ============================================================================
-- courses + course_reviews
-- ============================================================================
create policy courses_select_authenticated on public.courses
  for select to authenticated
  using (true);

create policy courses_write_scoped on public.courses
  for all to authenticated
  using (private.is_operator() or (private.is_teacher() and teacher_id = private.actor_person_id()))
  with check (private.is_operator() or (private.is_teacher() and teacher_id = private.actor_person_id()));

create policy course_reviews_select_authenticated on public.course_reviews
  for select to authenticated
  using (true);

create policy course_reviews_insert_student on public.course_reviews
  for insert to authenticated
  with check (private.is_student() and student_id = private.actor_person_id());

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

-- ============================================================================
-- exams + grades
-- ============================================================================
create policy exams_select_scoped on public.exams
  for select to authenticated
  using (
    private.is_operator()
    or (private.is_teacher() and teacher_id = private.actor_person_id())
    or (private.is_student() and private.student_can_see_exam(branch_id, training_id, training))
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
-- planning — DELIBERATELY readable by every signed-in user
-- ============================================================================
-- `listPlanningForClass()` in src/lib/api.ts fetches every planning row and then
-- filters by (program_id, training_id) or the `class_name` label client-side,
-- because legacy rows carry NULL FKs and only a text label. Scoping this table
-- by class in RLS would silently hide timetable entries and break the student
-- and branch grids, so read is left open and only writes are scoped. The rows
-- contain no personal data beyond a teacher name.
create policy planning_select_authenticated on public.planning
  for select to authenticated
  using (true);

create policy planning_write_scoped on public.planning
  for all to authenticated
  using (
    private.is_operator()
    or (private.is_teacher() and (
          teacher_id = private.actor_person_id()
          or private.actor_person_id() = any (coalesce(jury_teacher_ids, '{}'))
       ))
  )
  with check (
    private.is_operator()
    or (private.is_teacher() and (
          teacher_id = private.actor_person_id()
          or private.actor_person_id() = any (coalesce(jury_teacher_ids, '{}'))
       ))
  );

-- ============================================================================
-- quizzes + quiz_responses
-- ============================================================================
create policy quizzes_select_scoped on public.quizzes
  for select to authenticated
  using (
    private.is_operator()
    or (private.is_teacher() and teacher_id = private.actor_person_id())
    or (private.is_student() and is_published and coalesce(is_deleted, false) = false)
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

create policy quiz_responses_insert_student on public.quiz_responses
  for insert to authenticated
  with check (
    private.is_student()
    and student_id = private.actor_person_id()
    and private.quiz_is_live(quiz_id)
  );

-- Re-submitting a quiz is an upsert on (quiz_id, student_id).
create policy quiz_responses_update_student on public.quiz_responses
  for update to authenticated
  using (private.is_student() and student_id = private.actor_person_id())
  with check (private.is_student() and student_id = private.actor_person_id());

create policy quiz_responses_delete_operator on public.quiz_responses
  for delete to authenticated
  using (private.is_operator());

-- ============================================================================
-- user_profiles — avatars + social links, one row per (person, role)
-- ============================================================================
create policy user_profiles_select_authenticated on public.user_profiles
  for select to authenticated
  using (true);

create policy user_profiles_write_scoped on public.user_profiles
  for all to authenticated
  using (
    private.is_operator()
    or (user_id = private.actor_person_id() and role = private.actor_role())
  )
  with check (
    private.is_operator()
    or (user_id = private.actor_person_id() and role = private.actor_role())
  );
