-- Encore 0001: foundation.
-- Schemas, extensions and the shared updated_at trigger.
-- Apply with psql --single-transaction (see supabase/README.md).

set search_path = public, extensions;

-- Supabase keeps extensions in their own schema; create it when absent
-- (e.g. the PGlite test harness creates it too, so this is a no-op there).
create schema if not exists extensions;

-- Trigram matching for typo-tolerant and Thai search.
create extension if not exists pg_trgm with schema extensions;

-- Internal helpers. Not exposed through the Data API (only `public` is), so
-- nothing here is callable as an RPC. `authenticated` gets USAGE only because
-- RLS policies call private.my_room_ids() as the querying role.
create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

-- Functions are executable by PUBLIC by default. Turn that default off for
-- functions this role creates from now on, so a helper added to `private`
-- later is not callable by clients unless granted. This has to be the global
-- form: a per-schema "alter default privileges in schema private revoke ...
-- from public" is a no-op (per-schema defaults can only add to the global
-- ones). Functions in `public` are unaffected for the API roles: Supabase's
-- per-schema defaults grant them to anon/authenticated/service_role anyway,
-- which is why every RPC here revokes and grants explicitly.
alter default privileges revoke execute on functions from public;

create or replace function private.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function private.touch_updated_at() from public;
