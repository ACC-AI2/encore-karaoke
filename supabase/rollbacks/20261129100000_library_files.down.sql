-- Down for 0014: drops library songs (media_item_for_tv, library_files,
-- library_scans, trusted_tv_devices, the built-in 'encore-library' channel),
-- restores 0010's catalogue_videos checks and 0013's playable_in_room,
-- add_to_queue, search_catalogue, get_songs, get_song_list and get_song_lists.
--
-- Refuses to run (raises, changing nothing) while any queue item, song list
-- item, song report or failure report points at a library song: deleting
-- those songs would fail on queue_items' restrict FK or silently delete the
-- others' rows by cascade. Remove them first (or end and delete the rooms).
--
-- DATA, stated plainly:
--   * The list of trusted screens (trusted_tv_devices) is dropped.
--   * Every library song is DELETED from catalogue_videos (source 'library',
--     curator edits to them included), and library_files and library_scans
--     are dropped. The files on disk are untouched; a scan after migrating
--     again rebuilds the catalogue rows (curation is lost).
-- Development use; anywhere real, take a backup and get the owner's go-ahead first.

set search_path = public, extensions;
set local lock_timeout = '5s';

do $$
declare
  v_queue   bigint;
  v_lists   bigint;
  v_reports bigint;
  v_fails   bigint;
begin
  select count(*) into v_queue from public.queue_items where video_id like 'file:%';
  select count(*) into v_lists from public.song_list_items where video_id like 'file:%';
  select count(*) into v_reports from public.song_reports where video_id like 'file:%';
  select count(*) into v_fails from public.video_failure_reports where video_id like 'file:%';
  if v_queue + v_lists + v_reports + v_fails > 0 then
    raise exception 'library songs are still in use: % queue items, % song list items, % song reports, % failure reports',
      v_queue, v_lists, v_reports, v_fails;
  end if;
end;
$$;

-- 0013's functions, as they were before 0014 added the trusted-screen clause.
CREATE OR REPLACE FUNCTION private.playable_in_room(p_video_id text, p_room uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select coalesce((select v.embeddable from public.catalogue_videos v where v.video_id = p_video_id), false)
     and not exists (
       select 1 from public.video_failure_reports f
       where f.room_id = p_room and f.video_id = p_video_id
     );
$function$;

CREATE OR REPLACE FUNCTION public.add_to_queue(p_room_id uuid, p_video_id text, p_singer_name text DEFAULT NULL::text)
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
$function$;

CREATE OR REPLACE FUNCTION public.search_catalogue(p_query text DEFAULT ''::text, p_language text DEFAULT 'any'::text, p_limit integer DEFAULT 30)
 RETURNS SETOF songs
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_lang  text := nullif(coalesce(p_language, 'any'), 'any');
  v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 100);
  v_q     text;
  v_lower text;
  v_like  text;
  v_short boolean;
  v_tsq   tsquery;
  v_old   text;
