-- Encore 0007: Realtime (decision 3). Screens subscribe to postgres_changes on
-- these tables filtered by room_id; Realtime applies each subscriber's RLS.
-- Guarded: a database without the supabase_realtime publication (e.g. the
-- PGlite tests, a plain Postgres) skips this, and re-running is harmless.

do $$
declare
  v_table text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    raise notice 'supabase_realtime publication not found; skipping';
    return;
  end if;
  foreach v_table in array array['rooms', 'participants', 'queue_items'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = v_table
    ) then
      execute format('alter publication supabase_realtime add table public.%I', v_table);
    end if;
  end loop;
end;
$$;
