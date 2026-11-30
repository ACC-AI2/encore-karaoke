-- Encore 0004: grants and row-level security.
--
-- Supabase's default privileges grant ALL on new public tables, sequences and
-- functions to anon, authenticated and service_role, so RLS alone is the usual
-- guard. We go further: revoke everything from client roles, grant back
-- SELECT only where clients read, and add select policies only. There are no
-- client insert, update or delete grants or policies anywhere (decision 2:
-- writes go through RPCs).
--
-- Who reads what directly:
--   rooms, participants, queue_items   authenticated, rooms they have joined
--   everything else                    no client access (service_role only)
--
-- The catalogue (channels, catalogue_videos, songs) is not readable directly:
-- clients see songs only through search_catalogue and room_snapshot, so an
-- anonymous device cannot run arbitrary queries over tens of thousands of rows.

set search_path = public, extensions;

-- ---------------------------------------------------------------------------
-- Membership helper. security definer so the participants policy can ask
-- "which rooms am I in?" without querying participants under its own RLS
-- (which would recurse). Owner bypasses RLS; search_path pinned empty.
-- ---------------------------------------------------------------------------
create or replace function private.my_room_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select p.room_id
  from public.participants p
  where p.user_id = (select auth.uid());
$$;

revoke all on function private.my_room_ids() from public;
grant execute on function private.my_room_ids() to authenticated;

-- ---------------------------------------------------------------------------
-- Table and sequence privileges
-- ---------------------------------------------------------------------------
revoke all on table
  public.households, public.channels, public.catalogue_videos, public.sync_state,
  public.search_fallbacks, public.api_usage, public.api_user_usage, public.rooms,
  public.room_secrets, public.participants, public.queue_items,
  public.video_failure_reports, public.room_code_misses, public.songs
from public, anon, authenticated;

revoke all on all sequences in schema public from public, anon, authenticated;

grant select on table public.rooms, public.participants, public.queue_items to authenticated;

-- The worker, the Next.js server routes and the lighting bridge use the
-- secret key (service_role, which bypasses RLS).
grant select, insert, update, delete on table
  public.households, public.channels, public.catalogue_videos, public.sync_state,
  public.search_fallbacks, public.api_usage, public.api_user_usage, public.rooms,
  public.room_secrets, public.participants, public.queue_items,
  public.video_failure_reports, public.room_code_misses
to service_role;
grant select on table public.songs to service_role;
grant usage, select on all sequences in schema public to service_role;

-- ---------------------------------------------------------------------------
-- Row-level security: enabled on every table, default deny.
-- ---------------------------------------------------------------------------
alter table public.households            enable row level security;
alter table public.channels              enable row level security;
alter table public.catalogue_videos      enable row level security;
alter table public.sync_state            enable row level security;
alter table public.search_fallbacks      enable row level security;
alter table public.api_usage             enable row level security;
alter table public.api_user_usage        enable row level security;
alter table public.rooms                 enable row level security;
alter table public.room_secrets          enable row level security;
alter table public.participants          enable row level security;
alter table public.queue_items           enable row level security;
alter table public.video_failure_reports enable row level security;
alter table public.room_code_misses      enable row level security;

create policy rooms_select_joined on public.rooms
  for select to authenticated
  using (id in (select private.my_room_ids()));

create policy participants_select_joined on public.participants
  for select to authenticated
  using (room_id in (select private.my_room_ids()));

create policy queue_items_select_joined on public.queue_items
  for select to authenticated
  using (room_id in (select private.my_room_ids()));

-- Every other table: RLS on, no policy, no client grant = no rows for any
-- client role.

-- ---------------------------------------------------------------------------
-- Statement timeout for client requests. Supabase's default for
-- `authenticated` is 8s; search and snapshots should never need more than 5.
-- Guarded: where this role may not alter `authenticated` (or the role does
-- not exist), skip with a notice rather than fail the migration.
-- ---------------------------------------------------------------------------
do $$
begin
  alter role authenticated set statement_timeout = '5s';
exception
  when insufficient_privilege or undefined_object then
    raise notice 'could not set statement_timeout for authenticated (%); skipping', sqlerrm;
end;
$$;
