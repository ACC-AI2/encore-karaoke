-- Encore 0006: catalogue search (decision 6, 6c) and the quota counters.

set search_path = public, extensions;

-- ---------------------------------------------------------------------------
-- search_catalogue(query, language, limit) -> songs
--
-- Who: a participant of a live room (not_joined otherwise). Clients have no
-- direct SELECT on the catalogue; this and room_snapshot are the only ways in.
--
-- The query is cut to 400 characters before any regex, split on whitespace,
-- 1-character terms are dropped when there are longer ones, and at most 6
-- terms are kept.
--
-- Candidates are rows matching any of:
--   * substring (ILIKE '%q%')       trigram GIN index; exact text, Thai inside words
--   * word similarity (q <% text)   trigram GIN index; typos (threshold 0.4)
--   * full-text prefix (@@ 'w':*)   tsvector GIN index; word order free
-- Queries under 3 characters use the full-text prefix only (trigrams cannot
-- narrow them). Only videos of 60-900 seconds (or unknown length) are listed:
-- Shorts and hour-long compilations stay in the catalogue, queueable by link,
-- but out of search. Ranked: starred channels first, then match quality, then
-- newest. Empty query: the default list (starred first, newest first) from
-- catalogue_videos_default_list_idx.
--
-- pg_trgm's threshold is set with set_config inside the body, not with a
-- function-level SET: Supabase's postgres role is not a superuser, and
-- CREATE FUNCTION ... SET pg_trgm.<x> fails with "permission denied to set
-- parameter" in a session where pg_trgm's library is not loaded yet. The
-- previous value is restored before returning.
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
  v_terms text[];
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

  -- Terms: cut first (no regex over unbounded input), split, drop 1-character
  -- terms when longer ones exist, keep 6.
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
  v_q := array_to_string(v_terms[1:6], ' ');

  if v_q = '' then
    return query
      select
        v.video_id, v.song, v.artist, v.version_tags, v.raw_title, v.channel_id,
        c.title, v.duration_seconds, v.language, v.thumbnail_url, v.source,
        v.channel_starred, v.published_at
      from (
        select d.*
        from public.catalogue_videos d
        where d.embeddable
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
  -- Under 3 characters trigrams cannot narrow anything down (each branch
  -- would scan the whole index), so a 1-2 character query is a word-prefix
  -- search only: v_like stays null and the <% branch is skipped below.
  v_short := char_length(v_q) < 3;
  if not v_short then
    v_like := '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  end if;
  -- Every term as a prefix, ANDed: 'bohem rhap' -> 'bohem':* & 'rhap':*
  select to_tsquery('simple', string_agg(format('''%s'':*', replace(replace(t.lexeme, '\', ''), '''', '''''')), ' & '))
    into v_tsq
    from unnest(to_tsvector('simple', v_q)) as t(lexeme, positions, weights)
   where replace(replace(t.lexeme, '\', ''), '''', '') <> '';

  -- Load pg_trgm in this session before touching its setting, then set the
  -- word-similarity threshold for this query only.
  perform extensions.similarity('', '');
  v_old := current_setting('pg_trgm.word_similarity_threshold');
  perform set_config('pg_trgm.word_similarity_threshold', '0.4', true);

  -- One pass over the table. The three candidate predicates are ORed so the
  -- planner can combine the two GIN indexes with a BitmapOr. Output: same
  -- columns, same order as the songs view.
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
      where v.embeddable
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
-- get_songs(video_ids) -> songs for those ids, in the order given
--
-- For phones showing songs by id (favourites, a pasted link's result, a
-- fallback search's ids) without client SELECT on the catalogue. Embeddable
-- only (unknown or unplayable ids are left out); any length, since link-added
-- Shorts stay queueable. At most 100 ids; duplicates keep their first place.
-- Same gate as search_catalogue: a participant of a live room.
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
    where v.embeddable
    order by wanted.ord;
end;
$$;

revoke all on function public.get_songs(text[]) from public, anon, authenticated;
grant execute on function public.get_songs(text[]) to authenticated;

-- ---------------------------------------------------------------------------
-- record_api_usage(kind, count) -> today's new total for that kind
--
-- `day` is the YouTube quota day: quotas reset at midnight Pacific time, so
-- the date is taken in America/Los_Angeles, not UTC or the household's zone. count = 0
-- reads the current total without changing it. Service role only (worker and
-- Next.js server routes).
-- ---------------------------------------------------------------------------
create or replace function public.record_api_usage(p_kind text, p_count integer)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_total integer;
begin
  if p_kind is null or p_kind not in ('units', 'search') then
    raise exception 'unknown' using detail = 'kind must be units or search';
  end if;
  if p_count is null or p_count < 0 or p_count > 100000 then
    raise exception 'unknown' using detail = 'count must be between 0 and 100000';
  end if;
  insert into public.api_usage as u (day, kind, count)
  values ((now() at time zone 'America/Los_Angeles')::date, p_kind, p_count)
  on conflict (day, kind) do update set count = u.count + excluded.count
  returning u.count into v_total;
  return v_total;
end;
$$;

revoke all on function public.record_api_usage(text, integer) from public, anon, authenticated;
grant execute on function public.record_api_usage(text, integer) to service_role;

-- ---------------------------------------------------------------------------
-- consume_user_quota(user, kind, limit) -> the device's new count for today,
-- or null when it had already reached p_limit (nothing is counted then).
--
-- One atomic statement: insert-or-increment, where the increment only happens
-- below the limit. Concurrent calls at the limit serialise on the row, and
-- exactly one of them gets the last unit. Same Pacific quota day as
-- record_api_usage. It takes a caller-supplied user id, so it is service_role
-- ONLY (the Next.js routes pass the verified auth user).
-- ---------------------------------------------------------------------------
create or replace function public.consume_user_quota(p_user uuid, p_kind text, p_limit integer)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_user is null then
    raise exception 'unknown' using detail = 'user is required';
  end if;
  if p_kind is null or p_kind not in ('search', 'resolve') then
    raise exception 'unknown' using detail = 'kind must be search or resolve';
  end if;
  if p_limit is null or p_limit < 1 then
    return null;
  end if;
  insert into public.api_user_usage as u (day, user_id, kind, count)
  values ((now() at time zone 'America/Los_Angeles')::date, p_user, p_kind, 1)
  on conflict (day, user_id, kind) do update
    set count = u.count + 1
    where u.count < p_limit
  returning u.count into v_count;
  return v_count;
end;
$$;

revoke all on function public.consume_user_quota(uuid, text, integer) from public, anon, authenticated;
grant execute on function public.consume_user_quota(uuid, text, integer) to service_role;
