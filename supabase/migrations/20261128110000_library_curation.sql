-- Encore 0009: library curation (the admin area; server-side, service role).
--
-- New columns on catalogue_videos:
--   hidden  a curator removed it from the library. The row stays, so a re-sync
--           does not bring it back; clients never meet it (songs view,
--           search_catalogue, get_songs, add_to_queue -> song_not_found).
--           Songs already in a queue keep playing.
--   locked  a curator edited artist / song / version_tags / language by hand.
--           While locked, nothing but a curator edit can change those four.
--   note    the curator's note.
-- and source 'manual' (a curator added it by link).
--
-- How the guard works (trigger catalogue_videos_curation_guard):
--   * The curator-owned columns (hidden, locked, note, and the four parsed
--     fields of a locked row) keep their old values on every UPDATE, unless
--     the transaction has set encore.curator_edit = 'on'.
--   * Only public.admin_update_video sets that, around its own UPDATE, then
--     clears it. The admin code edits through that function and nothing else.
--   * The worker's upserts (INSERT ... ON CONFLICT DO UPDATE) and re-parses
--     therefore cannot overwrite curation, whatever columns they send: the
--     other columns (raw_title, duration, embeddable, ...) update as before,
--     and the protected ones silently keep their values. No error, so a sync
--     batch never fails because one row is locked.
--   * INSERTs are not guarded: a new row starts as written (hidden and locked
--     default false), so the admin code adds a video by link with a plain
--     insert, source = 'manual'.
--
-- Also here: service-role-only functions for the admin pages
-- (admin_search_catalogue, admin_channel_stats, admin_duplicate_songs,
-- admin_update_video), and shared query helpers so admin search matches
-- exactly what search_catalogue matches.

set search_path = public, extensions;

-- ---------------------------------------------------------------------------
-- Columns
-- ---------------------------------------------------------------------------
alter table public.catalogue_videos
  add column hidden boolean not null default false,
  add column locked boolean not null default false,
  add column note   text check (char_length(note) <= 2000);

alter table public.catalogue_videos drop constraint catalogue_videos_source_check;
alter table public.catalogue_videos add constraint catalogue_videos_source_check
  check (source in ('sync', 'search', 'link', 'manual'));

-- The default list leaves hidden videos out; the predicate must match
-- search_catalogue's empty-query path exactly.
drop index public.catalogue_videos_default_list_idx;
create index catalogue_videos_default_list_idx
  on public.catalogue_videos (channel_starred desc, published_at desc nulls last, video_id)
  where embeddable and not hidden
    and (duration_seconds is null or duration_seconds between 60 and 900);

-- Admin lists: newest first, per channel, and the curation states.
create index catalogue_videos_newest_all_idx
  on public.catalogue_videos (published_at desc nulls last, video_id);
create index catalogue_videos_hidden_idx on public.catalogue_videos (video_id) where hidden;
create index catalogue_videos_locked_idx on public.catalogue_videos (video_id) where locked;

-- ---------------------------------------------------------------------------
-- The guard
-- ---------------------------------------------------------------------------
create or replace function private.catalogue_videos_curation_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if coalesce(current_setting('encore.curator_edit', true), '') = 'on' then
    return new;
  end if;
  new.hidden := old.hidden;
  new.locked := old.locked;
  new.note := old.note;
  if old.locked then
    new.artist := old.artist;
    new.song := old.song;
    new.version_tags := old.version_tags;
    new.language := old.language;
  end if;
  return new;
end;
$$;

revoke all on function private.catalogue_videos_curation_guard() from public;

create trigger catalogue_videos_curation_guard before update on public.catalogue_videos
  for each row execute function private.catalogue_videos_curation_guard();

-- ---------------------------------------------------------------------------
-- Clients never meet hidden videos: the songs view ...
-- ---------------------------------------------------------------------------
create or replace view public.songs
with (security_invoker = true)
as
select
  v.video_id,
  v.song,
  v.artist,
  v.version_tags,
  v.raw_title,
  v.channel_id,
  c.title                      as channel_title,
  v.duration_seconds,
  v.language,
  v.thumbnail_url,
  v.source,
  v.channel_starred            as starred_channel,
  v.published_at
from public.catalogue_videos v
left join public.channels c on c.channel_id = v.channel_id
where v.embeddable and not v.hidden;

comment on view public.songs is
  'Embeddable, not hidden catalogue videos with channel title and starred flag. security_invoker; service_role only.';

-- ---------------------------------------------------------------------------
-- Shared query handling (search_catalogue and admin_search_catalogue)
-- ---------------------------------------------------------------------------

