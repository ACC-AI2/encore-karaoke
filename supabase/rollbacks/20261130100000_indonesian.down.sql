-- Down for 0017: Indonesian is no longer a language. Restores the three
-- language check constraints as 0002 made them, 0014's search_catalogue and
-- 0010's admin_search_catalogue and private.curator_update.
--
-- Refuses to run (raises, changing nothing) while any row says 'id': a
-- catalogue video, a channel, or a saved YouTube search. To rewrite them on
-- purpose, run it in a session with
--     set encore.down_discards_data = 'yes';
--
-- DATA, stated plainly (with that setting):
--   * Every catalogue video and channel with language 'id' becomes 'other'
--     (what the worker called Indonesian before 0017), hand-edited (locked)
--     videos included. Which songs were Indonesian is forgotten.
--   * Every saved YouTube search made with the Indonesian filter
--     (search_fallbacks.language = 'id') is DELETED; searching it again costs
--     quota.
-- Roll the app back with it: an app built with 0017 offers 'id', which these
-- functions refuse. Development use; anywhere real, take a backup and get
-- the owner's go-ahead first.

set search_path = public, extensions;
set local lock_timeout = '5s';

do $$
declare
  v_videos   bigint;
  v_channels bigint;
  v_searches bigint;
begin
  select count(*) into v_videos from public.catalogue_videos where language = 'id';
  select count(*) into v_channels from public.channels where language = 'id';
  select count(*) into v_searches from public.search_fallbacks where language = 'id';
  if v_videos + v_channels + v_searches > 0
     and coalesce(current_setting('encore.down_discards_data', true), '') <> 'yes' then
    raise exception '0017 data would be rewritten: % Indonesian videos, % Indonesian channels, % saved Indonesian searches (set encore.down_discards_data = ''yes'' to make them other and delete the searches)',
      v_videos, v_channels, v_searches;
  end if;
end;
$$;

-- The curation guard keeps a locked row's language unless this is a curator edit.
select set_config('encore.curator_edit', 'on', true);
update public.catalogue_videos set language = 'other' where language = 'id';
select set_config('encore.curator_edit', '', true);
update public.channels set language = 'other' where language = 'id';
delete from public.search_fallbacks where language = 'id';

alter table public.catalogue_videos
  drop constraint catalogue_videos_language_check,
  add constraint catalogue_videos_language_check
    check (language in ('en', 'th', 'other'));

alter table public.channels
  drop constraint channels_language_check,
  add constraint channels_language_check
    check (language in ('en', 'th', 'other'));

alter table public.search_fallbacks
  drop constraint search_fallbacks_language_check,
  add constraint search_fallbacks_language_check
    check (language in ('en', 'th', 'other', 'any'));

-- search_catalogue: 0014's definition (20261129100000_library_files.sql).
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

-- admin_search_catalogue: 0010's definition (20261128120000_admin_bulk_and_link_songs.sql).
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

-- private.curator_update: 0010's definition (20261128120000_admin_bulk_and_link_songs.sql).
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
