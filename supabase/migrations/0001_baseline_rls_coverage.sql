-- ============================================================================
-- 0001 — Baseline RLS coverage (SAFE TO APPLY TODAY, pre-auth)
-- ============================================================================
-- Paste into: Supabase Dashboard -> SQL Editor -> New query -> Run.
-- Idempotent: safe to run more than once.
--
-- WHY THIS FILE EXISTS
--   The deployed schema had two different states at once:
--     * 16 tables carried an `*_anon_all` policy (`for all to anon using (true)`);
--     * `public.programs`, `public.trainings` and the legacy `public.settings`
--       key/value table had NO row level security at all, so they were exposed
--       to the Data API purely by the default grants Supabase gives `anon`.
--     * `user_profiles`, `branches` and `branch_materials` declared their own
--       permissive policy in their patch files, with different names.
--   That is the "RLS is on, but not everywhere and not consistently" state.
--
-- WHAT IT DOES (and deliberately does NOT do)
--   It turns RLS on for EVERY public table the app uses and replaces the
--   scattered permissive policies with exactly one identically-permissive
--   policy per table, named `<table>_open_all`, granted to `anon` and
--   `authenticated`.
--
--   Effective access is UNCHANGED — this is a consolidation, not a lockdown.
--   Why it must stay permissive for now: this app has no Supabase Auth (see
--   supabase/migrations/README.md). `src/lib/supabase.ts` ships the anon key,
--   `src/lib/session.ts` keeps the role in a client cookie and
--   `src/pages/LoginPage.tsx` reads the whole `students`/`teachers` tables to
--   compare plaintext passwords. `auth.uid()` is therefore always NULL and
--   there is no identity a scoped policy could key on. Denying `anon` here
--   would break login and all three portals on the spot.
--
--   The real lockdown is 0003 + 0004 + 0005, which are staged behind the auth
--   rollout described in README.md. Running THIS file first is what makes that
--   later file a clean "drop one policy, create the scoped ones" operation.
--
-- ROLLBACK: nothing to roll back — access is unchanged.
-- ============================================================================

do $$
declare
  t text;
begin
  -- Every public table the client touches (verified against the `from("...")`
  -- calls in src/lib/api.ts) plus the tables the operator pages read.
  foreach t in array array[
    'programs',
    'trainings',
    'students',
    'teachers',
    'payments',
    'settings',
    'center_settings',
    'attendance',
    'absence_billets',
    'courses',
    'course_reviews',
    'events',
    'exams',
    'grades',
    'publications',
    'planning',
    'quizzes',
    'quiz_responses',
    'branches',
    'branch_materials',
    'user_profiles'
  ]
  loop
    -- These tables come from optional patches, so a database that has not run
    -- branches-materials-migration.sql / user-profiles-migration.sql must not
    -- abort the whole script.
    continue when to_regclass('public.' || t) is null;

    execute format('alter table public.%I enable row level security', t);

    -- Drop both the historical name and ours, so this file is re-runnable and
    -- also cleans up the per-table variants (user_profiles_anon_all,
    -- branches_anon_all, branch_materials_anon_all) as well as the ones the
    -- old RLS loop in schema.sql created.
    execute format('drop policy if exists %I on public.%I', t || '_anon_all', t);
    execute format('drop policy if exists %I on public.%I', t || '_open_all', t);

    execute format(
      'create policy %I on public.%I for all to anon, authenticated using (true) with check (true)',
      t || '_open_all', t
    );
  end loop;
end $$;

-- ============================================================================
-- Drift guard
-- ============================================================================
-- Run this by hand (SQL Editor) any time a new table is added, to prove no
-- public table is left without RLS. It is a read-only query.
--
--   select c.relname as table_without_rls
--     from pg_class c
--     join pg_namespace n on n.oid = c.relnamespace
--    where n.nspname = 'public'
--      and c.relkind = 'r'
--      and c.relrowsecurity = false
--    order by 1;
--
-- It must return zero rows before the auth rollout in README.md is considered
-- complete. `storage.objects` / `storage.buckets` are covered by 0004.
-- ============================================================================
