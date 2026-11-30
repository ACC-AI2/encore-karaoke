-- Encore 0010: bulk curation, admin_end_room, and pasted links out of search.
--
-- 1. admin_update_videos(ids, changes): the bulk form of admin_update_video,
--    one transaction, at most 1,000 ids, same rules. Both now go through
--    private.curator_update, so the rules cannot drift apart.
-- 2. admin_end_room(room): end_room for the admin pages, atomically.
-- 3. admin_duplicate_songs: song-length videos only (60-900 s or unknown).
-- 4. A curator edit may set source to 'manual', but only on a 'link' or
--    'search' row (promoting a guest-pasted or fallback song into the
--    library). 'manual' -> 'manual' is accepted as a no-op; anything else is
--    invalid_edit.
-- 5. SECURITY: a source = 'link' row is created by any party guest through
--    the resolve route, for any YouTube video. It no longer appears in anyone's
--    search_catalogue (query or default list, whose index predicate changes
--    too). get_songs, the songs view and add_to_queue still take it by id, so
--    the person who pasted it can queue it. 'search' rows (fallback results)
--    stay searchable. admin_search_catalogue gains p_state = 'pasted'.
-- 6. The curation guard keeps source = 'manual' when a later sync upsert
--    tries to write 'sync' (or anything else). Other source changes by the
--    worker (link -> sync when a starred channel syncs the video) are as before.

set search_path = public, extensions;

-- ---------------------------------------------------------------------------
-- 6. The guard (as in 0009, plus sticky 'manual')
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
  -- A curator's 'manual' is kept when a sync later meets the same video.
  if old.source = 'manual' then
    new.source := 'manual';
  end if;
  if old.locked then
    new.artist := old.artist;
    new.song := old.song;
    new.version_tags := old.version_tags;
    new.language := old.language;
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. Search leaves pasted links out (as in 0009, plus source <> 'link').
-- The default-list index predicate must match the empty-query path exactly.
-- ---------------------------------------------------------------------------
drop index public.catalogue_videos_default_list_idx;
create index catalogue_videos_default_list_idx
  on public.catalogue_videos (channel_starred desc, published_at desc nulls last, video_id)
  where embeddable and not hidden and source <> 'link'
    and (duration_seconds is null or duration_seconds between 60 and 900);

-- Curators review pasted songs: admin_search_catalogue(p_state => 'pasted').
create index catalogue_videos_pasted_idx
  on public.catalogue_videos (published_at desc nulls last, video_id) where source = 'link';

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
$$;

revoke all on function public.search_catalogue(text, text, integer) from public, anon, authenticated;
grant execute on function public.search_catalogue(text, text, integer) to authenticated;

-- (As in 0009, plus p_state 'pasted' = source 'link'.)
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
  if v_state not in ('all', 'playable', 'unplayable', 'hidden', 'locked', 'short_or_long', 'pasted') then
    raise exception 'unknown' using detail = 'state must be all, playable, unplayable, hidden, locked, short_or_long or pasted';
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
              when 'pasted' then v.source = 'link'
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
-- 3. Duplicates: song-length videos only (as in 0009, plus the length filter)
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
      and (v.duration_seconds is null or v.duration_seconds between 60 and 900)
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
-- 1 and 4. Curator edits
--
-- private.curator_update(ids, changes) -> rows changed. Validates p_changes
-- (keys: artist, song, version_tags, language, hidden, locked, note, source),
-- then updates every listed row under the curator-edit flag and clears it.
-- Rules:
--   * only the keys present change;
--   * editing artist / song / version_tags / language locks the rows, unless
--     the same call sets "locked": false;
--   * "source" may only be "manual", and only when every listed row that
--     exists is currently 'link', 'search' or already 'manual';
--   * at most 1,000 ids; unknown ids are skipped (not counted).
-- Errors: invalid_edit (with a detail).
-- ---------------------------------------------------------------------------
create or replace function private.curator_update(p_ids text[], p_changes jsonb)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  c        jsonb := coalesce(p_changes, '{}'::jsonb);
  v_ids    text[] := coalesce(p_ids, '{}');
  v_bad    text;
  v_parsed boolean;
  v_lock   boolean;
  v_count  integer;
