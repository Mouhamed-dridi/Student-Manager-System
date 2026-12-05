-- ============================================================================
-- 0002 — Actor mapping + RLS helper functions (REQUIRES AUTH ROLLOUT)
-- ============================================================================
-- DO NOT RUN THIS FILE UNTIL README.md STEP 2 IS DONE (Supabase Auth provider
-- enabled AND the frontend switched from the cookie login to
-- `supabase.auth.signInWithPassword`). It is harmless on its own — it only
-- creates an empty mapping table and helper functions — but 0003/0005 depend on
-- it and will lock the portals if applied without real identities behind them.
-- Idempotent.
--
-- THE PROBLEM IT SOLVES
--   RLS can only scope rows to `auth.uid()`, and this app identifies people by
--   `teachers.id` / `students.id` — not by an auth user id. Nothing in the
--   database maps one to the other, and nothing records whether a logged-in
--   user is an operator, a teacher or a student.
--
-- THE FIX
--   `private.app_actors` maps a Supabase Auth user to (app role, person id):
--
--     auth_user_id (auth.users.id) -> role ('operator'|'teacher'|'student')
--                                     person_id (teachers.id / students.id)
--
--   The table lives in the `private` schema: PostgREST does not expose it, and
--   `anon`/`authenticated` are granted no table privileges on it. Rows are
--   written by an operator-only path (service role / SQL Editor), never by the
--   anon client, so a user cannot promote themselves.
--
--   The helpers are SECURITY DEFINER only because they must read that
--   protected table; each one is pinned to `search_path = ''`, fully
--   schema-qualified, and its EXECUTE grant is removed from PUBLIC/anon.
-- ============================================================================

create schema if not exists private;

revoke all on schema private from public;
grant usage on schema private to authenticated;

create table if not exists private.app_actors (
  auth_user_id uuid primary key references auth.users (id) on delete cascade,
  role text not null check (role in ('operator', 'teacher', 'student')),
  -- teachers.id / students.id, or operators.id for an operator. `current_actor()`
  -- returns the operator row id, so the mapping stores it too (NULL is still
  -- accepted for an operator mapped before the row existed).
  person_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- A teacher/student must carry a person row; an operator may be NULL or
  -- carry operators.id.
  constraint app_actors_person_id_matches_role
    check (role = 'operator' or (role in ('teacher', 'student') and person_id is not null))
);

create unique index if not exists app_actors_role_person_idx
  on private.app_actors (role, person_id)
  where person_id is not null;

revoke all on private.app_actors from public, anon, authenticated;

-- ---------------------------------------------------------------- helpers ---

-- The app role of the caller, or NULL when the JWT carries no mapped actor.
create or replace function private.actor_role()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select a.role
    from private.app_actors a
   where a.auth_user_id = (select auth.uid())
$$;

-- The teachers.id / students.id of the caller (NULL for operators and anon).
create or replace function private.actor_person_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select a.person_id
    from private.app_actors a
   where a.auth_user_id = (select auth.uid())
$$;

-- The caller's display name, resolved from the person row. Needed because the
-- attendance log and absence billets store denormalised `full_name` snapshots
-- with no id for the oldest rows.
create or replace function private.actor_full_name()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case a.role
           when 'teacher' then (select t.full_name from public.teachers t where t.id = a.person_id)
           when 'student' then (select s.full_name from public.students s where s.id = a.person_id)
           else null
         end
    from private.app_actors a
   where a.auth_user_id = (select auth.uid())
$$;

-- The caller's training/class id when the caller is a student. Used to scope
-- courses, planning and quizzes without repeating the subquery in every policy.
create or replace function private.student_training_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select s.training_id
    from public.students s
   where s.id = private.actor_person_id()
$$;

create or replace function private.is_operator()
returns boolean
language sql
stable
as $$
  select coalesce(private.actor_role() = 'operator', false)
$$;

create or replace function private.is_teacher()
returns boolean
language sql
stable
as $$
  select coalesce(private.actor_role() = 'teacher', false)
$$;

create or replace function private.is_student()
returns boolean
language sql
stable
as $$
  select coalesce(private.actor_role() = 'student', false)
$$;

-- Every helper is callable by `authenticated` only. PUBLIC and `anon` must not
-- be able to probe the mapping table, even indirectly.
revoke execute on function private.actor_role() from public, anon;
revoke execute on function private.actor_person_id() from public, anon;
revoke execute on function private.actor_full_name() from public, anon;
revoke execute on function private.student_training_id() from public, anon;
revoke execute on function private.is_operator() from public, anon;
revoke execute on function private.is_teacher() from public, anon;
revoke execute on function private.is_student() from public, anon;

grant execute on function private.actor_role() to authenticated;
grant execute on function private.actor_person_id() to authenticated;
grant execute on function private.actor_full_name() to authenticated;
grant execute on function private.student_training_id() to authenticated;
grant execute on function private.is_operator() to authenticated;
grant execute on function private.is_teacher() to authenticated;
grant execute on function private.is_student() to authenticated;

-- ------------------------------------------------- public role helpers ---
-- The names the security brief asks for. They are thin, read-only wrappers so
-- a policy or an RPC never has to know about the `private` schema.
create or replace function public.auth_role()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select private.actor_role()
$$;