-- The query cut to 400 characters, split on whitespace, 1-character terms
-- dropped when longer ones exist, at most 6 terms, joined by single spaces.
create or replace function private.search_terms(p_query text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_terms text[];
begin
  select coalesce(array_agg(t.term order by t.n), '{}')
    into v_terms
    from regexp_split_to_table(btrim(left(coalesce(p_query, ''), 400)), '\s+')
         with ordinality as t(term, n)
   where t.term <> '';
  if exists (select 1 from unnest(v_terms) t where char_length(t) > 1) then
    select coalesce(array_agg(t order by n), '{}') into v_terms
      from unnest(v_terms) with ordinality as u(t, n)
     where char_length(t) > 1;
  end if;
  return array_to_string(v_terms[1:6], ' ');
end;
$$;

-- ILIKE pattern for the substring branch; null under 3 characters (trigrams
-- cannot narrow those down).
create or replace function private.search_like(p_q text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case when char_length(p_q) >= 3
    then '%' || replace(replace(replace(p_q, '\', '\\'), '%', '\%'), '_', '\_') || '%' end;
$$;

-- Every term as a prefix, ANDed: 'bohem rhap' -> 'bohem':* & 'rhap':*
create or replace function private.search_tsquery(p_q text)
returns tsquery
language sql
immutable
set search_path = ''
as $$
  select to_tsquery('simple', string_agg(format('''%s'':*', replace(replace(t.lexeme, '\', ''), '''', '''''')), ' & '))
  from unnest(to_tsvector('simple', p_q)) as t(lexeme, positions, weights)
  where replace(replace(t.lexeme, '\', ''), '''', '') <> '';
$$;

revoke all on function private.search_terms(text) from public;
revoke all on function private.search_like(text) from public;
revoke all on function private.search_tsquery(text) from public;
-- The admin functions run as service_role (security invoker) and use these.
grant usage on schema private to service_role;
grant execute on function private.search_terms(text), private.search_like(text),
  private.search_tsquery(text) to service_role;

-- ---------------------------------------------------------------------------
-- ... search_catalogue ...
-- (As in 0006, plus "not hidden", using the shared helpers.)
-- ---------------------------------------------------------------------------
create or replace function public.search_catalogue(
  p_query text default '',
  p_language text default 'any',
  p_limit integer default 30
)
returns setof public.songs
language plpgsql
stable
security definer
set search_path = ''
as $$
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
        where d.embeddable and not d.hidden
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
      where v.embeddable and not v.hidden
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
$$;

revoke all on function public.search_catalogue(text, text, integer) from public, anon, authenticated;
grant execute on function public.search_catalogue(text, text, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- ... get_songs ...
-- ---------------------------------------------------------------------------
create or replace function public.get_songs(p_video_ids text[])
returns setof public.songs
language plpgsql
stable
security definer
set search_path = ''
as $$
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
$$;

revoke all on function public.get_songs(text[]) from public, anon, authenticated;
grant execute on function public.get_songs(text[]) to authenticated;

-- ---------------------------------------------------------------------------
-- ... and add_to_queue: a hidden video is song_not_found. (As in 0005 apart
-- from that.) Songs already queued are not touched: start_next does not look
-- at hidden, so they still play.
-- ---------------------------------------------------------------------------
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

-- ===========================================================================
-- Admin functions: service_role ONLY (the admin pages run server-side with
-- the secret key). security invoker: they run with service_role's own
-- grants, so even if one were granted to a client by mistake, that client
-- has no SELECT on the catalogue and the function would fail.
-- Errors: 'invalid_edit' (with a detail) for a bad edit, 'song_not_found' for
-- an unknown video, 'unknown' (with a detail) for a bad argument.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- admin_search_catalogue: the same matching as search_catalogue, over every
-- row (hidden, unplayable, any length), with all curation columns, the
-- channel title, open failure reports and a total count for paging.
--   p_channel_id  null: any channel
--   p_language    'any' (or null), 'en', 'th', 'other', 'none' (no language)
--   p_state       'all', 'playable' (embeddable), 'unplayable', 'hidden',
--                 'locked', 'short_or_long' (known length outside 60-900 s)
--   p_limit       1-200 (default 50); p_offset 0-100000
-- With a query: best match first. Empty query: newest first.
-- ---------------------------------------------------------------------------
create or replace function public.admin_search_catalogue(
  p_query      text default '',
  p_channel_id text default null,
  p_language   text default 'any',
  p_state      text default 'all',
  p_limit      integer default 50,
  p_offset     integer default 0
)
returns table (
  video_id         text,
  channel_id       text,
  channel_title    text,
  channel_starred  boolean,
  raw_title        text,
  artist           text,
  song             text,
  version_tags     text[],
  duration_seconds integer,
  language         text,
  embeddable       boolean,
  hidden           boolean,
  locked           boolean,
  note             text,
  source           text,
  thumbnail_url    text,
  published_at     timestamptz,
  last_checked     timestamptz,
  created_at       timestamptz,
  updated_at       timestamptz,
  open_reports     integer,
  total_count      bigint
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_lang   text := nullif(coalesce(p_language, 'any'), 'any');
  v_state  text := coalesce(p_state, 'all');
  v_limit  integer := least(greatest(coalesce(p_limit, 50), 1), 200);
  v_offset integer := least(greatest(coalesce(p_offset, 0), 0), 100000);
  v_q      text := private.search_terms(p_query);
  v_lower  text;
  v_like   text;
  v_short  boolean;
  v_tsq    tsquery;
  v_old    text;
begin
  if v_lang is not null and v_lang not in ('en', 'th', 'other', 'none') then
    raise exception 'unknown' using detail = 'language must be any, en, th, other or none';
  end if;
  if v_state not in ('all', 'playable', 'unplayable', 'hidden', 'locked', 'short_or_long') then
    raise exception 'unknown' using detail = 'state must be all, playable, unplayable, hidden, locked or short_or_long';
  end if;

  v_lower := lower(v_q);
  v_like := private.search_like(v_q);
  v_short := v_like is null;
  v_tsq := private.search_tsquery(v_q);

  perform extensions.similarity('', '');
  v_old := current_setting('pg_trgm.word_similarity_threshold');
  perform set_config('pg_trgm.word_similarity_threshold', '0.4', true);

  return query
    select
      m.video_id, m.channel_id, m.channel_title, m.channel_starred, m.raw_title,
      m.artist, m.song, m.version_tags, m.duration_seconds, m.language,
      m.embeddable, m.hidden, m.locked, m.note, m.source, m.thumbnail_url,
      m.published_at, m.last_checked, m.created_at, m.updated_at,
      (select count(*)::integer from public.video_failure_reports f
        where f.video_id = m.video_id and f.checked_at is null),
      m.total_count
    from (
      select
        v.*, c.title as channel_title,
        case when v_q = '' then 0 else
          extensions.word_similarity(v_q, v.search_text)
          + case when v_tsq is not null and v.search_vector @@ v_tsq
                 then 0.5 + ts_rank_cd(v.search_vector, v_tsq) else 0 end
          + case when v_like is not null and v.search_text ilike v_like then 0.3 else 0 end
          + case when lower(v.song) = v_lower or lower(v.artist) = v_lower then 0.5 else 0 end
        end as score,
        count(*) over () as total_count
      from public.catalogue_videos v
      left join public.channels c on c.channel_id = v.channel_id
      where (p_channel_id is null or v.channel_id = p_channel_id)
        and (v_lang is null
             or (v_lang = 'none' and v.language is null)
             or v.language = v_lang)
        and case v_state
              when 'playable' then v.embeddable
              when 'unplayable' then not v.embeddable
              when 'hidden' then v.hidden
              when 'locked' then v.locked
              when 'short_or_long' then v.duration_seconds < 60 or v.duration_seconds > 900
              else true
            end
        and (
          v_q = ''
          or (v_like is not null and v.search_text ilike v_like)
          or (not v_short and v_q operator(extensions.<%) v.search_text)
          or (v_tsq is not null and v.search_vector @@ v_tsq)
        )
    ) m
    order by m.score desc, m.published_at desc nulls last, m.video_id
    limit v_limit offset v_offset;

  perform set_config('pg_trgm.word_similarity_threshold', v_old, true);
end;
$$;

-- ---------------------------------------------------------------------------
-- admin_channel_stats: one row per channel that has a channels row or any
-- videos (videos with no channel_id at all: one row with channel_id null).
--   videos    every row
--   playable  embeddable
--   usable    embeddable, not hidden, 60-900 s or unknown length (what search lists)
--   hidden    hidden
-- sync_* are null for a channel with no sync_state row (not synced; normal
-- for channels a curator added a video from).
-- ---------------------------------------------------------------------------
create or replace function public.admin_channel_stats()
returns table (
  channel_id       text,
  title            text,
  handle           text,
  language         text,
  starred          boolean,
  kids_safe        boolean,
  synced           boolean,
  sync_status      text,
  last_full_sync   timestamptz,
  last_refresh     timestamptz,
  last_error       text,
  videos           integer,
  playable         integer,
  usable           integer,
  hidden           integer
)
language sql
stable
security invoker
set search_path = ''
as $$
  with counts as (
    select
      v.channel_id,
      count(*)::integer as videos,
      count(*) filter (where v.embeddable)::integer as playable,
      count(*) filter (
        where v.embeddable and not v.hidden
          and (v.duration_seconds is null or v.duration_seconds between 60 and 900)
      )::integer as usable,
      count(*) filter (where v.hidden)::integer as hidden
    from public.catalogue_videos v
    group by v.channel_id
  )
  select
    coalesce(c.channel_id, k.channel_id),
    c.title, c.handle, c.language,
    coalesce(c.starred, false), coalesce(c.kids_safe, false),
    s.channel_id is not null,
    s.status, s.last_full_sync, s.last_refresh, s.last_error,
    coalesce(k.videos, 0), coalesce(k.playable, 0), coalesce(k.usable, 0), coalesce(k.hidden, 0)
  from public.channels c
  full join counts k on k.channel_id = c.channel_id
  left join public.sync_state s on s.channel_id = c.channel_id
  order by coalesce(c.starred, false) desc, coalesce(k.videos, 0) desc, 1;
$$;

-- ---------------------------------------------------------------------------
-- admin_duplicate_songs: groups of playable, not hidden videos with the same
-- normalised artist + song (lower case, punctuation removed, spaces
-- collapsed), largest groups first, so a curator can pick a preferred
-- version. One pass over the catalogue: tens of milliseconds at 30k rows.
-- Each group's videos come starred channel first, then newest.
-- ---------------------------------------------------------------------------
create or replace function public.admin_duplicate_songs(p_limit integer default 100)
returns table (
  song_key       text,
  artist         text,
  song           text,
  copies         integer,
  video_ids      text[],
  channel_titles text[],
  -- Each video's version tags joined with ', ' ('' for none), same order.
  version_tags_list text[]
)
language sql
stable
security invoker
set search_path = ''
as $$
  with keyed as (
    select
      v.video_id, v.artist, v.song, v.version_tags, v.published_at, v.channel_starred,
      c.title as channel_title,
      btrim(regexp_replace(
        regexp_replace(lower(coalesce(v.artist, '') || ' ' || v.song), '[[:punct:]]', ' ', 'g'),
        '\s+', ' ', 'g')) as song_key
    from public.catalogue_videos v
    left join public.channels c on c.channel_id = v.channel_id
    where v.embeddable and not v.hidden
  )
  select
    k.song_key,
    min(k.artist),
    min(k.song),
    count(*)::integer,
    array_agg(k.video_id order by k.channel_starred desc, k.published_at desc nulls last, k.video_id),
    array_agg(coalesce(k.channel_title, '') order by k.channel_starred desc, k.published_at desc nulls last, k.video_id),
    array_agg(array_to_string(k.version_tags, ', ') order by k.channel_starred desc, k.published_at desc nulls last, k.video_id)
  from keyed k
  where k.song_key <> ''
  group by k.song_key
  having count(*) > 1
  order by count(*) desc, k.song_key
  limit least(greatest(coalesce(p_limit, 100), 1), 500);
$$;

-- ---------------------------------------------------------------------------
-- admin_update_video(video_id, changes) -> the updated row (as
-- admin_search_catalogue returns it, total_count 1)
--
-- The one way to make a curator edit. p_changes is a JSON object; only the
-- keys present change:
--   artist (string or null), song (non-empty string), version_tags (array of
--   strings), language ('en' | 'th' | 'other' | null), hidden (bool),
--   locked (bool), note (string or null, <= 2000 chars)
-- Editing any of artist / song / version_tags / language also locks the row,
-- unless the same call sets "locked": false. Unknown keys: invalid_edit.
-- ---------------------------------------------------------------------------
create or replace function public.admin_update_video(p_video_id text, p_changes jsonb)
returns table (
  video_id         text,
  channel_id       text,
  channel_title    text,
  channel_starred  boolean,
  raw_title        text,
  artist           text,
  song             text,
  version_tags     text[],
  duration_seconds integer,
  language         text,
  embeddable       boolean,
  hidden           boolean,
  locked           boolean,
  note             text,
  source           text,
  thumbnail_url    text,
  published_at     timestamptz,
  last_checked     timestamptz,
  created_at       timestamptz,
  updated_at       timestamptz,
  open_reports     integer,
  total_count      bigint
)
language plpgsql
security invoker
set search_path = ''
as $$
#variable_conflict use_column
declare
  c        jsonb := coalesce(p_changes, '{}'::jsonb);
  v_bad    text;
  v_parsed boolean;
  v_lock   boolean;
begin
  if jsonb_typeof(c) <> 'object' then
    raise exception 'invalid_edit' using detail = 'changes must be a JSON object';
  end if;
  select string_agg(k, ', ') into v_bad
    from jsonb_object_keys(c) k
   where k not in ('artist', 'song', 'version_tags', 'language', 'hidden', 'locked', 'note');
  if v_bad is not null then
    raise exception 'invalid_edit' using detail = 'unknown keys: ' || v_bad;
  end if;
  if c ? 'song' and (jsonb_typeof(c->'song') <> 'string' or btrim(c->>'song') = '') then
    raise exception 'invalid_edit' using detail = 'song must be a non-empty string';
  end if;
  if c ? 'artist' and jsonb_typeof(c->'artist') not in ('string', 'null') then
    raise exception 'invalid_edit' using detail = 'artist must be a string or null';
  end if;
  if c ? 'version_tags' and (
       jsonb_typeof(c->'version_tags') <> 'array'
       or exists (select 1 from jsonb_array_elements(c->'version_tags') e where jsonb_typeof(e) <> 'string')
     ) then
    raise exception 'invalid_edit' using detail = 'version_tags must be an array of strings';
  end if;
  if c ? 'language' and not (jsonb_typeof(c->'language') = 'null' or c->>'language' in ('en', 'th', 'other')) then
    raise exception 'invalid_edit' using detail = 'language must be en, th, other or null';
  end if;
  if c ? 'hidden' and jsonb_typeof(c->'hidden') <> 'boolean' then
    raise exception 'invalid_edit' using detail = 'hidden must be true or false';
  end if;
  if c ? 'locked' and jsonb_typeof(c->'locked') <> 'boolean' then
    raise exception 'invalid_edit' using detail = 'locked must be true or false';
  end if;
  if c ? 'note' and (jsonb_typeof(c->'note') not in ('string', 'null') or char_length(c->>'note') > 2000) then
    raise exception 'invalid_edit' using detail = 'note must be a string of at most 2000 characters, or null';
  end if;

  v_parsed := c ?| array['artist', 'song', 'version_tags', 'language'];
  v_lock := case when c ? 'locked' then (c->>'locked')::boolean when v_parsed then true end;

  perform set_config('encore.curator_edit', 'on', true);
  update public.catalogue_videos v set
    artist       = case when c ? 'artist' then nullif(btrim(c->>'artist'), '') else v.artist end,
    song         = case when c ? 'song' then btrim(c->>'song') else v.song end,
    version_tags = case when c ? 'version_tags'
                        then array(select jsonb_array_elements_text(c->'version_tags'))
                        else v.version_tags end,
    language     = case when c ? 'language' then c->>'language' else v.language end,
    hidden       = case when c ? 'hidden' then (c->>'hidden')::boolean else v.hidden end,
    note         = case when c ? 'note' then c->>'note' else v.note end,
    locked       = coalesce(v_lock, v.locked)
  where v.video_id = p_video_id;
  if not found then
    perform set_config('encore.curator_edit', '', true);
    raise exception 'song_not_found';
  end if;
  perform set_config('encore.curator_edit', '', true);

  return query
    select
      v.video_id, v.channel_id, ch.title, v.channel_starred, v.raw_title, v.artist,
      v.song, v.version_tags, v.duration_seconds, v.language, v.embeddable, v.hidden,
      v.locked, v.note, v.source, v.thumbnail_url, v.published_at, v.last_checked,
      v.created_at, v.updated_at,
      (select count(*)::integer from public.video_failure_reports f
        where f.video_id = v.video_id and f.checked_at is null),
      1::bigint
    from public.catalogue_videos v
    left join public.channels ch on ch.channel_id = v.channel_id
    where v.video_id = p_video_id;
end;
$$;

revoke all on function public.admin_search_catalogue(text, text, text, text, integer, integer) from public, anon, authenticated;
revoke all on function public.admin_channel_stats() from public, anon, authenticated;
revoke all on function public.admin_duplicate_songs(integer) from public, anon, authenticated;
revoke all on function public.admin_update_video(text, jsonb) from public, anon, authenticated;
grant execute on function public.admin_search_catalogue(text, text, text, text, integer, integer) to service_role;
grant execute on function public.admin_channel_stats() to service_role;
grant execute on function public.admin_duplicate_songs(integer) to service_role;
grant execute on function public.admin_update_video(text, jsonb) to service_role;
