-- Down for 0011: drops the song lists (their tables, client RPCs and admin
-- functions), remove_participant and participants.removed_at, and restores
-- the earlier definitions (generated from 0004, 0005 and 0009).
--
-- DATA, stated plainly:
--   * Every curated song list and its items are DELETED (song_lists,
--     song_list_items are dropped). Export them first anywhere real.
--   * Removals are forgotten: participants.removed_at is dropped, so every
--     guest a host removed is a member of that room again (they can read it
--     and rejoin). Their removed songs stay removed.
--   * The old unique index allows one waiting copy of a video per adder. Where
--     a host queued the same video for several singers, the later waiting
--     copies are marked 'removed' (soft, like remove_queue_item) so the index
--     can be rebuilt. The earliest copy stays.
-- Development use; anywhere real, take a backup and get the owner's go-ahead first.

set search_path = public, extensions;

-- Admin and client song list functions, and the tables.
drop function if exists public.admin_reorder_song_list(uuid, text[]);
drop function if exists public.admin_remove_from_song_list(uuid, text[]);
drop function if exists public.admin_add_to_song_list(uuid, text[]);
drop function if exists public.admin_get_song_list(uuid);
drop function if exists public.admin_reorder_song_lists(uuid[]);
drop function if exists public.admin_delete_song_list(uuid);
drop function if exists public.admin_upsert_song_list(uuid, text, text, text, boolean);
drop function if exists public.admin_list_song_lists();
drop function if exists private.admin_song_list_json(public.song_lists);
drop function if exists public.get_song_list(uuid);
drop function if exists public.get_song_lists(uuid);
drop function if exists private.list_reader_room(uuid);
drop table if exists public.song_list_items;
drop table if exists public.song_lists;

-- add_to_queue: back to two arguments and one waiting copy per adder.
drop function if exists public.add_to_queue(uuid, text, text);
update public.queue_items q
   set status = 'removed', ended_at = now()
  from (
    select q2.id,
           row_number() over (partition by q2.room_id, q2.participant_id, q2.video_id
                              order by q2.position, q2.created_at, q2.id) as rn
    from public.queue_items q2
    where q2.status = 'queued'
  ) d
 where q.id = d.id and d.rn > 1;
drop index if exists public.queue_items_no_duplicate_waiting_key;
-- From 0003.
create unique index queue_items_no_duplicate_waiting_key
  on public.queue_items (room_id, participant_id, video_id) where status = 'queued';

-- From 0009.
create or replace function public.add_to_queue(p_room_id uuid, p_video_id text)
returns public.queue_items
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me         public.participants;
  v_room       public.rooms;
  v_video      text := btrim(left(coalesce(p_video_id, ''), 64));
  v_embeddable boolean;
  v_hidden     boolean;
  v_position   numeric;
  v_item       public.queue_items;
begin
  v_me := private.enter_room(p_room_id, array['tv', 'host', 'guest']);
  select r.* into v_room from public.rooms r where r.id = p_room_id;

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

  if exists (
    select 1 from public.queue_items q
    where q.room_id = p_room_id and q.participant_id = v_me.id
      and q.video_id = v_video and q.status = 'queued'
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
  values (p_room_id, v_video, v_me.id, v_me.display_name, v_position)
  returning * into v_item;
  return v_item;
end;
$$;

revoke all on function public.add_to_queue(uuid, text) from public, anon, authenticated;
grant execute on function public.add_to_queue(uuid, text) to authenticated;

-- Removing a guest.
drop function if exists public.remove_participant(uuid, uuid);
-- The server routes fall back to their own participants query when this is
-- missing (src/lib/youtube/supabase-store.ts), which is right once removals
-- are forgotten.
drop function if exists public.is_live_participant(uuid);
revoke execute on function private.in_live_room(uuid) from service_role;

-- From 0004.
drop policy if exists participants_select_joined on public.participants;
create policy participants_select_joined on public.participants
  for select to authenticated
  using (room_id in (select private.my_room_ids()));

-- From 0004.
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

-- From 0005.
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
      and private.room_is_live(r.status, r.last_activity_at)
  );
$$;

-- From 0005.
create or replace function private.room_full_for(p_room uuid, p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select not exists (select 1 from public.participants p where p.room_id = p_room and p.user_id = p_uid)
     and (select count(*) from public.participants p where p.room_id = p_room) >= 50;
$$;

-- From 0005.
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

-- From 0005.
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

-- From 0005.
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

-- From 0005.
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

-- From 0005.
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
begin
  if v_uid is null or v_code !~ '^[ABCDEFGHJKMNPQRSTUVWXYZ]{4}$' then
    return;
  end if;
  select r.id into v_live from public.rooms r
  where r.code = v_code and private.room_is_live(r.status, r.last_activity_at);
  if v_live is not null then
    return query
      select p.* from public.participants p where p.room_id = v_live and p.user_id = v_uid;
    return;
  end if;
  return query
    select p.*
    from public.participants p
    join public.rooms r on r.id = p.room_id
    where r.code = v_code and p.user_id = v_uid
    order by r.created_at desc
    limit 1;
end;
$$;

-- From 0005.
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
  v_live := private.room_is_live(v_room.status, v_room.last_activity_at);

  return (
    with people as (
      select p.*, private.participant_json(p) as j
      from public.participants p
      where p.room_id = p_room_id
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

drop function if exists private.is_removed(uuid, uuid);

alter table public.participants drop constraint if exists participants_removed_is_guest;
alter table public.participants drop column if exists removed_at;

revoke all on function private.my_room_ids() from public;
grant execute on function private.my_room_ids() to authenticated;
revoke all on function private.in_live_room(uuid) from public;
revoke all on function private.room_full_for(uuid, uuid) from public;
revoke all on function private.enter_room(uuid, text[], boolean) from public;