create or replace function public.current_student_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select case when private.is_student() then private.actor_person_id() end
$$;

create or replace function public.current_teacher_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select case when private.is_teacher() then private.actor_person_id() end
$$;

revoke all on function public.auth_role() from public, anon;
revoke all on function public.current_student_id() from public, anon;
revoke all on function public.current_teacher_id() from public, anon;

grant execute on function public.auth_role() to authenticated;
grant execute on function public.current_student_id() to authenticated;
grant execute on function public.current_teacher_id() to authenticated;

-- ============================================================================
-- Seed the mapping from the Phase 2 rollout (idempotent)
-- ============================================================================
-- `operators-auth-migration.sql` resolves a signed-in user through
-- private.app_actors first, then <table>.auth_user_id, then a unique email.
-- RLS can only read private.app_actors, so once 0003 enforces the policies an
-- unmapped user sees nothing. This backfills the same three sources so the
-- zero-setup rollout keeps working after 0003. Ambiguous emails are skipped on
-- purpose and must be mapped by hand (see the validation block below).
do $$
begin
  -- 1. Explicit auth_user_id links (Phase 2 added these columns). Each block is
  --    dynamic so this file still runs on a database without the operators
  --    table (the "harmless on its own" promise).
  if to_regclass('public.operators') is not null then
    execute $sql$
      insert into private.app_actors (auth_user_id, role, person_id)
      select o.auth_user_id, 'operator', o.id
        from public.operators o
       where o.auth_user_id is not null
      on conflict do nothing
    $sql$;
  end if;

  execute $sql$
    insert into private.app_actors (auth_user_id, role, person_id)
    select t.auth_user_id, 'teacher', t.id
      from public.teachers t
     where t.auth_user_id is not null
    on conflict do nothing
  $sql$;

  execute $sql$
    insert into private.app_actors (auth_user_id, role, person_id)
    select s.auth_user_id, 'student', s.id
      from public.students s
     where s.auth_user_id is not null
    on conflict do nothing
  $sql$;

  -- 2. Email fallback, only for emails that match exactly one person row.
  --    An operator wins over a teacher/student only when it is the sole match;
  --    a duplicate across tables is left for manual mapping.
  if to_regclass('public.operators') is not null then
    execute $sql$
      with candidates as (
        select u.id as auth_user_id, 'operator'::text as role, o.id as person_id,
               lower(u.email) as email
          from auth.users u
          join public.operators o on lower(o.email) = lower(u.email)
        union all
        select u.id, 'teacher', t.id, lower(u.email)
          from auth.users u
          join public.teachers t on lower(coalesce(t.email, '')) = lower(u.email)
        union all
        select u.id, 'student', s.id, lower(u.email)
          from auth.users u
          join public.students s on lower(coalesce(s.email, '')) = lower(u.email)
      ),
      unique_email as (
        select email from candidates group by email having count(*) = 1
      )
      insert into private.app_actors (auth_user_id, role, person_id)
      select c.auth_user_id, c.role, c.person_id
        from candidates c
        join unique_email e on e.email = c.email
       where not exists (
         select 1 from private.app_actors a where a.auth_user_id = c.auth_user_id
       )
      on conflict do nothing
    $sql$;
  else
    execute $sql$
      with candidates as (
        select u.id as auth_user_id, 'teacher'::text as role, t.id as person_id,
               lower(u.email) as email
          from auth.users u
          join public.teachers t on lower(coalesce(t.email, '')) = lower(u.email)
        union all
        select u.id, 'student', s.id, lower(u.email)
          from auth.users u
          join public.students s on lower(coalesce(s.email, '')) = lower(u.email)
      ),
      unique_email as (
        select email from candidates group by email having count(*) = 1
      )
      insert into private.app_actors (auth_user_id, role, person_id)
      select c.auth_user_id, c.role, c.person_id
        from candidates c
        join unique_email e on e.email = c.email
       where not exists (
         select 1 from private.app_actors a where a.auth_user_id = c.auth_user_id
       )
      on conflict do nothing
    $sql$;
  end if;
end $$;

-- ============================================================================
-- How to populate the mapping (SQL Editor, as the postgres/owner role)
-- ============================================================================
-- 1. The block above seeds every auth user that has an explicit auth_user_id or
--    an email unique across operators/teachers/students. Re-run this file after
--    creating a new auth user, or map it by hand:
--
--    insert into private.app_actors (auth_user_id, role, person_id)
--    values ('<auth.users.id>', 'teacher', '<teachers.id>')
--    on conflict (auth_user_id) do update
--      set role = excluded.role,
--          person_id = excluded.person_id,
--          updated_at = now();
--
-- 2. Validate that no active person is left unmapped — this query must return
--    an empty list before you flip the frontend:
--
--    select s.id, s.full_name
--      from public.students s
--     where coalesce(s.is_deleted, false) = false
--       and not exists (
--         select 1 from private.app_actors a
--          where a.role = 'student' and a.person_id = s.id
--       );
--
--    (repeat for public.teachers with role = 'teacher' and
--     public.operators with role = 'operator')
-- ============================================================================