begin
  if cardinality(v_ids) > 1000 then
    raise exception 'invalid_edit' using detail = 'at most 1000 video ids';
  end if;
  if jsonb_typeof(c) <> 'object' then
    raise exception 'invalid_edit' using detail = 'changes must be a JSON object';
  end if;
  select string_agg(k, ', ') into v_bad
    from jsonb_object_keys(c) k
   where k not in ('artist', 'song', 'version_tags', 'language', 'hidden', 'locked', 'note', 'source');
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
  if c ? 'source' then
    if jsonb_typeof(c->'source') <> 'string' or c->>'source' <> 'manual' then
      raise exception 'invalid_edit' using detail = 'source can only be set to manual';
    end if;
    select string_agg(v.video_id || ' (' || v.source || ')', ', ') into v_bad
      from public.catalogue_videos v
     where v.video_id = any (v_ids) and v.source not in ('link', 'search', 'manual');
    if v_bad is not null then
      raise exception 'invalid_edit' using detail = 'only link or search songs can become manual: ' || v_bad;
    end if;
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
    source       = case when c ? 'source' then 'manual' else v.source end,
    locked       = coalesce(v_lock, v.locked)
  where v.video_id = any (v_ids);
  get diagnostics v_count = row_count;
  perform set_config('encore.curator_edit', '', true);
  return v_count;
end;
$$;

revoke all on function private.curator_update(text[], jsonb) from public;
grant execute on function private.curator_update(text[], jsonb) to service_role;

-- admin_update_video: same signature and result as 0009; now through
-- private.curator_update (so it also accepts "source": "manual").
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
begin
  if private.curator_update(array[p_video_id], p_changes) = 0 then
    raise exception 'song_not_found';
  end if;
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

-- admin_update_videos(ids, changes) -> number of rows changed (unknown ids
-- skipped). One transaction: any invalid change or a disallowed source
-- promotion changes nothing.
create or replace function public.admin_update_videos(p_video_ids text[], p_changes jsonb)
returns integer
language sql
security invoker
set search_path = ''
as $$
  select private.curator_update(p_video_ids, p_changes);
$$;

-- ---------------------------------------------------------------------------
-- 2. admin_end_room(room): what end_room does, for the admin pages, in one
-- statement: lock the room, record the playing song as done, end it.
-- Ending an ended room is a no-op. Unknown room: room_not_found.
-- ---------------------------------------------------------------------------
create or replace function public.admin_end_room(p_room_id uuid)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  perform 1 from public.rooms r where r.id = p_room_id for update;
  if not found then
    raise exception 'room_not_found';
  end if;
  perform private.end_room_now(p_room_id);
end;
$$;

grant execute on function private.end_room_now(uuid) to service_role;

revoke all on function public.admin_update_video(text, jsonb) from public, anon, authenticated;
revoke all on function public.admin_update_videos(text[], jsonb) from public, anon, authenticated;
revoke all on function public.admin_end_room(uuid) from public, anon, authenticated;
revoke all on function public.admin_search_catalogue(text, text, text, text, integer, integer) from public, anon, authenticated;
revoke all on function public.admin_duplicate_songs(integer) from public, anon, authenticated;
grant execute on function public.admin_update_video(text, jsonb) to service_role;
grant execute on function public.admin_update_videos(text[], jsonb) to service_role;
grant execute on function public.admin_end_room(uuid) to service_role;
grant execute on function public.admin_search_catalogue(text, text, text, text, integer, integer) to service_role;
grant execute on function public.admin_duplicate_songs(integer) to service_role;
