-- ============================================================================
-- 0006 — Server-side QCM scoring + event RSVP (REQUIRES AUTH ROLLOUT)
-- ============================================================================
-- Apply with 0002/0003/0004/0005. Idempotent.
--
-- WHY THESE EXIST
--   0003 deliberately denies students SELECT on `quizzes` (the row carries the
--   `correctIndex` answer key) and denies them INSERT/UPDATE on
--   `quiz_responses` (the row carries `score`). A student can therefore neither
--   read the answers nor choose their own score. The two operations the QCM
--   page still needs are exposed as SECURITY DEFINER functions that validate
--   the caller and compute the score in Postgres:
--
--     student_quizzes()                     published quizzes for the caller,
--                                           with `correctIndex` stripped
--     submit_quiz_response(quiz, answers)   validates, scores and inserts once
--
--   The teacher event card's RSVP toggle writes `events.attendees`; 0003 keeps
--   `events` operator-write-only, so teachers use set_event_attendance().
-- ============================================================================

-- ------------------------------------------------------- answer-key stripper --

-- Replaces every `correctIndex` with -1. The client mapper (toQuizQuestions)
-- already treats -1 as "unknown", so the quiz-taking UI is unchanged.
create or replace function private.strip_quiz_key(p_questions jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    jsonb_agg(
      (q - 'correctIndex') || jsonb_build_object('correctIndex', -1)
      order by ord
    ),
    '[]'::jsonb
  )
  from jsonb_array_elements(
         case jsonb_typeof(p_questions)
           when 'string' then (p_questions #>> '{}')::jsonb
           else coalesce(p_questions, '[]'::jsonb)
         end
       ) with ordinality as t(q, ord)
$$;

revoke all on function private.strip_quiz_key(jsonb) from public, anon;
grant execute on function private.strip_quiz_key(jsonb) to authenticated;

-- --------------------------------------------------------- student_quizzes() --
-- Published, non-deleted quizzes for the caller's class. The course is either
-- unscoped (visible to everyone) or belongs to the student's training; legacy
-- courses with a NULL training FK stay visible, matching the client-side
-- `courseInClass()` fallback.
create or replace function public.student_quizzes()
returns table (
  id uuid,
  teacher_id uuid,
  title text,
  description text,
  course_id uuid,
  questions jsonb,
  is_published boolean,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_student uuid := private.actor_person_id();
  v_training uuid;
begin
  if not private.is_student() then
    raise exception 'student_quizzes: student role required' using errcode = '42501';
  end if;

  select s.training_id into v_training
    from public.students s
   where s.id = v_student;

  return query
    select
      q.id,
      q.teacher_id,
      q.title,
      coalesce(q.description, ''),
      q.course_id,
      private.strip_quiz_key(q.questions),
      q.is_published,
      q.created_at,
      q.updated_at
    from public.quizzes q
   where q.is_published
     and coalesce((to_jsonb(q) ->> 'is_deleted')::boolean, false) = false
     and (
       q.course_id is null
       or exists (
         select 1
           from public.courses c
          where c.id = q.course_id
            and (c.training_id is null or c.training_id = v_training)
       )
     )
   order by q.created_at desc;
end;
$$;

-- ---------------------------------------------------- submit_quiz_response() --
-- One submission per (quiz, student). The score is computed from the stored
-- answer key; `p_answers` is only `{questionId: selectedIndex}`. The response
-- is returned WITHOUT the questions so a student who submits an empty sheet
-- cannot learn the key.
create or replace function public.submit_quiz_response(
  p_quiz_id uuid,
  p_answers jsonb
)
returns table (
  id uuid,
  quiz_id uuid,
  student_id uuid,
  answers jsonb,
  score integer,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_student uuid := private.actor_person_id();
  v_training uuid;
  v_questions jsonb;
  v_score integer := 0;
  v_response_id uuid;
begin
  if not private.is_student() then
    raise exception 'submit_quiz_response: student role required' using errcode = '42501';
  end if;

  if jsonb_typeof(p_answers) is distinct from 'object' then
    raise exception 'submit_quiz_response: answers must be a JSON object'
      using errcode = '22023';
  end if;

  select s.training_id into v_training
    from public.students s
   where s.id = v_student;

  -- The quiz must be live and visible to this student's class.
  select
    case jsonb_typeof(q.questions)
      when 'string' then (q.questions #>> '{}')::jsonb
      else coalesce(q.questions, '[]'::jsonb)
    end
    into v_questions
    from public.quizzes q
   where q.id = p_quiz_id
     and q.is_published
     and coalesce((to_jsonb(q) ->> 'is_deleted')::boolean, false) = false
     and (
       q.course_id is null
       or exists (
         select 1
           from public.courses c
          where c.id = q.course_id
            and (c.training_id is null or c.training_id = v_training)
       )
     );

  if not found then
    raise exception 'submit_quiz_response: quiz not available' using errcode = '42501';
  end if;

  if exists (
    select 1 from public.quiz_responses r
     where r.quiz_id = p_quiz_id and r.student_id = v_student
  ) then
    raise exception 'submit_quiz_response: quiz already submitted'
      using errcode = '23505';
  end if;

  select count(*)::integer
    into v_score
    from jsonb_array_elements(v_questions) q
   where (q ->> 'id') is not null
     and (q ->> 'correctIndex') ~ '^-?[0-9]+$'
     and (p_answers ->> (q ->> 'id')) ~ '^[0-9]+$'
     and (p_answers ->> (q ->> 'id'))::integer = (q ->> 'correctIndex')::integer;

  insert into public.quiz_responses (quiz_id, student_id, answers, score)
  values (p_quiz_id, v_student, p_answers, v_score)
  returning id into v_response_id;

  return query
    select r.id, r.quiz_id, r.student_id, r.answers, r.score, r.created_at
      from public.quiz_responses r
     where r.id = v_response_id;
end;
$$;

-- ------------------------------------------------------ student_quiz_result() --
-- The answered quiz WITH its answer key, for the post-submission review.
-- `student_quizzes()` strips `correctIndex` so the key cannot be read while the
-- quiz is being taken; this function only returns it once a response for that
-- quiz already exists.
create or replace function public.student_quiz_result(p_quiz_id uuid)
returns table (
  id uuid,
  teacher_id uuid,
  title text,
  description text,
  course_id uuid,
  questions jsonb,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_student uuid := private.actor_person_id();
begin
  if not private.is_student() then
    raise exception 'student_quiz_result: student role required' using errcode = '42501';
  end if;

  if not exists (
    select 1
      from public.quiz_responses r
     where r.quiz_id = p_quiz_id
       and r.student_id = v_student
  ) then
    raise exception 'student_quiz_result: no submission for this quiz'
      using errcode = '42501';
  end if;

  return query
    select
      q.id,
      q.teacher_id,
      q.title,
      coalesce(q.description, ''),
      q.course_id,
      case jsonb_typeof(q.questions)
        when 'string' then (q.questions #>> '{}')::jsonb
        else coalesce(q.questions, '[]'::jsonb)
      end,
      q.created_at,
      q.updated_at
    from public.quizzes q
   where q.id = p_quiz_id;
end;
$$;

-- ------------------------------------------------------ set_event_attendance() --
-- Read-modify-write of `events.attendees`, done in one transaction so two
-- simultaneous RSVPs cannot lose an id. Teachers and operators only; a student
-- still cannot edit an event.
create or replace function public.set_event_attendance(
  p_event_id uuid,
  p_joined boolean
)
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_person uuid := private.actor_person_id();
  v_current uuid[];
  v_next uuid[];
begin
  if not (private.is_operator() or private.is_teacher()) then
    raise exception 'set_event_attendance: teacher or operator required'
      using errcode = '42501';
  end if;

  if v_person is null then
    raise exception 'set_event_attendance: no person is signed in'
      using errcode = '42501';
  end if;

  select coalesce(e.attendees, '{}'::uuid[])
    into v_current
    from public.events e
   where e.id = p_event_id
   for update;

  if not found then
    raise exception 'set_event_attendance: event not found' using errcode = 'P0002';
  end if;

  if p_joined then
    select array_agg(distinct t.id)
      into v_next
      from unnest(array_append(v_current, v_person)) as t(id);
  else
    select array_agg(t.id)
      into v_next
      from unnest(v_current) as t(id)
     where t.id <> v_person;
  end if;

  update public.events
     set attendees = coalesce(v_next, '{}'::uuid[])
   where id = p_event_id;

  return coalesce(v_next, '{}'::uuid[]);
end;
$$;

-- ----------------------------------------------------------------- grants --

revoke all on function public.student_quizzes() from public, anon;
revoke all on function public.submit_quiz_response(uuid, jsonb) from public, anon;
revoke all on function public.student_quiz_result(uuid) from public, anon;
revoke all on function public.set_event_attendance(uuid, boolean) from public, anon;

grant execute on function public.student_quizzes() to authenticated;
grant execute on function public.submit_quiz_response(uuid, jsonb) to authenticated;
grant execute on function public.student_quiz_result(uuid) to authenticated;
grant execute on function public.set_event_attendance(uuid, boolean) to authenticated;

-- ============================================================================
-- Verification
-- ============================================================================
-- 1. As a student, the raw answer key must be unreachable:
--      curl -s "$URL/rest/v1/quizzes?select=questions" -H "apikey: $KEY" \
--        -H "Authorization: Bearer <student jwt>"          → [] (RLS)
--      curl -s -X POST "$URL/rest/v1/rpc/student_quizzes" ... → questions
--        with correctIndex = -1
--
-- 2. As a student, a direct response write must fail:
--      POST /rest/v1/quiz_responses  → 401/403 (no insert policy)
--
-- 3. A submitted score must equal the server-computed count, even when the
--    client sends a forged score (the RPC has no score parameter).
--
-- 4. As a teacher, RSVP twice for the same event; the id appears once.
-- ============================================================================
