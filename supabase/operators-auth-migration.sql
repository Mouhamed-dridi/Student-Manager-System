-- ============================================================================
-- Phase 2 — real authentication plumbing (operators, actor resolution, login)
-- ============================================================================
-- Safe to run on the current app: nothing here changes an existing read or
-- write. The frontend only *uses* these pieces when VITE_AUTH_MODE=auth; the
-- legacy cookie login keeps working unchanged until you flip that flag.
--
-- WHAT THIS ADDS
--   1. public.operators            — persisted admin/operator accounts
--   2. students.auth_user_id /
--      teachers.auth_user_id       — optional links to auth.users
--   3. public.current_actor()      — "who is the signed-in user?" for the SPA
--   4. public.legacy_login()       — server-side password check for the legacy
--                                    login (no more full-table password dump)
--   5. public.list_accounts()      — account directory with a has_account flag
--                                    instead of the plaintext password column
--   6. authenticated RLS policies  — temporary mirrors of the existing anon
--                                    policies so a signed-in JWT can still read
--                                    the same rows (0003 replaces them)
--
-- RUN THIS BEFORE FLIPPING VITE_AUTH_MODE=auth.
--
-- ROLLOUT (see supabase/migrations/README.md §3 step 2)
--   a. Dashboard -> Authentication -> Providers -> Email: enable, sign-ups OFF.
--   b. Create one auth user per operator/teacher/student (Dashboard -> Users or
--      `supabase.auth.admin.createUser` with the service-role key). Use the same
--      email as the person row: current_actor() falls back to an email match, so
--      no manual mapping is required to get started.
--   c. Set VITE_AUTH_MODE=auth in .env.local and restart Vite.
--   d. Later, run 0002_actor_mapping.sql + 0003..0005 to replace the temporary
--      authenticated policies with role-scoped ones.
-- ============================================================================

-- ---------------------------------------------------------------- operators
-- Mirrors supabase/schema.sql: no auth FK is enforced because an operator row is
-- created before (or independently of) its auth user; the email is the join key
-- until an operator signs in and auth_user_id is stamped.
create table if not exists public.operators (
  id uuid primary key default gen_random_uuid(),
  auth_user_id uuid unique,
  full_name text not null,
  email text not null unique,
  role text not null default 'operator'
    check (role in ('admin', 'operator')),
  blocked boolean not null default false,
  created_at timestamptz not null default now()
);

alter table public.operators enable row level security;

drop policy if exists operators_anon_all on public.operators;
create policy operators_anon_all on public.operators
  for all to anon, authenticated using (true) with check (true);

-- Supabase's default privileges normally cover a table created by `postgres`,
-- but a restored or self-hosted project may not carry them. Grant explicitly so
-- the Operators screen works right after this file runs; 0003 tightens the
-- policy side once auth mode is live. Re-running is a no-op.
grant select, insert, update, delete on table public.operators
  to anon, authenticated;

-- ------------------------------------------- auth links on the people tables
alter table public.students add column if not exists auth_user_id uuid;
alter table public.teachers add column if not exists auth_user_id uuid;

create unique index if not exists students_auth_user_id_key
  on public.students (auth_user_id)
  where auth_user_id is not null;

create unique index if not exists teachers_auth_user_id_key
  on public.teachers (auth_user_id)
  where auth_user_id is not null;

-- ------------------------------------------------------- temporary RLS mirror
-- schema.sql's policies are `for all to anon`. A signed-in Supabase session
-- switches the request role to `authenticated`, which those policies do not
-- cover — every table would look empty. Add an identical permissive policy for
-- `authenticated` until 0003_rls_role_policies.sql replaces them.
do $$
declare
  t text;
begin
  foreach t in array array[
    'students', 'teachers', 'payments', 'attendance', 'courses',
    'exams', 'grades', 'publications', 'planning', 'settings',
    'course_reviews', 'events', 'quizzes', 'quiz_responses',
    'absence_billets', 'center_settings', 'programs', 'trainings',
    'operators', 'user_profiles', 'branches', 'branch_materials'
  ]
  loop
    if to_regclass('public.' || t) is not null then
      execute format('alter table public.%I enable row level security', t);
      begin
        execute format(
          'create policy %I on public.%I for all to authenticated using (true) with check (true)',
          t || '_authenticated_all', t
        );
      exception when duplicate_object then null;
      end;
    end if;
  end loop;
end $$;

-- Storage: the buckets are public for reads, but writes/removals run through
-- the Storage API and need a policy for the signed-in role too.
do $$
declare
  b text;
