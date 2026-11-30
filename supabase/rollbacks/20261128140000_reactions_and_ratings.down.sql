-- Down for 0012: drops reactions and ratings (send_reaction, rate_song and
-- their helpers, the reactions, song_ratings and rating_events tables),
-- takes reactions out of supabase_realtime, and restores 0011's
-- room_snapshot and remove_participant.
--
-- Roll back 0013 FIRST: report_song uses private.live_member, which this
-- drops. This file refuses to run while public.report_song exists.
--
-- DATA, stated plainly:
--   * Every crowd score is DELETED: song_ratings is dropped, and
--     queue_items.crowd_score goes back to 0003's unused smallint (all null)
--     and rating_count is dropped.
--   * Reactions are dropped (they are transient: at most 2 minutes' worth),
--     and so is rate_song's limiter (rating_events, seconds of history).
-- Development use; anywhere real, take a backup and get the owner's go-ahead first.

set search_path = public, extensions;
set local lock_timeout = '5s';

do $$
begin
  if to_regprocedure('public.report_song(uuid, text, text, text)') is not null then
    raise exception 'roll back 0013 (song reports) before 0012';
  end if;
end;
$$;

drop function if exists public.rate_song(uuid, integer);
drop function if exists public.send_reaction(uuid, text);
drop function if exists private.rating_open(public.queue_items);
drop function if exists private.live_member(uuid);

do $$
begin
  if exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'reactions'
  ) then
    alter publication supabase_realtime drop table public.reactions;
  end if;
end;
$$;

drop table if exists public.reactions;
drop table if exists public.song_ratings;
drop table if exists public.rating_events;

alter table public.queue_items drop column if exists rating_count;
alter table public.queue_items drop constraint if exists queue_items_crowd_score_check;
alter table public.queue_items alter column crowd_score type smallint using null;
-- From 0003.
alter table public.queue_items
  add constraint queue_items_crowd_score_check check (crowd_score between 0 and 100);

-- From 0011 (keeps its grants).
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

-- From 0011 (keeps its grants).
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
