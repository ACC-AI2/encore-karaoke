-- Encore 0014: the household's own MP3+CDG files ("library songs").
--
-- 1. catalogue_videos takes library rows: video_id 'file:' + 16 base32
--    characters (from the CDG's sha256, chosen by the scanner) exactly when
--    source = 'library'; an 11-character YouTube id exactly when it is not.
--    So a row can never be re-typed between the two: no UPDATE can turn a
--    YouTube video into a file or back (and curator_update already refuses
--    any source change but to 'manual', from 'link' or 'search').
--    Library rows belong to the built-in channel 'encore-library', and only
--    they do (catalogue_videos_library_channel).
-- 2. The built-in channel 'encore-library' ("My karaoke files", starred, so
--    library songs rank with the starred channels). It is not a YouTube
--    channel: sync_state refuses it (sync_state_not_library), so neither the
--    worker nor the admin "sync" action can ever ask YouTube about it, and
--    it cannot be deleted or renamed (channels_library_builtin). Starring
--    and unstarring it work like any channel.
-- 3. library_files: one row per song file (or zip) on disk, written by the
--    scanner (service role). library_scans: scan requests and results.
--    Both service-only: RLS on, no policies, no client grants.
-- 4. media_item_for_tv(p_user, p_item_id), service_role only: the media
--    ticket route's gate (the room's tv, on a trusted screen, the item playing
--    now, a library song that can be played).
-- 5. trusted_tv_devices: the screens (anonymous Supabase users) the household
--    allowed to play its own files. Anyone can create a room and be its tv, so
--    "the room's tv" alone is no gate. Service-only; written by the admin's
--    "Allow this screen", done in that screen's own browser.
-- 6. Library songs only where a trusted screen plays: add_to_queue refuses
--    them (tv_not_trusted) in a room whose tv is not trusted, start_next skips
--    them (playable_in_room), and search_catalogue, get_songs, get_song_list
--    and get_song_lists leave them out for callers in no such room, so a
--    stranger on the public URL never sees the household's titles.
-- 7. library_files_by_paths, library_known_artists (service_role): lookups by
--    text[] for the scanner, since a file name may hold characters (") that a
--    PostgREST in() filter can't carry.
--
-- Every other function reading catalogue_videos was checked for library rows
-- and needs no change (see supabase/README.md, "Library songs").
--
-- Who may call what: see supabase/README.md.

set search_path = public, extensions;
set local lock_timeout = '5s';

-- ===========================================================================
-- 1. catalogue_videos
-- ===========================================================================

alter table public.catalogue_videos drop constraint catalogue_videos_source_check;
alter table public.catalogue_videos add constraint catalogue_videos_source_check
  check (source in ('sync', 'search', 'link', 'manual', 'library'));

alter table public.catalogue_videos drop constraint catalogue_videos_video_id_check;
alter table public.catalogue_videos add constraint catalogue_videos_video_id_check
  check (
    (video_id ~ '^[A-Za-z0-9_-]{11}$' and source <> 'library')
    or (video_id ~ '^file:[a-z2-7]{16}$' and source = 'library')
  );

-- ===========================================================================
-- 2. The built-in library channel
-- ===========================================================================

insert into public.channels (channel_id, title, starred)
values ('encore-library', 'My karaoke files', true)
on conflict (channel_id) do nothing;

-- After the channel row exists (no current row uses it).
alter table public.catalogue_videos add constraint catalogue_videos_library_channel
  check ((source = 'library') = (channel_id is not distinct from 'encore-library'));

-- Never synced or refreshed with YouTube.
alter table public.sync_state add constraint sync_state_not_library
  check (channel_id <> 'encore-library');

create or replace function private.channels_library_builtin()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.channel_id = 'encore-library'
     and (tg_op = 'DELETE' or new.channel_id is distinct from old.channel_id) then
    raise exception 'invalid_edit' using detail = 'the library channel is built in';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;
revoke all on function private.channels_library_builtin() from public;

create trigger channels_library_builtin before update of channel_id or delete
  on public.channels
  for each row execute function private.channels_library_builtin();

-- ===========================================================================
-- 3. library_files, library_scans
-- ===========================================================================

-- One row per song on disk: a loose .mp3 + .cdg pair, or a .zip holding one.
--   path        what was found, library-relative: the .cdg of a pair, or the .zip.
--   audio_path, cdg_path
--               what the media route serves: library-relative for a pair
--               (ENCORE_LIBRARY_DIR), cache-relative for a zip's extracted
--               files (ENCORE_LIBRARY_CACHE, "<id>/audio.mp3", "<id>/lyrics.cdg").
--   size_bytes, mtime
--               the change fingerprint: a pair's two sizes added and its later
--               mtime; a zip's own size and mtime. Unchanged path + size +
--               mtime: the scanner skips the file.
--   last_seen_at moved at most daily for an unchanged file (the scanner keeps
--               this scan's paths in memory to find what's gone).
--   audio_bytes, cdg_bytes
--               sizes of the served files (the deep check compares them).
--   cdg_sha256  the song's identity: video_id is derived from it, so a
--               renamed or moved file keeps its song.
--   status      ok; missing (not seen in a complete scan; missing_since set);
--               error (error says why).
-- Paths are relative (no leading '/', no '..' segment); the media route still
-- resolves and checks them against its root.
create table public.library_files (
  id               uuid primary key default gen_random_uuid(),
  container        text not null check (container in ('pair', 'zip')),
  path             text not null unique,
  audio_path       text not null,
  cdg_path         text not null,
  size_bytes       bigint not null check (size_bytes >= 0),
  mtime            timestamptz not null,
  audio_bytes      bigint check (audio_bytes >= 0),
  cdg_bytes        bigint check (cdg_bytes >= 0),
  cdg_sha256       text not null check (cdg_sha256 ~ '^[0-9a-f]{64}$'),
  video_id         text not null references public.catalogue_videos (video_id)
                   on update cascade on delete cascade
                   check (video_id ~ '^file:[a-z2-7]{16}$'),
  duration_seconds numeric(8, 2) check (duration_seconds >= 0),
  status           text not null default 'ok' check (status in ('ok', 'missing', 'error')),
  error            text check (char_length(error) between 1 and 500),
  missing_since    timestamptz,
  last_seen_at     timestamptz not null default now(),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint library_files_paths check (
    path !~ '(^/|(^|/)\.\.(/|$)|\\)' and char_length(path) between 1 and 1024
    and audio_path !~ '(^/|(^|/)\.\.(/|$)|\\)' and char_length(audio_path) between 1 and 1024
    and cdg_path !~ '(^/|(^|/)\.\.(/|$)|\\)' and char_length(cdg_path) between 1 and 1024
    and audio_path ~* '\.mp3$' and cdg_path ~* '\.cdg$'
    and (container = 'zip') = (path ~* '\.zip$')
  ),
  constraint library_files_missing check ((status = 'missing') = (missing_since is not null)),
  constraint library_files_error check ((status = 'error') = (error is not null))
);

-- Sized for tens of thousands of files; the scanner reads in pages, by these.
-- (path: the unique constraint's index, for "known path, unchanged?" lookups.)
-- The media route: a song's playable file.
create index library_files_video_ok_idx on public.library_files (video_id) where status = 'ok';
-- Any file of a song (restore, deep check), and the FK.
create index library_files_video_idx on public.library_files (video_id);
-- A changed or moved file: is this CDG content already known?
create index library_files_sha_idx on public.library_files (cdg_sha256);
-- Counts and pages by status (the summary, the admin view, restoring missing files).
create index library_files_status_idx on public.library_files (status, id);

create trigger library_files_touch before update on public.library_files
  for each row execute function private.touch_updated_at();

-- Scan requests (admin "scan now", the worker's own) and their outcome.
--   summary       {counts..., cache bytes, "problems": [...]}, at most 200 problems.
--   cursor        where an interrupted walk resumes (the last directory finished,
--                 library-relative); null for a fresh walk.
--   heartbeat_at  moved by the running worker; a 'running' scan whose heartbeat is
--                 stale belongs to a worker that died, and the next one marks it
--                 'aborted' and resumes from its cursor. Only a scan that walked the
--                 whole library may mark files missing.
-- At most one requested and one running scan at a time (the partial unique
-- index), so "scan now" twice is one request: insert ... on conflict do nothing.
create table public.library_scans (
  id           uuid primary key default gen_random_uuid(),
  requested_by text not null check (char_length(requested_by) between 1 and 100),
  requested_at timestamptz not null default now(),
  started_at   timestamptz,
  finished_at  timestamptz,
  status       text not null default 'requested'
               check (status in ('requested', 'running', 'done', 'failed', 'aborted')),
  summary      jsonb not null default '{}'::jsonb,
  cursor       text check (char_length(cursor) <= 1024),
  heartbeat_at timestamptz,
  -- The worker running it (host:pid:random). Heartbeats and the finish are
  -- written only by that worker; a takeover sets it to the new one, so a dead
  -- worker's late write can't keep its scan alive or overwrite the result.
  claimed_by   text check (char_length(claimed_by) <= 200),
  constraint library_scans_summary check (
    jsonb_typeof(summary) = 'object'
    and (not (summary ? 'problems')
         or (jsonb_typeof(summary->'problems') = 'array'
             and jsonb_array_length(summary->'problems') <= 200))
  ),
  constraint library_scans_times check (
    (status = 'requested' or started_at is not null)
    and ((status in ('done', 'failed', 'aborted')) = (finished_at is not null))
  )
);

create unique index library_scans_one_pending_idx on public.library_scans (status)
  where status in ('requested', 'running');
create index library_scans_recent_idx on public.library_scans (requested_at desc);

revoke all on table public.library_files, public.library_scans from public, anon, authenticated;
grant select, insert, update, delete on table public.library_files, public.library_scans to service_role;
alter table public.library_files enable row level security;
alter table public.library_scans enable row level security;
-- No policies: no rows for any client role.

-- ===========================================================================
-- 5. Trusted screens (defined before 4, which uses them)
-- ===========================================================================

-- One row per screen allowed to play library songs: the browser's anonymous
-- Supabase user. Revoking keeps the row (revoked_at), so the admin sees what
-- was allowed and when; allowing it again clears revoked_at.
create table public.trusted_tv_devices (
  user_id    uuid primary key,
  label      text not null check (
               char_length(btrim(label)) between 1 and 60 and label !~ '[[:cntrl:]]'
             ),
  created_at timestamptz not null default now(),
  created_by text not null default 'admin' check (char_length(created_by) between 1 and 100),
  revoked_at timestamptz,
  updated_at timestamptz not null default now()
);

create trigger trusted_tv_devices_touch before update on public.trusted_tv_devices
  for each row execute function private.touch_updated_at();

revoke all on table public.trusted_tv_devices from public, anon, authenticated;
grant select, insert, update, delete on table public.trusted_tv_devices to service_role;
alter table public.trusted_tv_devices enable row level security;
-- No policies: no rows for any client role.

create function private.is_trusted_tv(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_user is not null and exists (
    select 1 from public.trusted_tv_devices t
    where t.user_id = p_user and t.revoked_at is null
  );
$$;

-- The room's tv (there is one) is a trusted screen.
create function private.room_tv_trusted(p_room uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.participants p
    join public.trusted_tv_devices t on t.user_id = p.user_id and t.revoked_at is null
    where p.room_id = p_room and p.role = 'tv'
  );
$$;

-- The caller is in a live room (not removed) whose tv is a trusted screen:
-- then library songs show in search and lists.
create function private.sees_library(p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_uid is not null and exists (
    select 1 from public.participants me
    join public.rooms r on r.id = me.room_id
    where me.user_id = p_uid and me.removed_at is null
      and private.room_is_live(r.status, r.last_activity_at)
      and private.room_tv_trusted(r.id)
  );
$$;

revoke all on function private.is_trusted_tv(uuid) from public;
revoke all on function private.room_tv_trusted(uuid) from public;
revoke all on function private.sees_library(uuid) from public;

-- ===========================================================================
-- 4. media_item_for_tv
-- ===========================================================================

-- The media ticket route's gate. p_user is the caller the route authenticated
-- (the bearer token's user), so this is service_role only. Returns the song's
-- video_id when p_user is the tv of the item's room, the room is open and
-- live, the item is the room's current item, and the song is a library song
-- that is embeddable with at least one 'ok' file. Read-only.
-- Raises, in the README's order:
--   not_joined         no user; unknown item (a stranger learns nothing about
--                      which items exist); not a participant of its room
--   removed            the host removed this device
--   room_ended         ended, or idle for 12 hours
--   not_allowed        not the tv; the room is still in the lobby
--   tv_not_trusted     the tv is not a trusted screen (trusted_tv_devices)
--   song_not_found     not the item playing now; not a library song
--   media_unavailable  the song is not embeddable (its files are gone), or no
--                      file of it is 'ok'
-- A hidden song already playing still plays (as everywhere: see migration 9).
create function public.media_item_for_tv(p_user uuid, p_item_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_item  public.queue_items;
  v_room  public.rooms;
  v_me    public.participants;
  v_video public.catalogue_videos;
begin
  if p_user is null then
    raise exception 'not_joined';
  end if;
  select q.* into v_item from public.queue_items q where q.id = p_item_id;
  if not found then
    raise exception 'not_joined';
  end if;
  select r.* into v_room from public.rooms r where r.id = v_item.room_id;
  select p.* into v_me from public.participants p
   where p.room_id = v_item.room_id and p.user_id = p_user;
  if not found then
    raise exception 'not_joined';
  end if;
  if v_me.removed_at is not null then
    raise exception 'removed';
  end if;
  if not private.room_is_live(v_room.status, v_room.last_activity_at) then
    raise exception 'room_ended';
  end if;
  if v_me.role <> 'tv' then
    raise exception 'not_allowed' using detail = 'only the room''s tv loads media';
  end if;
  if not private.is_trusted_tv(p_user) then
    raise exception 'tv_not_trusted';
  end if;
  if v_room.status <> 'open' then
    raise exception 'not_allowed' using detail = 'open the room first';
  end if;
  if v_room.current_item_id is distinct from v_item.id then
    raise exception 'song_not_found' using detail = 'not the song playing now';
  end if;
  select v.* into v_video from public.catalogue_videos v where v.video_id = v_item.video_id;
  if v_video.source is distinct from 'library' then
    raise exception 'song_not_found' using detail = 'not a library song';
  end if;
  if not v_video.embeddable or not exists (
    select 1 from public.library_files f where f.video_id = v_video.video_id and f.status = 'ok'
  ) then
    raise exception 'media_unavailable';
  end if;
  return v_video.video_id;
end;
$$;

revoke all on function public.media_item_for_tv(uuid, uuid) from public, anon, authenticated;
grant execute on function public.media_item_for_tv(uuid, uuid) to service_role;

-- ===========================================================================
-- 6. Library songs only where a trusted screen plays
-- ===========================================================================
-- Each is 0013's function with the library clause added (marked "migration 14").

CREATE OR REPLACE FUNCTION private.playable_in_room(p_video_id text, p_room uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select coalesce((
    select v.embeddable and (v.source <> 'library' or private.room_tv_trusted(p_room))
    from public.catalogue_videos v where v.video_id = p_video_id
  ), false)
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
  -- Library songs only for people in a room whose screen is trusted (migration 14).
  v_lib   boolean;
begin
  if v_lang is not null and v_lang not in ('en', 'th', 'other') then
    raise exception 'unknown' using detail = 'language must be en, th, other or any';
  end if;

  if not private.in_live_room(auth.uid()) then
    raise exception 'not_joined' using detail = 'search is for participants of a live room';
  end if;

  v_lib := private.sees_library(auth.uid());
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
          and (v_lib or d.source <> 'library')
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
        and (v_lib or v.source <> 'library')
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
declare
  -- Library songs only for people in a room whose screen is trusted (migration 14).
  v_lib boolean := private.sees_library(auth.uid());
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
    where v.embeddable and not v.hidden and (v_lib or v.source <> 'library')
    order by wanted.ord;
end;
$function$;

CREATE OR REPLACE FUNCTION public.get_song_list(p_list_id uuid)
 RETURNS SETOF songs
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  -- Library songs only for people in a room whose screen is trusted (migration 14).
  v_lib boolean := private.sees_library(auth.uid());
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
      and v.embeddable and not v.hidden and (v_lib or v.source <> 'library')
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
  -- Library songs count only in a room whose screen is trusted (migration 14).
  v_lib  boolean := private.room_tv_trusted(v_room.id);
begin
  return query
    select l.id, l.title, l.description, l.theme_id, n.playable::integer
    from public.song_lists l
    cross join lateral (
      select count(*) as playable
      from public.song_list_items i
      join public.catalogue_videos v on v.video_id = i.video_id
      where i.list_id = l.id and v.embeddable and not v.hidden
        and (v_lib or v.source <> 'library')
    ) n
    where l.household_id = v_room.household_id and l.published and n.playable > 0
    order by coalesce(l.theme_id = v_room.theme_id, false) desc, l.position, l.id
    limit 100;
end;
$function$;

-- ===========================================================================
-- 7. Scanner lookups by text[]
-- ===========================================================================

create function public.library_files_by_paths(p_paths text[])
returns setof public.library_files
language sql
stable
security invoker
set search_path = ''
as $$
  select f.* from public.library_files f where f.path = any (p_paths);
$$;

-- Of these names, those that are an artist in the catalogue (exact spelling).
create function public.library_known_artists(p_names text[])
returns table (artist text)
language sql
stable
security invoker
set search_path = ''
as $$
  select distinct v.artist from public.catalogue_videos v where v.artist = any (p_names);
$$;

revoke all on function public.library_files_by_paths(text[]) from public, anon, authenticated;
revoke all on function public.library_known_artists(text[]) from public, anon, authenticated;
grant execute on function public.library_files_by_paths(text[]) to service_role;
grant execute on function public.library_known_artists(text[]) to service_role;

-- Library songs whose embeddable disagrees with "has an ok file": set it, both
-- ways. The scanner runs it at the end of every scan, so a song left off by a
-- write that failed halfway (a blip, a killed worker) is put right next time.
-- Returns how many it turned on and off. service_role only.
create function public.library_reconcile_availability()
returns table (turned_on integer, turned_off integer)
language sql
volatile
security invoker
set search_path = ''
as $$
  with want as (
    select v.video_id, exists (
      select 1 from public.library_files f where f.video_id = v.video_id and f.status = 'ok'
    ) as ok
    from public.catalogue_videos v
    where v.source = 'library'
  ),
  changed as (
    update public.catalogue_videos v
       set embeddable = w.ok, last_checked = now()
      from want w
     where v.video_id = w.video_id and v.embeddable is distinct from w.ok
    returning w.ok
  )
  select (count(*) filter (where ok))::integer, (count(*) filter (where not ok))::integer from changed;
$$;

revoke all on function public.library_reconcile_availability() from public, anon, authenticated;
grant execute on function public.library_reconcile_availability() to service_role;