begin
  for b in select id from storage.buckets loop
    execute format('drop policy if exists %I on storage.objects', b || ' read authenticated');
    execute format(
      'create policy %I on storage.objects for select to authenticated using (bucket_id = %L)',
      b || ' read authenticated', b
    );
    execute format('drop policy if exists %I on storage.objects', b || ' insert authenticated');
    execute format(
      'create policy %I on storage.objects for insert to authenticated with check (bucket_id = %L)',
      b || ' insert authenticated', b
    );
  end loop;

  -- Avatars are replaced and deleted from the profile editors.
  execute 'drop policy if exists "profilePictuer update authenticated" on storage.objects';
  execute 'create policy "profilePictuer update authenticated" on storage.objects '
       || 'for update to authenticated using (bucket_id = ''profilePictuer'') '
       || 'with check (bucket_id = ''profilePictuer'')';
  execute 'drop policy if exists "profilePictuer delete authenticated" on storage.objects';
  execute 'create policy "profilePictuer delete authenticated" on storage.objects '
       || 'for delete to authenticated using (bucket_id = ''profilePictuer'')';
end $$;

-- ---------------------------------------------------------- current_actor()
-- Resolution order (first hit wins):
--   1. private.app_actors            — the hardened mapping (0002)
--   2. <table>.auth_user_id          — an explicit link
--   3. matching email               — zero-setup rollout (case-insensitive)
-- Returns no row when the signed-in user is not a known person.
create or replace function public.current_actor()
returns table (
  role text,
  person_id uuid,
  full_name text,
  email text,
  blocked boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_email text;
  v_role text;
  v_person uuid;
begin
  if v_uid is null then
    return;
  end if;

  select lower(u.email) into v_email from auth.users u where u.id = v_uid;

  -- 1. Explicit mapping.
  if to_regclass('private.app_actors') is not null then
    select a.role, a.person_id into v_role, v_person
      from private.app_actors a
     where a.auth_user_id = v_uid;
  end if;

  -- 2. Explicit auth link on the person/operator row.
  if v_role is null then
    select 'operator', o.id into v_role, v_person
      from public.operators o where o.auth_user_id = v_uid;
  end if;
  if v_role is null then
    select 'teacher', t.id into v_role, v_person
      from public.teachers t where t.auth_user_id = v_uid
        and coalesce((to_jsonb(t) ->> 'is_deleted')::boolean, false) = false;
  end if;
  if v_role is null then
    select 'student', s.id into v_role, v_person
      from public.students s where s.auth_user_id = v_uid
        and coalesce((to_jsonb(s) ->> 'is_deleted')::boolean, false) = false;
  end if;

  -- 3. Email fallback.
  if v_role is null and v_email is not null then
    select 'operator', o.id into v_role, v_person
      from public.operators o where lower(o.email) = v_email;
  end if;
  if v_role is null and v_email is not null then
    select 'teacher', t.id into v_role, v_person
      from public.teachers t where lower(coalesce(t.email, '')) = v_email
        and coalesce((to_jsonb(t) ->> 'is_deleted')::boolean, false) = false;
  end if;
  if v_role is null and v_email is not null then
    select 'student', s.id into v_role, v_person
      from public.students s where lower(coalesce(s.email, '')) = v_email
        and coalesce((to_jsonb(s) ->> 'is_deleted')::boolean, false) = false;
  end if;

  if v_role is null then
    return;
  end if;

  return query
    select
      v_role,
      v_person,
      case v_role
        when 'operator' then (select o.full_name from public.operators o where o.id = v_person)
        when 'teacher' then (select t.full_name from public.teachers t where t.id = v_person)
        else (select s.full_name from public.students s where s.id = v_person)
      end,
      v_email,
      case v_role
        when 'operator' then coalesce((select o.blocked from public.operators o where o.id = v_person), false)
        when 'teacher' then coalesce((select t.blocked from public.teachers t where t.id = v_person), false)
        else coalesce((select s.blocked from public.students s where s.id = v_person), false)
      end;
end;
$$;

revoke all on function public.current_actor() from public, anon;
grant execute on function public.current_actor() to authenticated;

-- ------------------------------------------------------------ legacy_login()
-- The old login downloaded every student and teacher row (including plaintext
-- passwords) and compared in the browser. This keeps the same rules — teacher
-- before student, email before display name, ambiguity reported — but runs the
-- comparison on the server and returns only the matched identity.
--
-- It still reads the legacy `password` column, so it must be deleted together
-- with that column once every account has an auth user.
create or replace function public.legacy_login(p_identifier text, p_password text)
returns table (
  role text,
  person_id uuid,
  full_name text,
  blocked boolean,
  ambiguous boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ident text := lower(trim(coalesce(p_identifier, '')));
  v_count integer;
begin
  if v_ident = '' or coalesce(p_password, '') = '' then
    return;
  end if;

  -- Teachers, by email first.
  select count(*) into v_count
    from public.teachers t
   where lower(coalesce(t.email, '')) = v_ident
     and t.password = p_password
     and coalesce((to_jsonb(t) ->> 'is_deleted')::boolean, false) = false;
  if v_count > 0 then
    return query
      select 'teacher', t.id, t.full_name, coalesce(t.blocked, false), false
        from public.teachers t
       where lower(coalesce(t.email, '')) = v_ident
         and t.password = p_password
         and coalesce((to_jsonb(t) ->> 'is_deleted')::boolean, false) = false
       limit 1;
    return;
  end if;

  -- Teachers, by display name (ambiguous when several match).
  select count(*) into v_count
    from public.teachers t
   where lower(trim(t.full_name)) = v_ident
     and t.password = p_password
     and coalesce((to_jsonb(t) ->> 'is_deleted')::boolean, false) = false;
  if v_count > 0 then
    return query
      select 'teacher', t.id, t.full_name, coalesce(t.blocked, false), (v_count > 1)
        from public.teachers t
       where lower(trim(t.full_name)) = v_ident
         and t.password = p_password
         and coalesce((to_jsonb(t) ->> 'is_deleted')::boolean, false) = false
       order by t.created_at
       limit 1;
    return;
  end if;

  -- Students, by email first.
  select count(*) into v_count
    from public.students s
   where lower(coalesce(s.email, '')) = v_ident
     and s.password = p_password
     and coalesce((to_jsonb(s) ->> 'is_deleted')::boolean, false) = false;
  if v_count > 0 then
    return query
      select 'student', s.id, s.full_name, coalesce(s.blocked, false), false
        from public.students s
       where lower(coalesce(s.email, '')) = v_ident
         and s.password = p_password
         and coalesce((to_jsonb(s) ->> 'is_deleted')::boolean, false) = false
       limit 1;
    return;
  end if;

  -- Students, by display name.
  select count(*) into v_count
    from public.students s
   where lower(trim(s.full_name)) = v_ident
     and s.password = p_password
     and coalesce((to_jsonb(s) ->> 'is_deleted')::boolean, false) = false;
  if v_count > 0 then
    return query
      select 'student', s.id, s.full_name, coalesce(s.blocked, false), (v_count > 1)
        from public.students s
       where lower(trim(s.full_name)) = v_ident
         and s.password = p_password
         and coalesce((to_jsonb(s) ->> 'is_deleted')::boolean, false) = false
       order by s.created_at
       limit 1;
    return;
  end if;
end;
$$;

revoke all on function public.legacy_login(text, text) from public;
grant execute on function public.legacy_login(text, text) to anon, authenticated;

-- ------------------------------------------------------------ list_accounts()
-- User Management needs to know *whether* a person has a login without ever
-- receiving the password. `to_jsonb(row)` is used for the soft-delete column so
-- the function works on databases where is_deleted was never added.
create or replace function public.list_accounts(p_kind text)
returns table (
  id uuid,
  full_name text,
  email text,
  blocked boolean,
  has_account boolean,
  program text,
  training text,
  specialty text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    s.id,
    s.full_name,
    coalesce(s.email, ''),
    coalesce(s.blocked, false),
    (s.password is not null) or (s.auth_user_id is not null),
    coalesce(p.code, ''),
    coalesce(tr.name, ''),
    ''::text
  from public.students s
  left join public.programs p on p.id = s.program_id
  left join public.trainings tr on tr.id = s.training_id
  where p_kind = 'students'
    and coalesce((to_jsonb(s) ->> 'is_deleted')::boolean, false) = false

  union all

  select
    t.id,
    t.full_name,
    coalesce(t.email, ''),
    coalesce(t.blocked, false),
    (t.password is not null) or (t.auth_user_id is not null),
    coalesce(t.program, ''),
    coalesce(t.training, ''),
    coalesce(t.specialty, '')
  from public.teachers t
  where p_kind = 'teachers'
    and coalesce((to_jsonb(t) ->> 'is_deleted')::boolean, false) = false

  order by 2;
$$;

revoke all on function public.list_accounts(text) from public;
grant execute on function public.list_accounts(text) to anon, authenticated;

-- ============================================================================
-- FIRST OPERATOR (manual, run once after the auth user exists)
-- ============================================================================
-- There is no built-in admin account, and the Operators screen lives behind the
-- operator portal — so the very first operator row has to be inserted by hand.
--   1. Dashboard -> Authentication -> Users -> Add user:
--        email    = the operator's email (must match the row below)
--        password = anything strong; "Auto Confirm User" ON
--   2. Run the insert below with that same email.
-- The auth_user_id is optional: current_actor() links the two by email on the
-- first sign-in, and stamps nothing else (a blocked operator is refused).
--
-- insert into public.operators (full_name, email, role)
-- values ('Center Admin', 'admin@example.com', 'admin')
-- on conflict (email) do nothing;
--
-- Then confirm:
--   select id, full_name, email, role, blocked from public.operators;

-- ============================================================================
-- Verification (run after the migration; both must return what you expect)
-- ============================================================================
-- select * from public.list_accounts('students') limit 5;
-- select * from public.list_accounts('teachers') limit 5;
-- select * from public.current_actor();          -- after signing in
-- select public.legacy_login('admin@example.com', 'secret');
--
-- Cross-table email duplicates must be empty before you enable auth mode,
-- because current_actor() resolves operator -> teacher -> student by email:
--
-- select email, count(*) from (
--   select lower(email) as email from public.students where coalesce(email, '') <> ''
--   union all
--   select lower(email) from public.teachers where coalesce(email, '') <> ''
--   union all
--   select lower(email) from public.operators
-- ) e group by 1 having count(*) > 1;
-- ============================================================================
