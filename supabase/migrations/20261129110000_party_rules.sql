-- Encore 0015: party rules the screens asked for.
--
-- 1. add_to_queue returns the item (as before) and takes p_singer_participant_id
--    (a host or the tv queuing "for" someone in the room: that singer may remove
--    the item, can't rate it, and is who "your turn" is for) and p_special
--    ('everyone' | 'closing_carol' | 'midnight', host and tv only). `special` is
--    stamped on the item at insert and is the only thing that makes an item a
--    carol or a midnight song: it is never inferred from a name.
-- 2. room_snapshot items carry finishedAt (ended_at), ratingOpen (for the caller:
--    the rule rate_song enforces, false for the tv and for your own song, as adder
--    or singer), singerParticipantId, special, and for finished items
--    reactionCounts; the room carries hostKeyRotatedAt.
-- 3. Host keys: rotate_host_key (tv or host) makes a new key; the old one is
--    bad_host_key from then on, and rooms.host_key_rotated_at tells the tv (in
--    Realtime with the rooms row) to read the key again (get_host_key).
--    demote_host: the tv may demote any host; a host may only step down
--    themselves, and not as the last host. A demotion rotates the key.
--    remove_participant: hosts and the tv remove guests; only the tv removes a
--    host; nobody removes the tv. claim_host and claim_tv lock the room row before
--    checking the key, so they serialise with a rotation.
-- 4. Names given now (a join, a rename, claim_host, a typed singer name) refuse
--    characters that hide or reorder text, and names with nothing visible in
--    them. Names already stored are never re-checked. Marker names ("Everyone",
--    "Everyone, last song", "... (midnight)") are refused as a guest's display
--    name and as a singer name taken from a guest's display name: cosmetic now
--    that `special` carries the meaning. Folding is src/lib/room/name-rules.ts, range
--    for range (supabase/tests/name-cases.json feeds both sides).
-- 5. admin_sweep_idle_rooms (service_role): ends every room idle past the 12-hour
--    rule, for the worker's hourly sweep.
-- 6. queue_item_reactions: per item, per emoji counts, bumped by send_reaction,
--    kept for the recap after reactions are swept. Service-only, not in Realtime.
-- 7. catalogue_videos.recheck_missing_since: the worker's rolling re-check turns a
--    video off only when videos.list leaves it out on two nights running.
--
-- Who may call what: see supabase/README.md.

set search_path = public, extensions;
set local lock_timeout = '5s';

-- ===========================================================================
-- Tables
-- ===========================================================================

alter table public.queue_items
  add column singer_participant_id uuid references public.participants (id) on delete set null,
  add column special text check (special in ('everyone', 'closing_carol', 'midnight'));
alter table public.rooms add column host_key_rotated_at timestamptz;
alter table public.catalogue_videos add column recheck_missing_since timestamptz;
create index queue_items_singer_idx on public.queue_items (singer_participant_id)
  where singer_participant_id is not null;

create table public.queue_item_reactions (
  item_id uuid not null references public.queue_items (id) on delete cascade,
  emoji   text not null check (emoji in ('👏', '🔥', '😍', '😂', '🎉', '🙌')),
  count   integer not null default 0 check (count >= 0),
  primary key (item_id, emoji)
);
revoke all on table public.queue_item_reactions from public, anon, authenticated;
grant select, insert, update, delete on table public.queue_item_reactions to service_role;
alter table public.queue_item_reactions enable row level security;
-- No policies: no rows for any client role (room_snapshot reads it).

-- ===========================================================================
-- Names
-- ===========================================================================

-- Kept in step, range for range, with src/lib/room/name-rules.ts (the parity test in
-- supabase/tests/party-rules.test.ts feeds both the same table and every BMP
-- code point).
--
-- Hard: characters that hide or reorder text, refused anywhere in a name given
-- now. C0 and C1 controls, soft hyphen, Arabic letter mark, Hangul fillers,
-- Mongolian vowel separator, zero-width space, LRM/RLM, bidi embeddings and
-- overrides, word joiner and invisible operators, isolates, BOM, tag characters.
-- Not ZWNJ/ZWJ (Persian words, emoji sequences) or variation selectors (emoji
-- presentation): those are only refused when nothing visible is left. Tag
-- characters are fine inside a flag tag sequence (black flag, tags, cancel tag:
-- the England, Scotland and Wales flags).
create function private.has_invisible(p text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select regexp_replace(coalesce(p, ''), '\U0001F3F4[\U000E0020-\U000E007E]+\U000E007F', '', 'g')
    ~ '[\u0001-\u001f\u007f-\u009f­؜ᅟᅠ᠎​‎‏‪-‮⁠-⁩ㅤ﻿ﾠ\U000E0000-\U000E007F]';
$$;

-- Soft: what doesn't show on its own. A name that is nothing but these (and
-- spaces) is blank: refused.
create function private.is_blank_name(p text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select regexp_replace(coalesce(p, ''),
    '[\u0009-\u000d \u0085   -     　̀-ͯ᪰-᫿᷀-᷿⃐-⃿︠-︯‌‍︀-️\U000E0100-\U000E01EF\U000E0000-\U000E007F]',
    '', 'g') = '';
$$;

-- A name given now, already cleaned (private.clean_name): 1 to 30 characters, no
-- controls, nothing hidden, something visible.
create function private.name_unfit(p text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select char_length(coalesce(p, '')) not between 1 and 30
      or coalesce(p, '') ~ '[[:cntrl:]]'
      or private.has_invisible(p)
      or private.is_blank_name(p);
$$;

-- name-rules.ts foldName: compatibility decomposition; combining marks, variation
-- selectors and invisible characters removed; ASCII lower case (only: the
-- markers are ASCII, and lower() of other letters depends on the locale);
-- whitespace runs to one space; trimmed.
create function private.fold_name(p text)
returns text
language sql
immutable
set search_path = ''
as $$
  select btrim(regexp_replace(
    translate(
      regexp_replace(normalize(coalesce(p, ''), NFKD),
        '[­̀-ͯ᪰-᫿᷀-᷿​-‏⁠-⁤⃐-⃿︀-️︠-︯﻿\U000E0000-\U000E007F\U000E0100-\U000E01EF]',
        '', 'g'),
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'),
    '[\u0009-\u000d \u0085   -     　]+', ' ', 'g'), ' ');
$$;

-- name-rules.ts isReservedName: "everyone" alone or followed by anything but an ASCII
-- letter or digit ("Everyone, last song", "Everyone!"), or ending in "(midnight)".
create function private.reserved_name(p text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select private.fold_name(p) ~ '^everyone(?![a-z0-9])' or private.fold_name(p) ~ '\( *midnight *\)$';
$$;

revoke all on function private.has_invisible(text) from public;
revoke all on function private.is_blank_name(text) from public;
revoke all on function private.name_unfit(text) from public;
revoke all on function private.fold_name(text) from public;
revoke all on function private.reserved_name(text) from public;

CREATE OR REPLACE FUNCTION private.profile_error(p_display_name text, p_avatar text, p_colour text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select case
    -- A name being given now (join, rename, claim_host): stored names are never re-checked.
    when private.name_unfit(private.clean_name(p_display_name)) then 'invalid_name'
    when p_avatar is null or p_avatar !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$' then 'invalid_profile'
    when p_colour is null or p_colour !~* '^(#[0-9a-f]{3}|#[0-9a-f]{4}|#[0-9a-f]{6}|#[0-9a-f]{8}|[a-z]{3,20}|(rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([0-9a-z.,%/ +-]{1,48}\))$' then 'invalid_profile'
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
  -- Marker names ("Everyone", "... (midnight)") are for the host and the tv (migration 15).
  if private.reserved_name(p_display_name) and coalesce(
    (select p.role from public.participants p where p.room_id = v_room_id and p.user_id = v_uid),
    'guest') = 'guest' then
    return private.refusal('invalid_name');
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

-- ===========================================================================
-- add_to_queue, remove_queue_item, rate_song, room_snapshot, send_reaction
-- ===========================================================================

drop function public.add_to_queue(uuid, text, text);

CREATE FUNCTION public.add_to_queue(p_room_id uuid, p_video_id text, p_singer_name text DEFAULT NULL::text, p_singer_participant_id uuid DEFAULT NULL::uuid, p_special text DEFAULT NULL::text)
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
  v_singer_p   public.participants;
begin
  if p_special is not null and p_special not in ('everyone', 'closing_carol', 'midnight') then
    raise exception 'unknown' using detail = 'special must be everyone, closing_carol or midnight';
  end if;
  v_me := private.enter_room(p_room_id, array['tv', 'host', 'guest']);
  select r.* into v_room from public.rooms r where r.id = p_room_id;

  if v_me.role = 'guest' and (p_singer_name is not null or p_singer_participant_id is not null
                              or p_special is not null) then
    raise exception 'not_allowed' using detail = 'only the host can queue for someone else';
  end if;
  -- "Everyone" songs: the server names the singer; nobody else can be given.
  if p_special in ('everyone', 'closing_carol')
     and (p_singer_name is not null or p_singer_participant_id is not null) then
    raise exception 'not_allowed' using detail = 'an everyone song has no other singer';
  end if;
  -- For someone in the room (migration 15): recorded, so they can remove it, can't
  -- rate it and get "your turn".
  if p_singer_participant_id is not null then
    select p.* into v_singer_p from public.participants p
    where p.id = p_singer_participant_id and p.room_id = p_room_id and p.removed_at is null;
    if not found then
      raise exception 'not_allowed' using detail = 'the singer is not in this room';
    end if;
  end if;

  if p_special = 'everyone' then
    v_singer := 'Everyone';
  elsif p_special = 'closing_carol' then
    v_singer := 'Everyone, last song';
  elsif p_singer_name is not null then
    -- A name typed now: checked like a display name. Hosts may type marker names.
    v_singer := private.clean_name(p_singer_name);
    if private.name_unfit(v_singer) then
      raise exception 'invalid_name';
    end if;
  elsif v_singer_p.id is not null then
    -- A guest's display name never stands in for a marker name (cosmetic: what
    -- makes a song special is p_special, never a name).
    v_singer := v_singer_p.display_name;
    if v_singer_p.role = 'guest' and private.reserved_name(v_singer) then
      raise exception 'invalid_name' using detail = 'that name is kept for the host';
    end if;
  else
    -- The adder's own stored name, as in 0014: never re-checked here.
    v_singer := v_me.display_name;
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

  insert into public.queue_items (room_id, video_id, participant_id, singer_name, position,
                                  singer_participant_id, special)
  values (p_room_id, v_video, v_me.id, v_singer, v_position, v_singer_p.id, p_special)
  returning * into v_item;
  return v_item;
end;
$function$;

revoke all on function public.add_to_queue(uuid, text, text, uuid, text) from public, anon, authenticated;
grant execute on function public.add_to_queue(uuid, text, text, uuid, text) to authenticated;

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
  if v_me.role = 'guest' and v_item.participant_id <> v_me.id
     and v_item.singer_participant_id is distinct from v_me.id then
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
  if v_item.participant_id = v_me.id or v_item.singer_participant_id = v_me.id then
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
  v_playing_started timestamptz;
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
  select q.started_at into v_playing_started from public.queue_items q
  where q.id = v_room.current_item_id and q.status = 'playing';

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
        'myRating', mine.score,
        -- Migration 15.
        'finishedAt', q.ended_at,
        'singerParticipantId', q.singer_participant_id,
        'special', q.special,
        -- rating_open's look for the next song only where the window can still be
        -- open: playing; finished under 10 minutes ago; or the song playing now
        -- started inside its 10 minutes. Everything older is false at once, so a
        -- long night's history costs one comparison per item.
        'ratingOpen', v_me.role <> 'tv' and q.participant_id <> v_me.id
                      and q.singer_participant_id is distinct from v_me.id
                      and case
                        when q.status = 'playing' then true
                        when q.status <> 'done' or q.ended_at is null then false
                        when now() >= q.ended_at + interval '10 minutes'
                             and not (v_playing_started is not null
                                      and v_playing_started >= q.ended_at
                                      and v_playing_started < q.ended_at + interval '10 minutes')
                          then false
                        else private.rating_open(q)
                      end
      ) || case when q.status in ('done', 'skipped', 'failed') then jsonb_build_object(
        'reactionCounts', (
          select jsonb_build_object(
            '👏', coalesce(sum(x.count) filter (where x.emoji = '👏'), 0),
            '🔥', coalesce(sum(x.count) filter (where x.emoji = '🔥'), 0),
            '😍', coalesce(sum(x.count) filter (where x.emoji = '😍'), 0),
            '😂', coalesce(sum(x.count) filter (where x.emoji = '😂'), 0),
            '🎉', coalesce(sum(x.count) filter (where x.emoji = '🎉'), 0),
            '🙌', coalesce(sum(x.count) filter (where x.emoji = '🙌'), 0))
          from public.queue_item_reactions x where x.item_id = q.id))
      else '{}'::jsonb end as j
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
        'restartNonce', v_room.restart_nonce,
        'hostKeyRotatedAt', v_room.host_key_rotated_at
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
  -- The recap's per-song counts (migration 15): kept after the reactions are swept;
  -- not in Realtime, so a tap is still one INSERT event and nothing else.
  if v_room.current_item_id is not null then
    insert into public.queue_item_reactions as c (item_id, emoji, count)
    values (v_room.current_item_id, p_emoji, 1)
    on conflict (item_id, emoji) do update set count = c.count + 1;
  end if;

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

-- ===========================================================================
-- Host keys
-- ===========================================================================

create function private.new_host_key()
returns text
language sql
volatile
set search_path = ''
as $$
  -- As create_room: 64 hex characters from the CSPRNG behind gen_random_uuid().
  select replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
$$;
revoke all on function private.new_host_key() from public;

-- A new host key and its time on the rooms row (Realtime tells the tv to read the
-- key again with get_host_key). Under the room lock (enter_room: FOR UPDATE), which
-- claim_host and claim_tv also take before checking a key.
create function private.rotate_key_now(p_room_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_key text := private.new_host_key();
begin
  update public.room_secrets set host_key = v_key where room_id = p_room_id;
  update public.rooms set host_key_rotated_at = now() where id = p_room_id;
  return v_key;
end;
$$;
revoke all on function private.rotate_key_now(uuid) from public;

-- A new host key for the room (tv or host); the old one stops working.
create function public.rotate_host_key(p_room_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.enter_room(p_room_id, array['tv', 'host']);
  return private.rotate_key_now(p_room_id);
end;
$$;

-- Turn a host into a guest. The tv may demote any host; a host may only step down
-- themselves, and not as the last host (the tv can always demote, rotate and
-- re-issue). The key rotates, so the old key can't make them host again.
-- A participant who isn't a host (or is gone): no-op. The tv: not_allowed.
create function public.demote_host(p_room_id uuid, p_participant_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me     public.participants;
  v_target public.participants;
begin
  v_me := private.enter_room(p_room_id, array['tv', 'host']);
  select p.* into v_target from public.participants p
  where p.id = p_participant_id and p.room_id = p_room_id
  for update;
  if not found or v_target.removed_at is not null or v_target.role = 'guest' then
    return;
  end if;
  if v_target.role = 'tv' then
    raise exception 'not_allowed' using detail = 'the tv is not a host';
  end if;
  if v_me.role = 'host' and v_target.id <> v_me.id then
    raise exception 'not_allowed' using detail = 'only the TV can demote another host';
  end if;
  if v_me.role = 'host' and not exists (
    select 1 from public.participants p
    where p.room_id = p_room_id and p.role = 'host' and p.id <> v_me.id and p.removed_at is null
  ) then
    raise exception 'not_allowed' using detail = 'the last host can''t step down; the TV can';
  end if;
  update public.participants set role = 'guest' where id = v_target.id;
  perform private.rotate_key_now(p_room_id);
end;
$$;

CREATE OR REPLACE FUNCTION public.remove_participant(p_room_id uuid, p_participant_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_me     public.participants;
  v_target public.participants;
  v_items  uuid[];
begin
  v_me := private.enter_room(p_room_id, array['tv', 'host']);
  select p.* into v_target from public.participants p
  where p.id = p_participant_id and p.room_id = p_room_id
  for update;
  if not found or v_target.removed_at is not null then
    return;
  end if;
  -- Hosts and the tv remove guests; only the tv removes a host (migration 15);
  -- nobody removes the tv.
  if v_target.role = 'tv' then
    raise exception 'not_allowed' using detail = 'the tv can''t be removed';
  end if;
  if v_target.role = 'host' and v_me.role <> 'tv' then
    raise exception 'not_allowed' using detail = 'only the TV can remove a host';
  end if;

  update public.queue_items
     set status = 'removed', ended_at = now()
   where room_id = p_room_id and status = 'queued'
     -- Their waiting songs go, and the waiting songs queued for them (migration 15).
     and (participant_id = v_target.id or singer_participant_id = v_target.id);
  -- A removed participant is a guest (participants_removed_is_guest): a host the tv
  -- removes stops being one.
  update public.participants set removed_at = now(), role = 'guest' where id = v_target.id;
  -- A removed host still knows the key: rotate it (as demote_host does), so another
  -- browser can't claim host with it, and the tv refreshes its QR.
  if v_target.role = 'host' then
    perform private.rotate_key_now(p_room_id);
  end if;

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
  -- The room row before the key (migration 15): rotate_host_key and demote_host
  -- hold it FOR UPDATE while they change the key, so a claim waits for them and
  -- then checks the new key; a demoted host can't slip back in with the old one.
  -- NO KEY UPDATE rather than SHARE: this transaction updates the row afterwards
  -- (touch_room), and two claimers holding SHARE would deadlock upgrading it.
  perform 1 from public.rooms r where r.id = v_room_id for no key update;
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
  -- The room row before the key (migration 15): rotate_host_key and demote_host
  -- hold it FOR UPDATE while they change the key, so a claim waits for them and
  -- then checks the new key; a demoted host can't slip back in with the old one.
  -- NO KEY UPDATE rather than SHARE: this transaction updates the row afterwards
  -- (touch_room), and two claimers holding SHARE would deadlock upgrading it.
  perform 1 from public.rooms r where r.id = v_room_id for no key update;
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

revoke all on function public.rotate_host_key(uuid) from public, anon, authenticated;
revoke all on function public.demote_host(uuid, uuid) from public, anon, authenticated;
grant execute on function public.rotate_host_key(uuid) to authenticated;
grant execute on function public.demote_host(uuid, uuid) to authenticated;

-- ===========================================================================
-- Idle rooms
-- ===========================================================================

-- Ends rooms idle past the 12-hour rule (as create_room's sweep, without its cap of
-- 50), at most p_limit per call. Returns how many it ended. service_role only.
create function public.admin_sweep_idle_rooms(p_limit integer default 1000)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_n  integer := 0;
begin
  for v_id in
    select r.id from public.rooms r
    where r.status <> 'ended' and r.last_activity_at < now() - interval '12 hours'
    order by r.last_activity_at
    limit least(greatest(coalesce(p_limit, 1000), 1), 5000)
    for update skip locked
  loop
    perform private.end_room_now(v_id);
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;

revoke all on function public.admin_sweep_idle_rooms(integer) from public, anon, authenticated;
grant execute on function public.admin_sweep_idle_rooms(integer) to service_role;
