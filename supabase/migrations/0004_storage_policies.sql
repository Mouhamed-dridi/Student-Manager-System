-- ============================================================================
-- 0004 — Storage bucket + storage.objects lockdown (REQUIRES AUTH ROLLOUT)
-- ============================================================================
-- Apply only with 0002/0003 (it depends on the private.actor_* helpers and on
-- real signed-in users). Idempotent.
--
-- WHAT THE AUDIT FOUND (before this file)
--   Nine buckets exist, every one of them `public = true`, and `storage.objects`
--   granted `anon` SELECT + INSERT on all of them (plus UPDATE + DELETE on
--   `profilePictuer`). Because the app has no auth, those anon policies are what
--   make uploads work at all — and they also mean anyone holding the publishable
--   key can overwrite or drop any object, including exam PDFs and student
--   avatars. This file replaces that with:
--
--   READ   — unchanged for the public buckets. Every stored URL is a
--            `/object/public/<bucket>/<path>` URL produced by `getPublicUrl()`
--            and rendered directly by the portals, and the login card reads the
--            `Logo` object before anyone signs in. A bucket can only be made
--            truly private by switching the client to signed URLs, which is a
--            separate frontend change (see README "Known limits").
--
--   WRITE  — `authenticated` only, and owner-scoped by the path prefix the
--            upload code already writes:
--              cours-covers / cours-PDF / cours-videos / exam
--                  src/lib/api.ts -> `teacher-<teachers.id>/<file>`
--                  allowed for that teacher, or an operator.
--              profilePictuer
--                  `${userId}-<uuid>.<ext>` at the bucket root
--                  allowed for that person, or an operator.
--              event-covers / Logo / university-logo
--                  operator only (center-wide branding and event covers).
--              cours
--                  legacy read-only bucket; no client write path exists.
-- ============================================================================

-- Buckets stay public with the 'on conflict' guard so an existing project is not
-- silently changed; only the object policies below are replaced.
insert into storage.buckets (id, name, public)
values
  ('cours', 'cours', true),
  ('cours-covers', 'cours-covers', true),
  ('cours-PDF', 'cours-PDF', true),
  ('cours-videos', 'cours-videos', true),
  ('event-covers', 'event-covers', true),
  ('university-logo', 'university-logo', true),
  ('Logo', 'Logo', true),
  ('exam', 'exam', true),
  ('profilePictuer', 'profilePictuer', true)
on conflict (id) do update set public = excluded.public;

-- ------------------------------------------------- remove the permissive set --

do $$
declare
  b text;
  op text;
begin
  foreach b in array array[
    'cours', 'cours-covers', 'cours-PDF', 'cours-videos', 'event-covers',
    'university-logo', 'Logo', 'exam', 'profilePictuer'
  ]
  loop
    foreach op in array array[
      'read anon', 'read authenticated',
      'insert anon', 'insert authenticated',
      'update anon', 'update authenticated',
      'delete anon', 'delete authenticated'
    ]
    loop
      execute format('drop policy if exists %I on storage.objects', b || ' ' || op);
    end loop;
  end loop;
end $$;

-- ----------------------------------------------------------------- public read --

do $$
declare
  b text;
begin
  foreach b in array array[
    'cours', 'cours-covers', 'cours-PDF', 'cours-videos', 'event-covers',
    'university-logo', 'Logo', 'exam', 'profilePictuer'
  ]
  loop
    execute format(
      'create policy %I on storage.objects for select to anon, authenticated using (bucket_id = %L)',
      b || ' public read', b
    );
  end loop;
end $$;

-- --------------------------------------------------------- owner-scoped writes --

-- Course media + exam attachments: first path segment must be
-- `teacher-<own person id>`.
do $$
declare
  b text;
begin
  foreach b in array array['cours-covers', 'cours-PDF', 'cours-videos', 'exam']
  loop
    execute format($fmt$
      create policy %I on storage.objects for insert to authenticated
        with check (
          bucket_id = %L
          and (
            private.is_operator()
            or (private.is_teacher()
                and (storage.foldername(name))[1] = 'teacher-' || private.actor_person_id()::text)
          )
        )
    $fmt$, b || ' owner insert', b);

    execute format($fmt$
      create policy %I on storage.objects for update to authenticated
        using (
          bucket_id = %L
          and (
            private.is_operator()
            or (private.is_teacher()
                and (storage.foldername(name))[1] = 'teacher-' || private.actor_person_id()::text)
          )
        )
        with check (
          bucket_id = %L
          and (
            private.is_operator()
            or (private.is_teacher()
                and (storage.foldername(name))[1] = 'teacher-' || private.actor_person_id()::text)
          )
        )
    $fmt$, b || ' owner update', b, b);

    execute format($fmt$
      create policy %I on storage.objects for delete to authenticated
        using (
          bucket_id = %L
          and (
            private.is_operator()
            or (private.is_teacher()
                and (storage.foldername(name))[1] = 'teacher-' || private.actor_person_id()::text)
          )
        )
    $fmt$, b || ' owner delete', b);
  end loop;
end $$;

-- Profile pictures: files sit at the bucket root as `<person id>-<uuid>.<ext>`,
-- so ownership is a name prefix rather than a folder.
do $$
begin
  execute $fmt$
    create policy "profilePictuer owner insert" on storage.objects for insert to authenticated
      with check (
        bucket_id = 'profilePictuer'
        and (private.is_operator() or name like private.actor_person_id()::text || '-%')
      )
  $fmt$;

  execute $fmt$
    create policy "profilePictuer owner update" on storage.objects for update to authenticated
      using (
        bucket_id = 'profilePictuer'
        and (private.is_operator() or name like private.actor_person_id()::text || '-%')
      )
      with check (
        bucket_id = 'profilePictuer'
        and (private.is_operator() or name like private.actor_person_id()::text || '-%')
      )
  $fmt$;

  execute $fmt$
    create policy "profilePictuer owner delete" on storage.objects for delete to authenticated
      using (
        bucket_id = 'profilePictuer'
        and (private.is_operator() or name like private.actor_person_id()::text || '-%')
      )
  $fmt$;
end $$;

-- Centre-wide assets: operator only.
do $$
declare
  b text;
begin
  foreach b in array array['event-covers', 'Logo', 'university-logo']
  loop
    execute format(
      'create policy %I on storage.objects for insert to authenticated with check (bucket_id = %L and private.is_operator())',
      b || ' operator insert', b
    );

    execute format(
      'create policy %I on storage.objects for update to authenticated using (bucket_id = %L and private.is_operator()) with check (bucket_id = %L and private.is_operator())',
      b || ' operator update', b, b
    );

    execute format(
      'create policy %I on storage.objects for delete to authenticated using (bucket_id = %L and private.is_operator())',
      b || ' operator delete', b
    );
  end loop;
end $$;

-- `cours` is the legacy bucket that still serves older absolute `thumbnail_url`
-- values. It is read-only from now on: no policy above grants INSERT/UPDATE/
-- DELETE on it, so any remaining write attempt is denied by default.
