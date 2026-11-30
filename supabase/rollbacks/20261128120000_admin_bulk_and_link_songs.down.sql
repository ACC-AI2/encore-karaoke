-- Down for 0010: restores 0009's definitions (generated from that file) and
-- drops the bulk edit, admin_end_room and the curator_update helper.
--
-- Data is kept: rows a curator promoted to source 'manual' stay 'manual'
-- (0009 allows it). After rollback, pasted 'link' songs are searchable again.

drop function if exists public.admin_end_room(uuid);
drop function if exists public.admin_update_videos(text[], jsonb);
revoke execute on function private.end_room_now(uuid) from service_role;

-- From 0009.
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

drop function if exists private.curator_update(text[], jsonb);

-- From 0009.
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

-- From 0009.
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

-- From 0009.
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

drop index if exists public.catalogue_videos_pasted_idx;
drop index if exists public.catalogue_videos_default_list_idx;
-- From 0009.
create index catalogue_videos_default_list_idx
  on public.catalogue_videos (channel_starred desc, published_at desc nulls last, video_id)
  where embeddable and not hidden
    and (duration_seconds is null or duration_seconds between 60 and 900);

-- From 0009.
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

revoke all on function public.admin_update_video(text, jsonb) from public, anon, authenticated;
grant execute on function public.admin_update_video(text, jsonb) to service_role;
