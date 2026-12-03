-- ============================================================================
-- 0005 — Grant hygiene + SECURITY DEFINER hardening (REQUIRES AUTH ROLLOUT)
-- ============================================================================
-- Apply last, with 0002/0003/0004. Idempotent.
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

-- KNOWN LIMIT, accepted for now: those two grants also expose
-- `license_key`, `license_plan`, `license_status` and `license_expires_at` to an
-- unauthenticated caller. The licence is validated client-side anyway
-- (src/lib/license.ts + LicenseGate), so this is a design limit of the app, not
-- a regression introduced here. Moving the gate server-side is a separate task.

-- ------------------------------------------------- authenticated: RLS is the gate --

-- Writes that RLS denies for a given row are still refused; this grant only
-- stops the client getting "permission denied for table" before RLS runs.
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;

-- ------------------------------------------------------- passwords on the wire --
--
-- INTENTIONALLY LEFT COMMENTED OUT. Do not enable until the frontend auth
-- rollout in README.md STEP 2 has landed, because both of these still read the
-- password column with `select *`:
--
--   src/lib/api.ts -> listStudents() / listTeachers()   (consumed by LoginPage,
--   the operator people pages, backup/restore and the login flow itself)
--   src/pages/settings/backupFormat.ts                  (raw backup dump)
--
--   revoke select (password) on public.students from authenticated;
--   revoke select (password) on public.teachers from authenticated;
--
-- Once login is `supabase.auth.signInWithPassword`, those mappers no longer need
-- the column and the two statements above make PostgREST refuse it for every
-- client. Re-apply them after any `alter table ... add column` review, since a
-- future column-level grant can quietly re-widen the table.

-- ------------------------------------------- reconcile_attendance_profiles() --

-- This is the only SECURITY DEFINER function in the schema and it was granted to
-- `anon` and `authenticated` with NO role check, so any holder of the
-- publishable key could rewrite program/training across the whole attendance
-- log. Re-defined with an operator/service-role guard; behaviour for the
-- "Sync Data" button (Settings > System) is unchanged.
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
    or current_user in ('postgres', 'supabase_admin', 'service_role')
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
