-- Down for 0015: restores 0014's add_to_queue, remove_queue_item, rate_song,
-- room_snapshot, send_reaction, join_room, profile_error, remove_participant,
-- claim_host and claim_tv; drops rotate_host_key, demote_host,
-- admin_sweep_idle_rooms and the name helpers.
--
-- Refuses to run (raises, changing nothing) while 0015's data exists: per-song
-- reaction counts, songs queued for a participant, songs stamped special, or
-- videos the rolling re-check has seen missing once. To discard that data on
-- purpose, run it in a session with
--     set encore.down_discards_data = 'yes';
--
-- DATA, stated plainly (with that setting):
--   * Every per-song reaction count (queue_item_reactions) is DELETED.
--   * queue_items.singer_participant_id and queue_items.special are dropped:
--     who a host queued a song "for", and which songs were the carol, the
--     everyone song or the midnight song, are forgotten (singer names stay).
--   * catalogue_videos.recheck_missing_since and rooms.host_key_rotated_at are
--     dropped. Rotated host keys stay rotated; demoted hosts stay guests.
-- Development use; anywhere real, take a backup and get the owner's go-ahead first.

set search_path = public, extensions;
set local lock_timeout = '5s';

do $$
declare
  v_counts bigint;
  v_links  bigint;
  v_special bigint;
  v_missing bigint;
begin
  select count(*) into v_counts from public.queue_item_reactions;
  select count(*) into v_links from public.queue_items where singer_participant_id is not null;
  select count(*) into v_special from public.queue_items where special is not null;
  select count(*) into v_missing from public.catalogue_videos where recheck_missing_since is not null;
  if v_counts + v_links + v_special + v_missing > 0
     and coalesce(current_setting('encore.down_discards_data', true), '') <> 'yes' then
    raise exception '0015 data would be lost: % reaction counts, % songs queued for a participant, % special songs, % videos seen missing once (set encore.down_discards_data = ''yes'' to discard them)',
      v_counts, v_links, v_special, v_missing;
  end if;
end;
$$;

drop function if exists public.admin_sweep_idle_rooms(integer);
drop function if exists public.demote_host(uuid, uuid);
drop function if exists public.rotate_host_key(uuid);
drop function if exists private.rotate_key_now(uuid);
drop function if exists private.new_host_key();

drop function if exists public.add_to_queue(uuid, text, text, uuid, text);
CREATE FUNCTION public.add_to_queue(p_room_id uuid, p_video_id text, p_singer_name text DEFAULT NULL::text)
 RETURNS queue_items
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_me         public.participants;
  v_room       public.rooms;
  v_video      text := btrim(left(coalesce(p_video_id, ''), 64));
  v_singer     text;
  v_embeddable boolean;
  v_hidden     boolean;
  v_source     text;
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

  select v.embeddable, v.hidden, v.source into v_embeddable, v_hidden, v_source
  from public.catalogue_videos v where v.video_id = v_video;
  if not found or v_hidden then
    raise exception 'song_not_found';
  end if;
  -- A library song plays only on a trusted screen (migration 14).
  if v_source = 'library' and not private.room_tv_trusted(p_room_id) then
    raise exception 'tv_not_trusted' using detail = 'this room''s screen is not allowed to play library songs';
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
$function$;

revoke all on function public.add_to_queue(uuid, text, text) from public, anon, authenticated;
grant execute on function public.add_to_queue(uuid, text, text) to authenticated;

