-- ============================================================================
-- 0005 — Grant hygiene + SECURITY DEFINER hardening (REQUIRES AUTH ROLLOUT)
-- ============================================================================
-- Apply last, with 0002/0003/0004/0006. Idempotent.
--
-- Postgres has TWO independent gates and this file sets the outer one:
--
--   GRANT  — may this role touch the table/function at all?
--   RLS    — which rows may it see or write?
--
-- Both must allow an operation. 0003 expresses the app's three roles as RLS
-- policies (a single `authenticated` database role covers operator, teacher and
-- student, so per-app-role GRANTs are not possible — that is the standard
-- Supabase pattern). This file only decides which OPERATIONS each database role
-- may attempt at all, and removes the leftovers that made `anon` effectively a
-- superuser over the public schema.
-- ============================================================================

-- ------------------------------------------------------------- anon: boot only --

-- Deny everything, then re-open exactly what is read before anyone signs in.
revoke all on all tables in schema public from anon;
revoke all on all sequences in schema public from anon;
revoke all on all routines in schema public from anon;

-- `src/main.tsx` reads these two before the first render: branding, language,
-- theme, the logo URL and the license stamp (`LicenseGate`). Without them the
-- login card and the license lock screen cannot render. `settings` is the legacy
-- key/value fallback `getSettings()` uses when `center_settings` is missing.
grant select on public.center_settings to anon;
grant select on public.settings to anon;

-- The license columns are readable here (the lock screen needs the expiry), but
-- 0005 + license-activation-migration.sql make them unwritable from the client.

-- ------------------------------------------------- authenticated: RLS is the gate --

-- Writes that RLS denies for a given row are still refused; this grant only
-- stops the client getting "permission denied for table" before RLS runs.
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;

-- ------------------------------------------------------- passwords on the wire --
--
-- Phase 2 removed the password column from every client SELECT. This makes the
-- database refuse it too. The two SECURITY DEFINER login/account functions
-- (`legacy_login()`, `list_accounts()`) still read it; `service_role` keeps its
-- own grants. The Backup & Export page reads students/teachers through
-- `backup_people()` (below), which returns the rows as JSON without `password`,
-- so the backup keeps working.
--
-- A plain `revoke select (password) ...` would be a NO-OP: the blanket
-- `grant select ... on all tables` above is table-level, and PostgreSQL ignores
-- a column-level REVOKE while a table-level GRANT exists. So the table-level
-- SELECT is dropped and re-granted column by column, minus `password`.
--
-- Consequence: `select *` on students/teachers now fails with 42501. The app
-- never does that — it always builds an explicit column list (STUDENT_COLUMNS /
-- TEACHER_COLUMNS in src/lib/api.ts) and re-reads inserts with `.select(<list>)`.
-- A new column must be added to this grant by re-running this file.
--
-- Drop this block if you ever need `select *` on the person tables again.
do $$
declare
  t text;
  v_cols text;
begin
  foreach t in array array['students', 'teachers'] loop
    if exists (
      select 1 from information_schema.columns
       where table_schema = 'public' and table_name = t and column_name = 'password'
    ) then
      select string_agg(format('%I', c.column_name), ', ' order by c.ordinal_position)
        into v_cols
        from information_schema.columns c
       where c.table_schema = 'public'
         and c.table_name = t
         and c.column_name <> 'password';

      execute format('revoke select on public.%I from anon, authenticated', t);

      if v_cols is not null then
        execute format('grant select (%s) on public.%I to authenticated', v_cols, t);
      end if;
    end if;
  end loop;
end $$;

