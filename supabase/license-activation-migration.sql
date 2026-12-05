-- ============================================================================
-- SSM — Server-side license activation
-- Paste into: Supabase Dashboard → SQL Editor → New query → Run
-- Idempotent: safe to run more than once.
--
-- WHY
--   Activation used to be pure browser logic: `src/lib/license.ts` validated the
--   key shape and computed `now + 30/90/365 days`, then the client wrote the four
--   license columns straight onto `center_settings` row id = 1 with the
--   publishable key. Anyone who had that key could therefore
--     * PATCH `license_expires_at` to any date, or
--     * reset the plan/status,
--   which made the whole gate cosmetic.
--
-- WHAT THIS DOES
--   1. `public.activate_license_key(p_key)` validates the key, derives the term
--      from its prefix and stamps the expiration itself, so the expiration is
--      never a value the browser chose.
--   2. The client key loses INSERT/UPDATE on the four license columns, so a REST
--      PATCH of `license_expires_at` is rejected outright.
--   3. The client key loses DELETE on the row, so the "delete row 1 then insert
--      a forged one" workaround is closed too.
--
--   `saveSettings()` no longer sends the license columns (see `centerRowFromSettings`
--   in src/lib/api.ts), so Settings > Save keeps working with the column revokes.
--   `supabase/schema.sql` still creates the columns and the row.
--
-- KNOWN LIMIT
--   The key itself is the credential: a caller who knows a well-formed key can
--   still activate it, because there is no server-side secret or authenticated
--   operator to compare against. Closing that needs the Supabase Auth rollout in
--   supabase/migrations/README.md, which can restrict the function to operators.
-- ============================================================================

create or replace function public.activate_license_key(p_key text)
returns table (
  license_key text,
  license_plan text,
  license_status text,
  license_expires_at timestamptz
)
language plpgsql
security definer
-- Empty search_path: a SECURITY DEFINER function must not resolve unqualified
-- names through a schema a caller could write to. Every object below is either
-- schema-qualified or a pg_catalog function.
set search_path = ''
as $$
declare
  v_key text := upper(btrim(coalesce(p_key, '')));
  v_plan text;
  v_days integer;
  v_expires timestamptz;
begin
  -- Same shape the client enforces: prefix + four or five groups of four.
  if v_key !~ '^(M|3|Y)(-[A-Z0-9]{4}){4,5}$' then
    raise exception 'invalid_license_key' using errcode = '22023';
  end if;

  v_plan := case left(v_key, 1)
              when 'M' then '1 Month'
              when '3' then '3 Months'
              when 'Y' then '1 Year'
            end;

  v_days := case left(v_key, 1)
              when 'M' then 30
              when '3' then 90
              when 'Y' then 365
            end;

  -- The term restarts from now, matching the Settings > License copy.
  v_expires := now() + make_interval(days => v_days);

  insert into public.center_settings as cs (
    id, license_key, license_plan, license_status, license_expires_at, updated_at
  )
  values (1, v_key, v_plan, 'Active', v_expires, now())
  on conflict (id) do update
    set license_key = excluded.license_key,
        license_plan = excluded.license_plan,
        license_status = excluded.license_status,
        license_expires_at = excluded.license_expires_at,
        updated_at = now();

  return query
    select v_key, v_plan, 'Active'::text, v_expires;
end;
$$;

-- The anon/publishable key may call the function (the lock screen needs it
-- before anyone is signed in) but not write the columns directly.
revoke all on function public.activate_license_key(text) from public;
grant execute on function public.activate_license_key(text) to anon, authenticated;

-- COLUMN PRIVILEGES NEED A TABLE-LEVEL REVOKE FIRST.
--
-- `revoke update (license_key, ...)` on its own does NOTHING here. Supabase's
-- default privileges grant the table-level INSERT/UPDATE/DELETE on every new
-- `public` table to `anon` and `authenticated`, and PostgreSQL ignores a
-- column-level REVOKE while a table-level GRANT is in place ("if a role has
-- table-level SELECT, revoking column-level SELECT has no effect"). The table
-- grant must be dropped first, then re-granted column by column without the
-- four license columns.
--
-- `anon` keeps INSERT/UPDATE on the other columns because the cookie-login
-- (legacy) mode saves Settings with the publishable key. `saveSettings()` never
-- sends the license columns (see `centerRowFromSettings` in src/lib/api.ts), so
-- Settings > Save keeps working while the expiry stays unreachable.
--
-- When a new column is added to center_settings, add it to this grant by
-- re-running this file (the column list is rebuilt from the catalogue).
do $$
declare
  v_cols text;
begin
  select string_agg(format('%I', c.column_name), ', ' order by c.ordinal_position)
    into v_cols
    from information_schema.columns c
   where c.table_schema = 'public'
     and c.table_name = 'center_settings'
     and c.column_name not in (
       'license_key', 'license_plan', 'license_status', 'license_expires_at'
     );

  if v_cols is not null then
    execute 'revoke insert, update, delete on public.center_settings from anon, authenticated';
    execute format(
      'grant insert (%s) on public.center_settings to anon, authenticated', v_cols
    );
    execute format(
      'grant update (%s) on public.center_settings to anon, authenticated', v_cols
    );
  end if;
end $$;

-- ============================================================================
-- Verification (read-only — run after applying)
-- ============================================================================
-- 1. The direct write must now fail for the publishable key:
--
--      curl -s -X PATCH "$URL/rest/v1/center_settings?id=eq.1" \
--        -H "apikey: $KEY" -H 'Content-Type: application/json' \
--        -d '{"license_expires_at":"2099-01-01T00:00:00Z"}'
--    → 401/403/42501 ("permission denied for table center_settings")
--
-- 1b. A non-license column must still be writable (Settings > Save):
--
--      curl -s -X PATCH "$URL/rest/v1/center_settings?id=eq.1" \
--        -H "apikey: $KEY" -H 'Content-Type: application/json' \
--        -d '{"system_name":"SSM"}'
--    → 204 / 200
--
-- 2. The function must still activate a well-formed key:
--
--      curl -s -X POST "$URL/rest/v1/rpc/activate_license_key" \
--        -H "apikey: $KEY" -H 'Content-Type: application/json' \
--        -d '{"p_key":"M-AAAA-BBBB-CCCC-DDDD"}'
--    → one row with license_plan "1 Month" and an expiry ~30 days out
--
-- 3. A malformed key must be rejected with `invalid_license_key` (22023).
-- ============================================================================
