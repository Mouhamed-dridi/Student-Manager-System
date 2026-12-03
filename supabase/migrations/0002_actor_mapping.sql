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
  -- teachers.id or students.id. NULL for an operator, who is not a person row.
  person_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- An operator has no person row; a teacher/student must have one.
  constraint app_actors_person_id_matches_role
    check ((role = 'operator' and person_id is null)
        or (role in ('teacher', 'student') and person_id is not null))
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
revoke execute on function private.is_operator() from public, anon;
revoke execute on function private.is_teacher() from public, anon;
revoke execute on function private.is_student() from public, anon;

grant execute on function private.actor_role() to authenticated;
grant execute on function private.actor_person_id() to authenticated;
grant execute on function private.actor_full_name() to authenticated;
grant execute on function private.is_operator() to authenticated;
grant execute on function private.is_teacher() to authenticated;
grant execute on function private.is_student() to authenticated;

-- ============================================================================
-- How to populate the mapping (SQL Editor, as the postgres/owner role)
-- ============================================================================
-- 1. Create the auth users first (Dashboard -> Authentication -> Users, or
--    `supabase.auth.admin.createUser`), one per person, then map them:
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
--    (repeat for public.teachers with role = 'teacher')
-- ============================================================================
