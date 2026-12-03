-- ============================================================================
-- SSM — Link a course to the branch curriculum material it belongs to
-- Paste into: Supabase Dashboard → SQL Editor → New query → Run
-- Idempotent: safe to run more than once.
--
-- `courses.subject` remains the human-readable snapshot used by legacy rows.
-- `material_id` is the clean reference to the exact `branch_materials` row, so
-- the student Cours filter can group courses by the ~6–8 subjects of their
-- branch instead of guessing from titles or JSON attachment blobs.
-- ============================================================================

alter table if exists public.courses
  add column if not exists material_id uuid;

create index if not exists courses_material_id_idx
  on public.courses (material_id);

-- Optional FK: branch_materials is itself an optional migration, so only add
-- the constraint when that table exists. Re-running is safe.
do $$
begin
  if exists (
    select 1
    from information_schema.tables
    where table_schema = 'public' and table_name = 'branch_materials'
  ) and not exists (
    select 1
    from pg_constraint
    where conname = 'courses_material_id_fkey'
  ) then
    alter table public.courses
      add constraint courses_material_id_fkey
      foreign key (material_id)
      references public.branch_materials(id)
      on delete set null;
  end if;
end $$;