CREATE OR REPLACE FUNCTION public.remove_queue_item(p_item_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_room_id uuid;
  v_me      public.participants;
  v_item    public.queue_items;
begin
  select q.room_id into v_room_id from public.queue_items q where q.id = p_item_id;
  if not found then
    return;
  end if;
  v_me := private.enter_room(v_room_id, array['tv', 'host', 'guest']);

  select q.* into v_item from public.queue_items q where q.id = p_item_id for update;
  if v_item.status = 'removed' then
    return;
  end if;
  if v_item.status <> 'queued' then
    raise exception 'not_allowed' using detail = 'only waiting songs can be removed';
  end if;
  if v_me.role = 'guest' and v_item.participant_id <> v_me.id then
    raise exception 'not_allowed';
  end if;

  update public.queue_items set status = 'removed', ended_at = now() where id = p_item_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.rate_song(p_item_id uuid, p_score integer)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  c_burst   constant integer  := 3;
  c_window  constant interval := interval '3 seconds';
  c_room    constant integer  := 10; -- broadcasts per room per 2 seconds
  v_room_id uuid;
  v_me      public.participants;
  v_item    public.queue_items;
  v_old     smallint;
  v_sent    integer := 0;
begin
  if p_score is null or p_score not between 1 and 5 then
    raise exception 'unknown' using detail = 'score must be 1 to 5';
  end if;
  select q.room_id into v_room_id from public.queue_items q where q.id = p_item_id;
  if not found then
    raise exception 'not_joined';
  end if;

  -- A cheap filter before any lock: removed devices and strangers stop here.
  perform private.live_member(v_room_id);
  -- Room first (see the header): advance_queue and skip_song hold it FOR
  -- UPDATE while they move the queue on, so the window is read settled.
  perform 1 from public.rooms r where r.id = v_room_id for share;
  v_me := private.live_member(v_room_id);
  if v_me.role = 'tv' then
    raise exception 'rating_closed' using detail = 'the tv does not rate';
  end if;

  select q.* into v_item from public.queue_items q where q.id = p_item_id for no key update;
  if v_item.participant_id = v_me.id then
    raise exception 'rating_closed' using detail = 'your own song';
  end if;
  if not private.rating_open(v_item) then
    raise exception 'rating_closed';
  end if;

  select s.score into v_old from public.song_ratings s
  where s.item_id = p_item_id and s.participant_id = v_me.id;
  if v_old = p_score then
    return; -- nothing changes: no write, so no event for every screen
  end if;

  -- A room's changes are counted one at a time (after the item lock: the
  -- lock order stays room, item). A participant belongs to one room, so
  -- this serialises its changes across items too.
  perform pg_advisory_xact_lock(hashtextextended('encore.ratings:' || v_room_id::text, 0));
  delete from public.rating_events e
   where e.participant_id = v_me.id and e.at <= now() - c_window;
  if (select count(*) from public.rating_events e where e.participant_id = v_me.id) >= c_burst then
    raise exception 'too_fast';
  end if;

  insert into public.song_ratings as s (item_id, participant_id, score)
  values (p_item_id, v_me.id, p_score)
  on conflict (item_id, participant_id) do update set score = excluded.score;

  -- Broadcast only under the room's ceiling, and only when what screens show
  -- changes. Otherwise the stored vote waits for the next snapshot.
  if (
    select count(*) from (
      select 1 from public.rating_events e
      where e.room_id = v_room_id and e.broadcast and e.at > now() - interval '2 seconds'
      limit c_room
    ) recent
  ) < c_room then
    update public.queue_items q
       set crowd_score = a.mean, rating_count = a.n
      from (
        select round(avg(s.score), 1) as mean, count(*)::integer as n
        from public.song_ratings s where s.item_id = p_item_id
      ) a
     where q.id = p_item_id
       and (q.rating_count is distinct from a.n or q.crowd_score is distinct from a.mean);
    get diagnostics v_sent = row_count;
  end if;
  insert into public.rating_events (room_id, participant_id, broadcast)
  values (v_room_id, v_me.id, v_sent > 0);
end;
$function$;

CREATE OR REPLACE FUNCTION public.room_snapshot(p_room_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
        'startedAt', q.started_at,
        'crowdScore', agg.mean, 'ratingCount', agg.n,
        'myRating', mine.score
      ) as j
      from public.queue_items q
      join public.catalogue_videos v on v.video_id = q.video_id
      left join public.channels c on c.channel_id = v.channel_id
      left join public.song_ratings mine on mine.item_id = q.id and mine.participant_id = v_me.id
      -- From song_ratings, not the queue_items cache (see the header): one
      -- lookup per item on song_ratings' primary key (item_id, participant_id).
      cross join lateral (
        select round(avg(s.score), 1) as mean, count(*)::integer as n
        from public.song_ratings s where s.item_id = q.id
      ) agg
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
$function$;

