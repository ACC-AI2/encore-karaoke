-- Encore 0011: curated song lists, removing a guest, and the host queuing a
-- song for a named singer.
--
-- 1. song_lists and song_list_items (household-scoped, made in the admin
--    area). No client grants at all: clients read published lists through
--    get_song_lists / get_song_list, which return only playable songs
--    (embeddable, not hidden; the songs view's rule). The admin_* functions
--    are service_role only.
-- 2. participants.removed_at. remove_participant(room, participant) (host and
--    tv, guests only) soft-removes the guest's waiting songs and stamps
--    removed_at. The row is kept (their history and a song of theirs that is
--    playing still need it), but a removed device is no longer a member
--    anywhere: RLS (my_room_ids), search eligibility (in_live_room), every
--    room RPC (enter_room raises 'removed'), room_snapshot and get_membership
--    (raise 'removed'), and join_room / claim_host / claim_tv (return
--    {"ok": false, "error": "removed"}; not a code miss).
--    Realtime: the participants policy also shows a device its OWN row, so
--    the removed device's open subscription receives the UPDATE that sets
--    removed_at, refetches, and gets 'removed'. Everyone else sees the
--    participant and queue updates through the room as before.
-- 3. add_to_queue(room, video, singer_name default null). A host or the tv
--    may queue for someone else; a guest passing a singer name is refused
--    (not_allowed). The old two-argument signature is dropped (one function,
--    so PostgREST has no ambiguous overload); two-argument calls still work
--    through the default. already_queued, and the unique index behind it,
--    now compare (adder, video, lower(singer name)).
--
-- Who may call what: see supabase/README.md.

set search_path = public, extensions;
-- Fail fast instead of queuing every room RPC behind a blocked DDL lock.
set local lock_timeout = '5s';

-- ===========================================================================
-- 1. Song lists: tables
-- ===========================================================================
create table public.song_lists (
  id           uuid primary key default gen_random_uuid(),
  household_id uuid not null default '00000000-0000-4000-8000-000000000001'
               references public.households (id) on delete cascade,
  title        text not null check (
                 char_length(title) between 1 and 80
                 and title = btrim(title)
                 and title !~ '[[:cntrl:]]'
               ),
  description  text check (
                 description is null
                 or (char_length(description) between 1 and 300
                     and description !~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]')
               ),
  -- When set, the list is featured first in rooms wearing this theme.
  theme_id     text check (theme_id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  published    boolean not null default false,
  position     integer not null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index song_lists_household_order_idx on public.song_lists (household_id, position, id);

create trigger song_lists_touch before update on public.song_lists
  for each row execute function private.touch_updated_at();

create table public.song_list_items (
  list_id  uuid not null references public.song_lists (id) on delete cascade,
  video_id text not null references public.catalogue_videos (video_id)
           on update cascade on delete cascade,
  position integer not null,
  added_at timestamptz not null default now(),
  primary key (list_id, video_id)
);

create index song_list_items_order_idx on public.song_list_items (list_id, position, video_id);
-- For the cascade from catalogue_videos.
create index song_list_items_video_idx on public.song_list_items (video_id);

-- Supabase's default privileges granted everything to the API roles: take it
-- back. Clients get nothing; service_role (admin pages) gets full access.
revoke all on table public.song_lists, public.song_list_items from public, anon, authenticated;
grant select, insert, update, delete on table public.song_lists, public.song_list_items to service_role;

alter table public.song_lists      enable row level security;
alter table public.song_list_items enable row level security;
-- No policies: no rows for any client role.

-- ===========================================================================
-- 2. Removing a guest: schema, membership helpers, RLS
-- ===========================================================================
alter table public.participants add column removed_at timestamptz;
-- Only guests can be removed (hosts and the tv cannot).
alter table public.participants
  add constraint participants_removed_is_guest check (removed_at is null or role = 'guest');

-- RLS helper (as in 0004): removed devices are no longer members.
create or replace function private.my_room_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select p.room_id
  from public.participants p
  where p.user_id = (select auth.uid()) and p.removed_at is null;
$$;

-- A device always sees its own participant rows, so a removed device's
-- Realtime subscription hears the change that removed it (and nothing else
-- about the room: rooms and queue_items still go by my_room_ids).
drop policy participants_select_joined on public.participants;
create policy participants_select_joined on public.participants
  for select to authenticated
  using (room_id in (select private.my_room_ids()) or user_id = (select auth.uid()));

-- (As in 0005, plus removed_at is null.)
create or replace function private.in_live_room(p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_uid is not null and exists (
    select 1
    from public.participants p
    join public.rooms r on r.id = p.room_id
    where p.user_id = p_uid
      and p.removed_at is null
      and private.room_is_live(r.status, r.last_activity_at)
  );
$$;

-- Has the host removed this device from this room?
create or replace function private.is_removed(p_room uuid, p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.participants p
    where p.room_id = p_room and p.user_id = p_uid and p.removed_at is not null
  );
$$;

-- (As in 0005; removed people no longer take a place.)
create or replace function private.room_full_for(p_room uuid, p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select not exists (select 1 from public.participants p where p.room_id = p_room and p.user_id = p_uid)
     and (select count(*) from public.participants p
           where p.room_id = p_room and p.removed_at is null) >= 50;
$$;

-- (As in 0005, plus 'removed' after 'not_joined'.) Check order: room_not_found,
-- not_joined, removed, room_ended, not_allowed.
create or replace function private.enter_room(
  p_room uuid,
  p_roles text[],
  p_allow_ended boolean default false
)
returns public.participants
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid  uuid := auth.uid();
  v_room public.rooms;
  v_me   public.participants;
begin
  select r.* into v_room from public.rooms r where r.id = p_room for update;
  if not found then
    raise exception 'room_not_found';
  end if;
  if v_uid is null then
    raise exception 'not_joined';
  end if;
  select p.* into v_me from public.participants p
  where p.room_id = p_room and p.user_id = v_uid;
  if not found then
    raise exception 'not_joined';
  end if;
  if v_me.removed_at is not null then
    raise exception 'removed';
  end if;
  if not private.room_is_live(v_room.status, v_room.last_activity_at) and not p_allow_ended then
    raise exception 'room_ended';
  end if;
  if not (v_me.role = any (p_roles)) then
    raise exception 'not_allowed';
  end if;
  if v_room.status <> 'ended' then
    perform private.touch_room(p_room);
  end if;
  return v_me;
end;
$$;

-- The one "member of a live room" rule, for the server routes (service_role,
-- which has no auth.uid()): the YouTube search and link routes call this
-- instead of querying participants themselves, so a removed guest cannot keep
-- spending quota. Same helper as search_catalogue and get_songs.
create or replace function public.is_live_participant(p_user uuid)
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  select private.in_live_room(p_user);
$$;

revoke all on function private.my_room_ids() from public;
grant execute on function private.my_room_ids() to authenticated;
revoke all on function private.in_live_room(uuid) from public;
grant execute on function private.in_live_room(uuid) to service_role;
revoke all on function public.is_live_participant(uuid) from public, anon, authenticated;
grant execute on function public.is_live_participant(uuid) to service_role;
revoke all on function private.is_removed(uuid, uuid) from public;
revoke all on function private.room_full_for(uuid, uuid) from public;
revoke all on function private.enter_room(uuid, text[], boolean) from public;

-- ---------------------------------------------------------------------------
-- Joining: a removed device is refused with 'removed' (as in 0005 otherwise).
-- Checked right after the code resolves, before the host key: it is not a
-- miss, and a removed device learns nothing it did not know.
-- ---------------------------------------------------------------------------
create or replace function public.join_room(
  p_code text,
  p_display_name text,
  p_avatar text,
  p_colour text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid     uuid := auth.uid();
  v_room_id uuid;
  v_miss    text;
  v_problem text;
  v_me      public.participants;
begin
  if v_uid is null then
    return private.refusal('not_allowed');
  end if;
  perform private.lock_code_attempts(v_uid);
  if private.too_many_code_misses(v_uid) then
    return private.refusal('too_many_attempts');
  end if;

  select r.room_id, r.miss into v_room_id, v_miss from private.resolve_code(p_code) r;
  if v_miss is not null then
    perform private.record_code_miss(v_uid, 'code');
    return private.refusal(v_miss);
  end if;
  if private.is_removed(v_room_id, v_uid) then
    return private.refusal('removed');
  end if;

  v_problem := private.profile_error(p_display_name, p_avatar, p_colour);
  if v_problem is not null then
    return private.refusal(v_problem);
  end if;
  if private.room_full_for(v_room_id, v_uid) then
    return private.refusal('room_full');
  end if;

  insert into public.participants as p (room_id, user_id, display_name, avatar, colour, role)
  values (v_room_id, v_uid, private.clean_name(p_display_name), p_avatar, p_colour, 'guest')
  on conflict (room_id, user_id) do update
    set display_name = excluded.display_name,
        avatar       = excluded.avatar,
        colour       = excluded.colour
  returning p.* into v_me;
  perform private.touch_room(v_room_id);
  return jsonb_build_object('ok', true, 'participant', private.participant_json(v_me));
end;
$$;

create or replace function public.claim_host(
  p_code text,
  p_host_key text,
  p_display_name text,
  p_avatar text,
  p_colour text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid     uuid := auth.uid();
  v_room_id uuid;
  v_miss    text;
  v_problem text;
  v_me      public.participants;
begin
  if v_uid is null then
    return private.refusal('not_allowed');
  end if;
  perform private.lock_code_attempts(v_uid);
  if private.too_many_code_misses(v_uid) then
    return private.refusal('too_many_attempts');
  end if;

  select r.room_id, r.miss into v_room_id, v_miss from private.resolve_code(p_code) r;
  if v_miss is not null then
    perform private.record_code_miss(v_uid, 'code');
    return private.refusal(v_miss);
  end if;
  if private.is_removed(v_room_id, v_uid) then
    return private.refusal('removed');
  end if;
  if not private.host_key_matches(v_room_id, p_host_key) then
    perform private.record_code_miss(v_uid, 'host_key');
    return private.refusal('bad_host_key');
  end if;

  v_problem := private.profile_error(p_display_name, p_avatar, p_colour);
  if v_problem is not null then
    return private.refusal(v_problem);
  end if;
  if private.room_full_for(v_room_id, v_uid) then
    return private.refusal('room_full');
  end if;

  insert into public.participants as p (room_id, user_id, display_name, avatar, colour, role)
  values (v_room_id, v_uid, private.clean_name(p_display_name), p_avatar, p_colour, 'host')
  on conflict (room_id, user_id) do update
    set display_name = excluded.display_name,
        avatar       = excluded.avatar,
        colour       = excluded.colour,
        role         = case when p.role = 'tv' then 'tv' else 'host' end
  returning p.* into v_me;
  perform private.touch_room(v_room_id);
  return jsonb_build_object('ok', true, 'participant', private.participant_json(v_me));
end;
$$;

create or replace function public.claim_tv(p_code text, p_host_key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid     uuid := auth.uid();
  v_room_id uuid;
  v_miss    text;
  v_me      public.participants;
begin
  if v_uid is null then
    return private.refusal('not_allowed');
  end if;
  perform private.lock_code_attempts(v_uid);
  if private.too_many_code_misses(v_uid) then
    return private.refusal('too_many_attempts');
  end if;

  select r.room_id, r.miss into v_room_id, v_miss from private.resolve_code(p_code) r;
  if v_miss is not null then
    perform private.record_code_miss(v_uid, 'code');
    return private.refusal(v_miss);
  end if;
  if private.is_removed(v_room_id, v_uid) then
    return private.refusal('removed');
  end if;
  if not private.host_key_matches(v_room_id, p_host_key) then
    perform private.record_code_miss(v_uid, 'host_key');
    return private.refusal('bad_host_key');
  end if;
  if private.room_full_for(v_room_id, v_uid) then
    return private.refusal('room_full');
  end if;

  update public.participants
     set role = 'guest'
   where room_id = v_room_id and role = 'tv' and user_id <> v_uid;

  insert into public.participants as p (room_id, user_id, display_name, avatar, colour, role)
  values (v_room_id, v_uid, 'TV', 'tv', '#ffffff', 'tv')
  on conflict (room_id, user_id) do update set role = 'tv'
  returning p.* into v_me;
  perform private.touch_room(v_room_id);
  return jsonb_build_object('ok', true, 'participant', private.participant_json(v_me));
end;
$$;

-- (As in 0005.) Raises 'removed' when the room it settles on removed this
-- device; it still never raises otherwise.
create or replace function public.get_membership(p_code text)
returns setof public.participants
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid  uuid := auth.uid();
  v_code text := private.normalise_code(p_code);
  v_live uuid;
  v_me   public.participants;
begin
  if v_uid is null or v_code !~ '^[ABCDEFGHJKMNPQRSTUVWXYZ]{4}$' then
    return;
  end if;
  select r.id into v_live from public.rooms r
  where r.code = v_code and private.room_is_live(r.status, r.last_activity_at);
  if v_live is not null then
    select p.* into v_me from public.participants p where p.room_id = v_live and p.user_id = v_uid;
  else
    select p.* into v_me
    from public.participants p
    join public.rooms r on r.id = p.room_id
    where r.code = v_code and p.user_id = v_uid
    order by r.created_at desc
    limit 1;
  end if;
  if v_me.id is null then
    return;
  end if;
  if v_me.removed_at is not null then
    raise exception 'removed';
  end if;
  return next v_me;
end;
$$;

-- (As in 0005.) A removed device gets 'removed'; removed people are left out
-- of participants.
create or replace function public.room_snapshot(p_room_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid  uuid := auth.uid();
  v_room public.rooms;
  v_me   public.participants;
  v_live boolean;
begin
  select r.* into v_room from public.rooms r where r.id = p_room_id;
  if not found then
    raise exception 'room_not_found';
  end if;
  select p.* into v_me from public.participants p
  where p.room_id = p_room_id and p.user_id = v_uid;
  if v_uid is null or not found then
    raise exception 'not_joined';
  end if;
  if v_me.removed_at is not null then
    raise exception 'removed';
  end if;
  v_live := private.room_is_live(v_room.status, v_room.last_activity_at);

  return (
    with people as (
      select p.*, private.participant_json(p) as j
      from public.participants p
      where p.room_id = p_room_id and p.removed_at is null
    ),
    items as (
      select q.*, jsonb_build_object(
        'id', q.id, 'roomId', q.room_id,
        'song', jsonb_build_object(
          'videoId', v.video_id, 'song', v.song, 'artist', v.artist,
          'versionTags', to_jsonb(v.version_tags), 'rawTitle', v.raw_title,
          'channelId', v.channel_id, 'channelTitle', c.title,
          'durationSeconds', v.duration_seconds, 'language', v.language,
          'thumbnailUrl', v.thumbnail_url, 'source', v.source,
          'starredChannel', v.channel_starred
        ),
        'participantId', q.participant_id, 'singerName', q.singer_name,
        'position', q.position, 'status', q.status, 'createdAt', q.created_at,
        'startedAt', q.started_at
      ) as j
      from public.queue_items q
      join public.catalogue_videos v on v.video_id = q.video_id
      left join public.channels c on c.channel_id = v.channel_id
      where q.room_id = p_room_id and q.status <> 'removed'
    ),
    recent as (
      select i.j, i.ended_at, i.updated_at, i.id
      from items i
      where i.status in ('done', 'skipped', 'failed')
      order by coalesce(i.ended_at, i.updated_at) desc, i.id
      limit 100
    )
    select jsonb_build_object(
      'room', jsonb_build_object(
        'id', v_room.id, 'code', v_room.code, 'themeId', v_room.theme_id,
        'status', case when v_live then v_room.status else 'ended' end,
        'locked', v_room.locked,
        'currentItemId', case when v_live then v_room.current_item_id end,
        'playback', case when v_live then v_room.playback else 'idle' end,
        'restartNonce', v_room.restart_nonce
      ),
      'me', (select j from people where id = v_me.id),
      'participants', coalesce(
        (select jsonb_agg(j order by joined_at, id) from people), '[]'::jsonb),
      'queue', coalesce(
        (select jsonb_agg(j order by (status = 'playing') desc, position, created_at, id)
           from items where status in ('playing', 'queued')), '[]'::jsonb),
      'history', coalesce(
        (select jsonb_agg(j order by coalesce(ended_at, updated_at) desc, id) from recent),
        '[]'::jsonb)
    )
  );
end;
$$;

-- Host and tv: remove a guest. Their waiting songs become 'removed' (a song
-- of theirs that is playing is left alone; skip it if wanted), and the device
-- cannot rejoin this room. Unknown or already-removed participant: no-op (two
-- hosts tapping at once). The tv and hosts cannot be removed (not_allowed).
create or replace function public.remove_participant(p_room_id uuid, p_participant_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_target public.participants;
begin
  perform private.enter_room(p_room_id, array['tv', 'host']);
  select p.* into v_target from public.participants p
  where p.id = p_participant_id and p.room_id = p_room_id
  for update;
  if not found or v_target.removed_at is not null then
    return;
  end if;
  if v_target.role <> 'guest' then
    raise exception 'not_allowed' using detail = 'only guests can be removed';
  end if;

  update public.queue_items
     set status = 'removed', ended_at = now()
   where room_id = p_room_id and participant_id = v_target.id and status = 'queued';
  update public.participants set removed_at = now() where id = v_target.id;
end;
$$;

-- ===========================================================================
-- 3. add_to_queue for a named singer
-- ===========================================================================
drop index public.queue_items_no_duplicate_waiting_key;
create unique index queue_items_no_duplicate_waiting_key
  on public.queue_items (room_id, participant_id, video_id, lower(singer_name))
  where status = 'queued';

drop function public.add_to_queue(uuid, text);

-- (As in 0009, plus p_singer_name.) p_singer_name: host and tv only (a guest
-- passing one, even their own name, gets not_allowed); trimmed, spaces
-- collapsed, 1-30 characters, no control characters (invalid_name). Null:
-- the caller's display name, as before.
create function public.add_to_queue(
  p_room_id uuid,
  p_video_id text,
  p_singer_name text default null
)
returns public.queue_items
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me         public.participants;
  v_room       public.rooms;
  v_video      text := btrim(left(coalesce(p_video_id, ''), 64));
  v_singer     text;
  v_embeddable boolean;
  v_hidden     boolean;
  v_position   numeric;
  v_item       public.queue_items;
begin
  v_me := private.enter_room(p_room_id, array['tv', 'host', 'guest']);
  select r.* into v_room from public.rooms r where r.id = p_room_id;

  if p_singer_name is null then
    v_singer := v_me.display_name;
  else
    if v_me.role = 'guest' then
      raise exception 'not_allowed' using detail = 'only the host can queue for someone else';
    end if;
    v_singer := private.clean_name(p_singer_name);
    if char_length(v_singer) not between 1 and 30 or v_singer ~ '[[:cntrl:]]' then
      raise exception 'invalid_name';
    end if;
  end if;

  if v_room.locked and v_me.role = 'guest' then
    raise exception 'room_locked';
  end if;

  select v.embeddable, v.hidden into v_embeddable, v_hidden
  from public.catalogue_videos v where v.video_id = v_video;
  if not found or v_hidden then
    raise exception 'song_not_found';
  end if;
  -- Also refused once this room's tv has reported the video failing.
  if not v_embeddable or not private.playable_in_room(v_video, p_room_id) then
    raise exception 'not_embeddable';
  end if;

  -- Same adder, same video, same singer, still waiting.
  if exists (
    select 1 from public.queue_items q
    where q.room_id = p_room_id and q.participant_id = v_me.id
      and q.video_id = v_video and lower(q.singer_name) = lower(v_singer)
      and q.status = 'queued'
  ) then
    raise exception 'already_queued';
  end if;

  if v_me.role = 'guest' and (
    select count(*) from public.queue_items q
    where q.room_id = p_room_id and q.participant_id = v_me.id and q.status = 'queued'
  ) >= 10 then
    raise exception 'queue_full' using detail = '10 waiting songs per guest';
  end if;
  if (
    select count(*) from public.queue_items q
    where q.room_id = p_room_id and q.status = 'queued'
  ) >= 200 then
    raise exception 'queue_full' using detail = '200 waiting songs per room';
  end if;

  select coalesce(floor(max(q.position)), 0) + 1 into v_position
  from public.queue_items q
  where q.room_id = p_room_id and q.status = 'queued';

  insert into public.queue_items (room_id, video_id, participant_id, singer_name, position)
  values (p_room_id, v_video, v_me.id, v_singer, v_position)
  returning * into v_item;
  return v_item;
end;
$$;

-- ===========================================================================
-- 1. Song lists: client reads
-- ===========================================================================

-- The room a list reader is in: p_room_id if the caller is a live member of
-- it, else (p_room_id null) the caller's most recently active live room.
-- Raises not_joined (unknown room, not a member, room ended or idle) or
-- removed.
create or replace function private.list_reader_room(p_room_id uuid)
returns public.rooms
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid  uuid := auth.uid();
  v_room public.rooms;
  v_me   public.participants;
begin
  if v_uid is null then
    raise exception 'not_joined';
  end if;
  if p_room_id is null then
    select r.* into v_room
    from public.participants p
    join public.rooms r on r.id = p.room_id
    where p.user_id = v_uid and p.removed_at is null
      and private.room_is_live(r.status, r.last_activity_at)
    order by r.last_activity_at desc, r.id
    limit 1;
    if not found then
      raise exception 'not_joined' using detail = 'lists are for participants of a live room';
    end if;
    return v_room;
  end if;

  select r.* into v_room from public.rooms r where r.id = p_room_id;
  select p.* into v_me from public.participants p
  where p.room_id = p_room_id and p.user_id = v_uid;
  if v_room.id is null or v_me.id is null then
    raise exception 'not_joined' using detail = 'lists are for participants of a live room';
  end if;
  if v_me.removed_at is not null then
    raise exception 'removed';
  end if;
  if not private.room_is_live(v_room.status, v_room.last_activity_at) then
    raise exception 'not_joined' using detail = 'lists are for participants of a live room';
  end if;
  return v_room;
end;
$$;

revoke all on function private.list_reader_room(uuid) from public;

-- Published lists of the room's household that have at least one playable
-- song (embeddable, not hidden: the songs view's rule; no length filter and
-- pasted songs count, because a curator put them there). The room's theme
-- first, then the curator's order. song_count counts playable songs only.
-- p_room_id null: the caller's most recently active live room.
create or replace function public.get_song_lists(p_room_id uuid default null)
returns table (id uuid, title text, description text, theme_id text, song_count integer)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_room public.rooms := private.list_reader_room(p_room_id);
begin
  return query
    select l.id, l.title, l.description, l.theme_id, n.playable::integer
    from public.song_lists l
    cross join lateral (
      select count(*) as playable
      from public.song_list_items i
      join public.catalogue_videos v on v.video_id = i.video_id
      where i.list_id = l.id and v.embeddable and not v.hidden
    ) n
    where l.household_id = v_room.household_id and l.published and n.playable > 0
    order by coalesce(l.theme_id = v_room.theme_id, false) desc, l.position, l.id
    limit 100;
end;
$$;

-- The playable songs of one published list, in the curator's order; rows
-- shaped exactly like get_songs (the songs view). The caller must be a
-- participant of a live room in the list's household. Unknown, unpublished
-- or a different household's list: no rows.
create or replace function public.get_song_list(p_list_id uuid)
returns setof public.songs
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.in_live_room(auth.uid()) then
    raise exception 'not_joined' using detail = 'lists are for participants of a live room';
  end if;
  return query
    select
      v.video_id, v.song, v.artist, v.version_tags, v.raw_title, v.channel_id,
      c.title, v.duration_seconds, v.language, v.thumbnail_url, v.source,
      v.channel_starred, v.published_at
    from public.song_lists l
    join public.song_list_items i on i.list_id = l.id
    join public.catalogue_videos v on v.video_id = i.video_id
    left join public.channels c on c.channel_id = v.channel_id
    where l.id = p_list_id and l.published
      and v.embeddable and not v.hidden
      and exists (
        select 1
        from public.participants p
        join public.rooms r on r.id = p.room_id
        where p.user_id = auth.uid() and p.removed_at is null
          and r.household_id = l.household_id
          and private.room_is_live(r.status, r.last_activity_at)
      )
    order by i.position, i.video_id
    limit 500;
end;
$$;

-- ===========================================================================
-- 1. Song lists: admin (service_role only; security invoker, like 0009's)
-- Errors: 'invalid_edit' (with a detail) for bad input, 'list_not_found'.
-- ===========================================================================

-- The list fields the admin functions return (song_count: every item;
-- playable_count: embeddable and not hidden).
create or replace function private.admin_song_list_json(p_list public.song_lists)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_list.id, 'title', p_list.title, 'description', p_list.description,
    'theme_id', p_list.theme_id, 'published', p_list.published, 'position', p_list.position,
    'song_count', (select count(*)::integer from public.song_list_items i where i.list_id = p_list.id),
    'playable_count', (
      select count(*)::integer
      from public.song_list_items i
      join public.catalogue_videos v on v.video_id = i.video_id
      where i.list_id = p_list.id and v.embeddable and not v.hidden),
    'updated_at', p_list.updated_at
  );
$$;

revoke all on function private.admin_song_list_json(public.song_lists) from public;
grant execute on function private.admin_song_list_json(public.song_lists) to service_role;

-- Every list, in the curator's order.
create or replace function public.admin_list_song_lists()
returns table (
  id             uuid,
  title          text,
  description    text,
  theme_id       text,
  published      boolean,
  "position"     integer,
  song_count     integer,
  playable_count integer,
  updated_at     timestamptz
)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    l.id, l.title, l.description, l.theme_id, l.published, l.position,
    (select count(*)::integer from public.song_list_items i where i.list_id = l.id),
    (select count(*)::integer
       from public.song_list_items i
       join public.catalogue_videos v on v.video_id = i.video_id
      where i.list_id = l.id and v.embeddable and not v.hidden),
    l.updated_at
  from public.song_lists l
  order by l.position, l.id;
$$;

-- Create (p_id null: appended last) or update a list; returns its id.
-- title: trimmed, spaces collapsed, 1-80 characters. description: trimmed,
-- empty means none, at most 300. theme_id: null or empty means none.
-- p_published null: false on create, unchanged on update.
create or replace function public.admin_upsert_song_list(
  p_id          uuid,
  p_title       text,
  p_description text,
  p_theme_id    text,
  p_published   boolean
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_title text := btrim(regexp_replace(left(coalesce(p_title, ''), 400), '\s+', ' ', 'g'));
  v_desc  text := nullif(btrim(coalesce(p_description, '')), '');
  v_theme text := nullif(btrim(coalesce(p_theme_id, '')), '');
  v_id    uuid;
begin
  if char_length(v_title) not between 1 and 80 or v_title ~ '[[:cntrl:]]' then
    raise exception 'invalid_edit' using detail = 'title must be 1 to 80 characters';
  end if;
  if char_length(v_desc) > 300 or v_desc ~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]' then
    raise exception 'invalid_edit' using detail = 'description must be at most 300 characters';
  end if;
  if v_theme !~ '^[a-z0-9][a-z0-9-]{0,39}$' then
    raise exception 'invalid_edit' using detail = 'theme_id must match ^[a-z0-9][a-z0-9-]{0,39}$';
  end if;

  if p_id is null then
    -- One writer at a time picks "last".
    perform pg_advisory_xact_lock(hashtextextended('encore.song_lists.order', 0));
    insert into public.song_lists (title, description, theme_id, published, position)
    values (v_title, v_desc, v_theme, coalesce(p_published, false),
            (select coalesce(max(l.position), 0) + 1 from public.song_lists l))
    returning id into v_id;
    return v_id;
  end if;

  update public.song_lists l
     set title = v_title, description = v_desc, theme_id = v_theme,
         published = coalesce(p_published, l.published)
   where l.id = p_id
  returning l.id into v_id;
  if v_id is null then
    raise exception 'list_not_found';
  end if;
  return v_id;
end;
$$;

-- Deletes a list and its items. Unknown id: no-op.
create or replace function public.admin_delete_song_list(p_id uuid)
returns void
language sql
security invoker
set search_path = ''
as $$
  delete from public.song_lists where id = p_id;
$$;

-- The full order of lists: positions follow p_ids. Unknown ids are ignored;
-- lists missing from p_ids keep their relative order after the listed ones.
create or replace function public.admin_reorder_song_lists(p_ids uuid[])
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if cardinality(p_ids) > 1000 then
    raise exception 'invalid_edit' using detail = 'at most 1000 list ids';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('encore.song_lists.order', 0));
  update public.song_lists l
     set position = o.rn
    from (
      select l2.id, row_number() over (order by w.ord nulls last, l2.position, l2.id)::integer as rn
      from public.song_lists l2
      left join (
        select u.id, min(u.ord) as ord
        from unnest(coalesce(p_ids, '{}')) with ordinality as u(id, ord)
        group by u.id
      ) w on w.id = l2.id
    ) o
   where l.id = o.id and l.position is distinct from o.rn;
end;
$$;

-- One list with its items (every item, playable or not), in order:
-- {"list": {...as admin_list_song_lists}, "items": [{video_id, position, song,
-- artist, raw_title, channel_title, duration_seconds, thumbnail_url, playable}]}
create or replace function public.admin_get_song_list(p_id uuid)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_list public.song_lists;
begin
  select l.* into v_list from public.song_lists l where l.id = p_id;
  if not found then
    raise exception 'list_not_found';
  end if;
  return jsonb_build_object(
    'list', private.admin_song_list_json(v_list),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
          'video_id', v.video_id, 'position', i.position, 'song', v.song,
          'artist', v.artist, 'raw_title', v.raw_title, 'channel_title', c.title,
          'duration_seconds', v.duration_seconds, 'thumbnail_url', v.thumbnail_url,
          'playable', v.embeddable and not v.hidden
        ) order by i.position, i.video_id)
      from public.song_list_items i
      join public.catalogue_videos v on v.video_id = i.video_id
      left join public.channels c on c.channel_id = v.channel_id
      where i.list_id = p_id
    ), '[]'::jsonb)
  );
end;
$$;

-- Appends videos in the order given; returns how many were added. Videos
-- already in the list, unknown ids and repeats are skipped. At most 1,000 ids
-- per call and 500 songs per list: a call that would go over adds nothing.
create or replace function public.admin_add_to_song_list(p_id uuid, p_video_ids text[])
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_have  integer;
  v_start integer;
  v_count integer;
begin
  if cardinality(p_video_ids) > 1000 then
    raise exception 'invalid_edit' using detail = 'at most 1000 video ids';
  end if;
  perform 1 from public.song_lists l where l.id = p_id for update;
  if not found then
    raise exception 'list_not_found';
  end if;
  select count(*)::integer, coalesce(max(i.position), 0) into v_have, v_start
  from public.song_list_items i where i.list_id = p_id;

  insert into public.song_list_items (list_id, video_id, position)
  select p_id, n.id, v_start + (row_number() over (order by n.ord))::integer
  from (
    select w.id, w.ord
    from (
      select u.id, min(u.ord) as ord
      from unnest(coalesce(p_video_ids, '{}')) with ordinality as u(id, ord)
      group by u.id
    ) w
    join public.catalogue_videos v on v.video_id = w.id
    where not exists (
      select 1 from public.song_list_items i where i.list_id = p_id and i.video_id = w.id
    )
  ) n;
  get diagnostics v_count = row_count;

  -- The raise rolls the insert back: a call that would go over adds nothing.
  if v_have + v_count > 500 then
    raise exception 'invalid_edit' using detail = 'at most 500 songs per list';
  end if;
  if v_count > 0 then
    update public.song_lists set updated_at = now() where id = p_id;
  end if;
  return v_count;
end;
$$;

-- Removes videos from a list; returns how many were removed.
create or replace function public.admin_remove_from_song_list(p_id uuid, p_video_ids text[])
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_count integer;
begin
  perform 1 from public.song_lists l where l.id = p_id for update;
  if not found then
    raise exception 'list_not_found';
  end if;
  delete from public.song_list_items i
   where i.list_id = p_id and i.video_id = any (coalesce(p_video_ids, '{}'));
  get diagnostics v_count = row_count;
  if v_count > 0 then
    update public.song_lists set updated_at = now() where id = p_id;
  end if;
  return v_count;
end;
$$;

-- The full order of one list's songs: positions follow p_video_ids (1..n).
-- Ids not in the list are ignored; items missing from p_video_ids keep their
-- relative order after the listed ones.
create or replace function public.admin_reorder_song_list(p_id uuid, p_video_ids text[])
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if cardinality(p_video_ids) > 1000 then
    raise exception 'invalid_edit' using detail = 'at most 1000 video ids';
  end if;
  perform 1 from public.song_lists l where l.id = p_id for update;
  if not found then
    raise exception 'list_not_found';
  end if;
  update public.song_list_items i
     set position = o.rn
    from (
      select i2.video_id,
             row_number() over (order by w.ord nulls last, i2.position, i2.video_id)::integer as rn
      from public.song_list_items i2
      left join (
        select u.id, min(u.ord) as ord
        from unnest(coalesce(p_video_ids, '{}')) with ordinality as u(id, ord)
        group by u.id
      ) w on w.id = i2.video_id
      where i2.list_id = p_id
    ) o
   where i.list_id = p_id and i.video_id = o.video_id and i.position is distinct from o.rn;
  update public.song_lists set updated_at = now() where id = p_id;
end;
$$;

-- ===========================================================================
-- Execute privileges. Supabase's default privileges grant EXECUTE on new
-- public functions to anon and authenticated, so revoke, then grant.
-- (join_room, claim_host, claim_tv, get_membership and room_snapshot were
-- replaced in place and keep 0005's grants.)
-- ===========================================================================
revoke all on function public.add_to_queue(uuid, text, text) from public, anon, authenticated;
revoke all on function public.remove_participant(uuid, uuid) from public, anon, authenticated;
revoke all on function public.get_song_lists(uuid) from public, anon, authenticated;
revoke all on function public.get_song_list(uuid) from public, anon, authenticated;
grant execute on function public.add_to_queue(uuid, text, text) to authenticated;
grant execute on function public.remove_participant(uuid, uuid) to authenticated;
grant execute on function public.get_song_lists(uuid) to authenticated;
grant execute on function public.get_song_list(uuid) to authenticated;

revoke all on function public.admin_list_song_lists() from public, anon, authenticated;
revoke all on function public.admin_upsert_song_list(uuid, text, text, text, boolean) from public, anon, authenticated;
revoke all on function public.admin_delete_song_list(uuid) from public, anon, authenticated;
revoke all on function public.admin_reorder_song_lists(uuid[]) from public, anon, authenticated;
revoke all on function public.admin_get_song_list(uuid) from public, anon, authenticated;
revoke all on function public.admin_add_to_song_list(uuid, text[]) from public, anon, authenticated;
revoke all on function public.admin_remove_from_song_list(uuid, text[]) from public, anon, authenticated;
revoke all on function public.admin_reorder_song_list(uuid, text[]) from public, anon, authenticated;
grant execute on function public.admin_list_song_lists() to service_role;
grant execute on function public.admin_upsert_song_list(uuid, text, text, text, boolean) to service_role;
grant execute on function public.admin_delete_song_list(uuid) to service_role;
grant execute on function public.admin_reorder_song_lists(uuid[]) to service_role;
grant execute on function public.admin_get_song_list(uuid) to service_role;
grant execute on function public.admin_add_to_song_list(uuid, text[]) to service_role;
grant execute on function public.admin_remove_from_song_list(uuid, text[]) to service_role;
grant execute on function public.admin_reorder_song_list(uuid, text[]) to service_role;