-- ------------------------------------------- license columns are RPC-only --
--
-- The blanket `grant update on all tables` above would otherwise re-open the
-- four license columns. Re-apply the lockdown from
-- license-activation-migration.sql: drop the table-level INSERT/UPDATE and
-- re-grant them column by column without the license columns, so only
-- `activate_license_key()` (SECURITY DEFINER, owned by postgres) can stamp an
-- expiry.
--
-- Column-level revokes are NOT used: PostgreSQL ignores a column REVOKE while a
-- table-level GRANT exists, which is exactly the state this file creates a few
-- lines above. That is why the grants are rebuilt per column.
--
-- Guarded: on a database that has not run center-settings-migration.sql yet the
-- columns do not exist, and an unguarded statement would abort this file.
do $$
declare
  v_cols text;
begin
  if (
    select count(*)
      from information_schema.columns
     where table_schema = 'public'
       and table_name = 'center_settings'
       and column_name in (
         'license_key', 'license_plan', 'license_status', 'license_expires_at'
       )
  ) = 4 then
    select string_agg(format('%I', c.column_name), ', ' order by c.ordinal_position)
      into v_cols
      from information_schema.columns c
     where c.table_schema = 'public'
       and c.table_name = 'center_settings'
       and c.column_name not in (
         'license_key', 'license_plan', 'license_status', 'license_expires_at'
       );

    execute 'revoke insert, update, delete on public.center_settings from anon, authenticated';

    if v_cols is not null then
      execute format('grant insert (%s) on public.center_settings to authenticated', v_cols);
      execute format('grant update (%s) on public.center_settings to authenticated', v_cols);
    end if;
  end if;

  if to_regclass('public.center_settings') is not null then
    execute 'revoke delete on public.center_settings from anon, authenticated';
  end if;
end $$;

-- ------------------------------------------------------- function grants --
--
-- `revoke all on all routines ... from anon` above also removed EXECUTE from
-- the boot/login functions. Re-grant exactly the ones each role needs. Every
-- other function stays authenticated-only or service-role-only.
--
-- The login/account/license functions live in their own patches
-- (`operators-auth-migration.sql`, `license-activation-migration.sql`), so they
-- are granted only when present — otherwise this file would abort on a database
-- that has not run them yet.
grant execute on function public.reconcile_attendance_profiles() to authenticated;
grant execute on function public.auth_role() to authenticated;
grant execute on function public.current_student_id() to authenticated;
grant execute on function public.current_teacher_id() to authenticated;

do $$
begin
  if to_regprocedure('public.legacy_login(text, text)') is not null then
    execute 'grant execute on function public.legacy_login(text, text) to anon, authenticated';
  end if;
  if to_regprocedure('public.activate_license_key(text)') is not null then
    execute 'grant execute on function public.activate_license_key(text) to anon, authenticated';
  end if;
  if to_regprocedure('public.current_actor()') is not null then
    execute 'grant execute on function public.current_actor() to authenticated';
  end if;
  if to_regprocedure('public.list_accounts(text)') is not null then
    execute 'grant execute on function public.list_accounts(text) to authenticated';
  end if;
end $$;

-- `legacy_login()` is the only anon-callable function that reads passwords. It
-- returns nothing unless the supplied identifier+password match, but it should
-- be dropped together with the legacy `password` columns once every account has
-- a Supabase Auth user. `list_accounts()` is authenticated-only on purpose: it
-- returns the whole account directory (names + emails) and must never be an
-- anonymous endpoint.

-- ------------------------------------------- reconcile_attendance_profiles() --

