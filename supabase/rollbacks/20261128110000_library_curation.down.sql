-- Down for 0009 (library curation).
--
-- DESTROYS CURATION DATA: every hidden flag, lock and note is dropped, so
-- hidden videos reappear in search and locked edits can be overwritten by the
-- next sync. Refuses to run while any video has source 'manual' (the old
-- check constraint does not allow it): decide what those rows should become
-- first. Needs the owner's go-ahead anywhere real.
--
-- The functions, view and index below are restored exactly as migrations
-- 0002, 0005 and 0006 define them (generated from those files).

do $$
begin
  if exists (select 1 from public.catalogue_videos where source = 'manual') then
    raise exception 'catalogue_videos has source = ''manual'' rows; change or remove them before rolling back 0009';
  end if;
end;
$$;

drop function if exists public.admin_update_video(text, jsonb);
drop function if exists public.admin_duplicate_songs(integer);
drop function if exists public.admin_channel_stats();
drop function if exists public.admin_search_catalogue(text, text, text, text, integer, integer);

-- From 0006.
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

-- From 0005.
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
  v_position   numeric;
  v_item       public.queue_items;
begin
  v_me := private.enter_room(p_room_id, array['tv', 'host', 'guest']);
  select r.* into v_room from public.rooms r where r.id = p_room_id;

  if v_room.locked and v_me.role = 'guest' then
    raise exception 'room_locked';
  end if;

  select v.embeddable into v_embeddable from public.catalogue_videos v where v.video_id = v_video;
  if not found then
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

revoke usage on schema private from service_role;
drop function if exists private.search_tsquery(text);
drop function if exists private.search_like(text);
drop function if exists private.search_terms(text);

-- From 0002.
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
where v.embeddable;

comment on view public.songs is
  'Embeddable catalogue videos with channel title and starred flag. security_invoker; service_role only.';

drop index if exists public.catalogue_videos_locked_idx;
drop index if exists public.catalogue_videos_hidden_idx;
drop index if exists public.catalogue_videos_newest_all_idx;
drop index if exists public.catalogue_videos_default_list_idx;
-- From 0002.
create index catalogue_videos_default_list_idx
  on public.catalogue_videos (channel_starred desc, published_at desc nulls last, video_id)
  where embeddable and (duration_seconds is null or duration_seconds between 60 and 900);

drop trigger if exists catalogue_videos_curation_guard on public.catalogue_videos;
drop function if exists private.catalogue_videos_curation_guard();

alter table public.catalogue_videos drop constraint catalogue_videos_source_check;
alter table public.catalogue_videos add constraint catalogue_videos_source_check
  check (source in ('sync', 'search', 'link'));

alter table public.catalogue_videos
  drop column note,
  drop column locked,
  drop column hidden;