begin
  if v_lang is not null and v_lang not in ('en', 'th', 'other') then
    raise exception 'unknown' using detail = 'language must be en, th, other or any';
  end if;

  if not private.in_live_room(auth.uid()) then
    raise exception 'not_joined' using detail = 'search is for participants of a live room';
  end if;

  v_q := private.search_terms(p_query);

  if v_q = '' then
    return query
      select
        v.video_id, v.song, v.artist, v.version_tags, v.raw_title, v.channel_id,
        c.title, v.duration_seconds, v.language, v.thumbnail_url, v.source,
        v.channel_starred, v.published_at
      from (
        select d.*
        from public.catalogue_videos d
        where d.embeddable and not d.hidden and d.source <> 'link'
          and (d.duration_seconds is null or d.duration_seconds between 60 and 900)
          and (v_lang is null or d.language = v_lang)
        order by d.channel_starred desc, d.published_at desc nulls last, d.video_id
        limit v_limit
      ) v
      left join public.channels c on c.channel_id = v.channel_id
      order by v.channel_starred desc, v.published_at desc nulls last, v.video_id;
    return;
  end if;

  v_lower := lower(v_q);
  v_like := private.search_like(v_q);
  v_short := v_like is null;
  v_tsq := private.search_tsquery(v_q);

  -- Load pg_trgm in this session before touching its setting, then set the
  -- word-similarity threshold for this query only.
  perform extensions.similarity('', '');
  v_old := current_setting('pg_trgm.word_similarity_threshold');
  perform set_config('pg_trgm.word_similarity_threshold', '0.4', true);

  return query
    select
      m.video_id, m.song, m.artist, m.version_tags, m.raw_title, m.channel_id,
      m.channel_title, m.duration_seconds, m.language, m.thumbnail_url, m.source,
      m.starred_channel, m.published_at
    from (
      select
        v.video_id, v.song, v.artist, v.version_tags, v.raw_title, v.channel_id,
        c.title as channel_title, v.duration_seconds, v.language, v.thumbnail_url,
        v.source, v.channel_starred as starred_channel, v.published_at,
        extensions.word_similarity(v_q, v.search_text)
          + case when v_tsq is not null and v.search_vector @@ v_tsq
                 then 0.5 + ts_rank_cd(v.search_vector, v_tsq) else 0 end
          + case when v_like is not null and v.search_text ilike v_like then 0.3 else 0 end
          + case when lower(v.song) = v_lower or lower(v.artist) = v_lower then 0.5 else 0 end
          as score
      from public.catalogue_videos v
      left join public.channels c on c.channel_id = v.channel_id
      where v.embeddable and not v.hidden and v.source <> 'link'
        and (v.duration_seconds is null or v.duration_seconds between 60 and 900)
        and (v_lang is null or v.language = v_lang)
        and (
          (v_like is not null and v.search_text ilike v_like)
          or (not v_short and v_q operator(extensions.<%) v.search_text)
          or (v_tsq is not null and v.search_vector @@ v_tsq)
        )
    ) m
    order by m.starred_channel desc, m.score desc, m.published_at desc nulls last, m.video_id
    limit v_limit;

  perform set_config('pg_trgm.word_similarity_threshold', v_old, true);
end;
$function$;

CREATE OR REPLACE FUNCTION public.get_songs(p_video_ids text[])
 RETURNS SETOF songs
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if not private.in_live_room(auth.uid()) then
    raise exception 'not_joined' using detail = 'songs are for participants of a live room';
  end if;
  if cardinality(p_video_ids) > 100 then
    raise exception 'unknown' using detail = 'at most 100 video ids';
  end if;
  return query
    select
      v.video_id, v.song, v.artist, v.version_tags, v.raw_title, v.channel_id,
      c.title, v.duration_seconds, v.language, v.thumbnail_url, v.source,
      v.channel_starred, v.published_at
    from (
      select i.id, min(i.ord) as ord
      from unnest(coalesce(p_video_ids, '{}')) with ordinality as i(id, ord)
      group by i.id
    ) wanted
    join public.catalogue_videos v on v.video_id = wanted.id
    left join public.channels c on c.channel_id = v.channel_id
    where v.embeddable and not v.hidden
    order by wanted.ord;
end;
$function$;

CREATE OR REPLACE FUNCTION public.get_song_list(p_list_id uuid)
 RETURNS SETOF songs
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$;

CREATE OR REPLACE FUNCTION public.get_song_lists(p_room_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(id uuid, title text, description text, theme_id text, song_count integer)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$;

drop function if exists public.library_reconcile_availability();
drop function if exists public.library_known_artists(text[]);
drop function if exists public.library_files_by_paths(text[]);
drop function if exists public.media_item_for_tv(uuid, uuid);
drop function if exists private.sees_library(uuid);
drop function if exists private.room_tv_trusted(uuid);
drop function if exists private.is_trusted_tv(uuid);
drop table if exists public.trusted_tv_devices;
drop table if exists public.library_scans;
drop table if exists public.library_files;

drop trigger if exists channels_library_builtin on public.channels;
drop function if exists private.channels_library_builtin();
alter table public.sync_state drop constraint if exists sync_state_not_library;

alter table public.catalogue_videos drop constraint if exists catalogue_videos_library_channel;
delete from public.catalogue_videos where source = 'library';
delete from public.channels where channel_id = 'encore-library';

-- 0002's id check and 0009's source check.
alter table public.catalogue_videos drop constraint catalogue_videos_video_id_check;
alter table public.catalogue_videos add constraint catalogue_videos_video_id_check
  check (video_id ~ '^[A-Za-z0-9_-]{11}$');
alter table public.catalogue_videos drop constraint catalogue_videos_source_check;
alter table public.catalogue_videos add constraint catalogue_videos_source_check
  check (source in ('sync', 'search', 'link', 'manual'));