-- This is the only SECURITY DEFINER function in the schema that writes broadly.
-- It was granted to `anon` and `authenticated` with NO role check, so any holder
-- of the publishable key could rewrite program/training across the whole
-- attendance log. Re-defined with an operator/service-role guard; behaviour for
-- the "Sync Data" button (Settings > System) is unchanged.
create or replace function public.reconcile_attendance_profiles()
returns table (
  scanned bigint,
  needing_fix bigint,
  updated bigint,
  unmatched bigint
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_updated bigint;
begin
  -- Caller may be: a mapped operator (Settings > System "Sync Data"), the
  -- service role (maintenance / SQL Editor with a service key), or the SQL
  -- Editor itself running as a superuser.
  if not (
    private.is_operator()
    or (select auth.role()) = 'service_role'
    or session_user in ('postgres', 'supabase_admin', 'service_role')
  ) then
    raise exception 'reconcile_attendance_profiles: operator role required'
      using errcode = '42501';
  end if;

  select count(*) into scanned from public.attendance;
  select count(*) into needing_fix
    from public.attendance
    where program is null or training is null;

  with people as (
    select 'student'::text as person_type, lower(full_name) as lower_name,
           program, training
    from public.students
    union all
    select 'teacher'::text, lower(full_name), program, training
    from public.teachers
  )
  update public.attendance a
  set program = coalesce(a.program, p.program),
      training = coalesce(a.training, p.training)
  from people p
  where p.person_type = a.type
    and p.lower_name = lower(a.full_name)
    and (a.program is null or a.training is null)
    and coalesce(p.program, p.training) is not null;

  get diagnostics v_updated = row_count;
  updated := v_updated;

  select count(*) into unmatched
    from public.attendance
    where program is null or training is null;
end;
$$;

revoke execute on function public.reconcile_attendance_profiles() from public, anon;
grant execute on function public.reconcile_attendance_profiles() to authenticated;

-- --------------------------------------------------------------- backup_people() --
-- The Backup & Export page reads every table with `select *`, but `0005`
-- revokes SELECT on the legacy `password` column, so `students`/`teachers` need
-- a password-free read. This returns the same rows as JSON with `password`
-- removed. Operator-only: it bypasses RLS and would otherwise be a directory
-- dump for any signed-in user.
create or replace function public.backup_people(p_kind text)
returns setof jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not (
    private.is_operator()
    or (select auth.role()) = 'service_role'
    or session_user in ('postgres', 'supabase_admin', 'service_role')
  ) then
    raise exception 'backup_people: operator role required' using errcode = '42501';
  end if;

  if p_kind = 'students' then
    return query select to_jsonb(s) - 'password' from public.students s;
  elsif p_kind = 'teachers' then
    return query select to_jsonb(t) - 'password' from public.teachers t;
  end if;

  raise exception 'backup_people: unknown kind %', p_kind using errcode = '22023';
end;
$$;

revoke execute on function public.backup_people(text) from public, anon;
grant execute on function public.backup_people(text) to authenticated;

-- ============================================================================
-- Views
-- ============================================================================
-- The schema currently defines NO views. If one is added later it inherits the
-- creating role's privileges by default and would silently bypass RLS, so every
-- view over these tables must be created with:
--
--   create view public.<name> with (security_invoker = true) as ...;
--
-- 0001's drift guard only looks at tables (`relkind = 'r'`); extend it to
-- `relkind = 'v'` and check `reloptions` for `security_invoker=true` before
-- shipping a view.
-- ============================================================================

-- ============================================================================
-- Verification (run after applying)
-- ============================================================================
-- 1. Unauthenticated table reads must fail or return zero rows:
--      curl -s -o /dev/null -w '%{http_code}' "$URL/rest/v1/students?select=id" -H "apikey: $KEY"
--    → 401/403
--
-- 2. The password column must be refused even to a signed-in user:
--      curl -s "$URL/rest/v1/students?select=password" -H "apikey: $KEY" -H "Authorization: Bearer <user jwt>"
--    → 42501 "permission denied for table students" (the column is not granted)
--    and `select=id,full_name` must still return rows.
--
-- 3. A direct license write must fail:
--      curl -s -X PATCH "$URL/rest/v1/center_settings?id=eq.1" \
--        -H "apikey: $KEY" -H "Authorization: Bearer <user jwt>" \
--        -H 'Content-Type: application/json' \
--        -d '{"license_expires_at":"2099-01-01T00:00:00Z"}'
--    → 401/403
--
-- 4. Boot reads still work while signed out:
--      curl -s "$URL/rest/v1/center_settings?select=system_name,logo_url&id=eq.1" -H "apikey: $KEY"
--    → 200 with the row
-- ============================================================================
