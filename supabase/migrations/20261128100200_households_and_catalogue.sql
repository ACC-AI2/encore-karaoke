-- Encore 0002: households and the song catalogue (docs/ARCHITECTURE.md).
-- Column names are a contract with src/lib/youtube/ and worker/: do not rename.

set search_path = public, extensions;

-- ---------------------------------------------------------------------------
-- households (decision 9: the column exists from day one, one seeded row)
-- ---------------------------------------------------------------------------
create table public.households (
  id            uuid primary key default gen_random_uuid(),
  name          text not null check (char_length(btrim(name)) between 1 and 80),
  settings      jsonb not null default '{}'::jsonb check (jsonb_typeof(settings) = 'object'),
  default_theme text check (default_theme ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  created_at    timestamptz not null default now()
);

comment on table public.households is
  'One household for now (decision 9). Rooms and channels belong to one.';

-- The single household. Its id is fixed so code and later migrations can name it.
insert into public.households (id, name)
values ('00000000-0000-4000-8000-000000000001', 'Home');

-- ---------------------------------------------------------------------------
-- channels: YouTube channels known to the catalogue.
-- Starring and syncing are separate: `starred` drives search ranking; a
-- sync_state row is what makes the worker sync a channel.
-- ---------------------------------------------------------------------------
create table public.channels (
  channel_id    text primary key check (channel_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  title         text,
  handle        text,
  thumbnail_url text,
  -- The channel's default language: a hint for title parsing.
  language      text check (language in ('en', 'th', 'other')),
  starred       boolean not null default false,
  kids_safe     boolean not null default false,
  household_id  uuid not null default '00000000-0000-4000-8000-000000000001'
                references public.households (id) on delete cascade,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create index channels_starred_idx on public.channels (channel_id) where starred;

create trigger channels_touch before update on public.channels
  for each row execute function private.touch_updated_at();

-- ---------------------------------------------------------------------------
-- catalogue_videos: every karaoke video we know about
-- ---------------------------------------------------------------------------
create table public.catalogue_videos (
  video_id         text primary key check (video_id ~ '^[A-Za-z0-9_-]{11}$'),
  -- Deliberately no FK to channels: live-search and pasted-link videos can come
  -- from channels we have never stored. songs/search left-join channels.
  channel_id       text,
  raw_title        text not null,
  artist           text,
  -- Parsed song name; the parser falls back to the cleaned raw title (6b).
  song             text not null,
  version_tags     text[] not null default '{}',
  duration_seconds integer check (duration_seconds >= 0),
  language         text check (language in ('en', 'th', 'other')),
  embeddable       boolean not null default true,
  thumbnail_url    text,
  source           text not null default 'sync' check (source in ('sync', 'search', 'link')),
  published_at     timestamptz,
  last_checked     timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  -- Copy of channels.starred, kept by triggers (below), so the default list
  -- and search ranking can use an index instead of joining channels first.
  -- Writers never set it.
  channel_starred  boolean not null default false,
  -- Search columns (decision 6, 6c). `simple` config: no stemming, works on
  -- any script; Thai has no word breaks, so trigram on search_text carries it.
  search_text      text generated always as (
                     coalesce(artist, '') || ' ' || song || ' ' || raw_title
                   ) stored,
  search_vector    tsvector generated always as (
                     setweight(to_tsvector('simple'::regconfig, coalesce(artist, '')), 'A')
                     || setweight(to_tsvector('simple'::regconfig, song), 'A')
                     || setweight(to_tsvector('simple'::regconfig, raw_title), 'C')
                   ) stored
);

create index catalogue_videos_search_vector_idx
  on public.catalogue_videos using gin (search_vector);
create index catalogue_videos_search_trgm_idx
  on public.catalogue_videos using gin (search_text gin_trgm_ops);
create index catalogue_videos_channel_idx
  on public.catalogue_videos (channel_id, published_at desc);
-- The empty-query list: starred channels first, newest first, searchable
-- lengths only. The predicate must match search_catalogue's exactly.
create index catalogue_videos_default_list_idx
  on public.catalogue_videos (channel_starred desc, published_at desc nulls last, video_id)
  where embeddable and (duration_seconds is null or duration_seconds between 60 and 900);

create trigger catalogue_videos_touch before update on public.catalogue_videos
  for each row execute function private.touch_updated_at();

-- channel_starred follows channels.starred.
create or replace function private.catalogue_videos_set_starred()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.channel_starred := coalesce(
    (select c.starred from public.channels c where c.channel_id = new.channel_id), false);
  return new;
end;
$$;

create trigger catalogue_videos_starred before insert or update of channel_id
  on public.catalogue_videos
  for each row execute function private.catalogue_videos_set_starred();

create or replace function private.channels_propagate_starred()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    update public.catalogue_videos set channel_starred = false
     where channel_id = old.channel_id and channel_starred;
    return old;
  end if;
  update public.catalogue_videos set channel_starred = new.starred
   where channel_id = new.channel_id and channel_starred is distinct from new.starred;
  return new;
end;
$$;

create trigger channels_starred_propagate after insert or update of starred or delete
  on public.channels
  for each row execute function private.channels_propagate_starred();

revoke all on function private.catalogue_videos_set_starred() from public;
revoke all on function private.channels_propagate_starred() from public;

-- ---------------------------------------------------------------------------
-- sync_state: one row per channel being synced by worker/ (decision 6a)
-- ---------------------------------------------------------------------------
create table public.sync_state (
  channel_id          text primary key references public.channels (channel_id) on delete cascade,
  uploads_playlist_id text,
  next_page_token     text,
  status              text not null default 'pending'
                      check (status in ('pending', 'syncing', 'synced', 'error')),
  videos_seen         integer not null default 0 check (videos_seen >= 0),
  last_full_sync      timestamptz,
  last_refresh        timestamptz,
  last_error          text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index sync_state_status_idx on public.sync_state (status);

create trigger sync_state_touch before update on public.sync_state
  for each row execute function private.touch_updated_at();

-- ---------------------------------------------------------------------------
-- search_fallbacks: live YouTube searches already paid for, never repeated
-- ---------------------------------------------------------------------------
create table public.search_fallbacks (
  query_norm text not null check (char_length(query_norm) between 1 and 200),
  language   text not null default 'any' check (language in ('en', 'th', 'other', 'any')),
  video_ids  text[] not null default '{}',
  fetched_at timestamptz not null default now(),
  primary key (query_norm, language)
);

-- ---------------------------------------------------------------------------
-- api_usage: the daily YouTube quota log and guard. `day` is the quota day,
-- which YouTube resets at midnight Pacific time (see record_api_usage).
-- ---------------------------------------------------------------------------
create table public.api_usage (
  day   date not null,
  kind  text not null check (kind in ('units', 'search')),
  count integer not null default 0 check (count >= 0),
  primary key (day, kind)
);

-- ---------------------------------------------------------------------------
-- api_user_usage: per-device daily counts for the YouTube routes (live
-- search, link resolve), same Pacific quota day. See consume_user_quota.
-- ---------------------------------------------------------------------------
create table public.api_user_usage (
  day     date not null,
  user_id uuid not null,
  kind    text not null check (kind in ('search', 'resolve')),
  count   integer not null default 0 check (count >= 0),
  primary key (day, user_id, kind)
);

-- ---------------------------------------------------------------------------
-- songs: the embeddable catalogue, shaped like the Song type in
-- src/lib/room/types.ts. security_invoker so the caller's own grants and RLS
-- on catalogue_videos and channels apply (a definer view would bypass RLS).
-- Server-side only (service_role): clients read songs through
-- search_catalogue and room_snapshot.
-- ---------------------------------------------------------------------------
create view public.songs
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