CREATE OR REPLACE FUNCTION public.send_reaction(p_room_id uuid, p_emoji text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  c_burst  constant integer  := 4;
  c_window constant interval := interval '2 seconds';
  c_room   constant integer  := 20; -- per room per second

  c_keep   constant interval := interval '2 minutes';
  v_me     public.participants;
  v_room   public.rooms;
begin
  if p_emoji is null or p_emoji not in ('👏', '🔥', '😍', '😂', '🎉', '🙌') then
    raise exception 'unknown' using detail = 'emoji must be one of the reaction set';
  end if;
  v_me := private.live_member(p_room_id);
  select r.* into v_room from public.rooms r where r.id = p_room_id;
  if v_room.status <> 'open' then
    raise exception 'not_allowed' using detail = 'open the room first';
  end if;

  -- A room's taps are counted one at a time, so parallel taps cannot slip
  -- past either limit. (Taken after the membership checks: strangers never
  -- get to the lock. Held for one insert and a bounded delete.)
  perform pg_advisory_xact_lock(hashtextextended('encore.reactions:' || p_room_id::text, 0));
  if (
    select count(*) from (
      select 1 from public.reactions x
      where x.participant_id = v_me.id and x.created_at > now() - c_window
      limit c_burst
    ) recent
  ) >= c_burst then
    raise exception 'too_fast';
  end if;
  if (
    select count(*) from (
      select 1 from public.reactions x
      where x.room_id = p_room_id and x.created_at > now() - interval '1 second'
      limit c_room
    ) recent
  ) >= c_room then
    raise exception 'too_fast' using detail = 'the room is reacting too fast';
  end if;

  insert into public.reactions (room_id, participant_id, item_id, emoji)
  values (p_room_id, v_me.id, v_room.current_item_id, p_emoji);

  -- Retention, a bounded batch per call; rows another call is deleting are skipped.
  delete from public.reactions x
   where x.id in (
     select y.id from public.reactions y
     where y.created_at < now() - c_keep
     order by y.created_at
     limit 200
     for update skip locked
   );
end;
$function$;

CREATE OR REPLACE FUNCTION public.join_room(p_code text, p_display_name text, p_avatar text, p_colour text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$;

CREATE OR REPLACE FUNCTION private.profile_error(p_display_name text, p_avatar text, p_colour text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select case
    when char_length(private.clean_name(p_display_name)) not between 1 and 30
      or private.clean_name(p_display_name) ~ '[[:cntrl:]]' then 'invalid_name'
    when p_avatar is null or p_avatar !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$' then 'invalid_profile'
    when p_colour is null or p_colour !~* '^(#[0-9a-f]{3}|#[0-9a-f]{4}|#[0-9a-f]{6}|#[0-9a-f]{8}|[a-z]{3,20}|(rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([0-9a-z.,%/ +-]{1,48}\))$' then 'invalid_profile'
  end;
$function$;

CREATE OR REPLACE FUNCTION public.remove_participant(p_room_id uuid, p_participant_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_target public.participants;
  v_items  uuid[];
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

  -- Under the room lock (enter_room), so the windows are settled.
  with gone as (
    delete from public.song_ratings s
     using public.queue_items q
     where s.participant_id = v_target.id and q.id = s.item_id and private.rating_open(q)
    returning s.item_id
  )
  select array_agg(distinct g.item_id) into v_items from gone g;
  if v_items is not null then
    update public.queue_items q
       set crowd_score  = (select round(avg(s.score), 1) from public.song_ratings s where s.item_id = q.id),
           rating_count = (select count(*)::integer from public.song_ratings s where s.item_id = q.id)
     where q.id = any (v_items);
  end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.claim_host(p_code text, p_host_key text, p_display_name text, p_avatar text, p_colour text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$;

CREATE OR REPLACE FUNCTION public.claim_tv(p_code text, p_host_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$;

drop function if exists private.name_unfit(text);
drop function if exists private.is_blank_name(text);
drop function if exists private.reserved_name(text);
drop function if exists private.fold_name(text);
drop function if exists private.has_invisible(text);
drop table if exists public.queue_item_reactions;
alter table public.queue_items drop column if exists singer_participant_id,
  drop column if exists special;
alter table public.rooms drop column if exists host_key_rotated_at;
alter table public.catalogue_videos drop column if exists recheck_missing_since;
