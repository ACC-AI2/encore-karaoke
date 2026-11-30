-- Encore 0003: rooms, room_secrets, participants, queue_items.
-- Clients never write these tables directly (decision 2); see 0005 for the RPCs.

set search_path = public, extensions;

-- ---------------------------------------------------------------------------
-- rooms
-- ---------------------------------------------------------------------------
create table public.rooms (
  id              uuid primary key default gen_random_uuid(),
  -- Four letters from an alphabet without lookalikes (no I, L, O).
  code            text not null check (code ~ '^[ABCDEFGHJKMNPQRSTUVWXYZ]{4}$'),
  household_id    uuid not null default '00000000-0000-4000-8000-000000000001'
                  references public.households (id) on delete cascade,
  theme_id        text not null check (theme_id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  status          text not null default 'lobby' check (status in ('lobby', 'open', 'ended')),
  locked          boolean not null default false,
  current_item_id uuid,
  playback        text not null default 'idle' check (playback in ('idle', 'playing', 'paused')),
  restart_nonce   integer not null default 0 check (restart_nonce >= 0),
  -- auth.uid() of the TV that created it. No FK into auth.users on purpose:
  -- room history should outlive an anonymous user being cleaned up.
  created_by      uuid not null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  opened_at       timestamptz,
  ended_at        timestamptz,
  -- Bumped by every write RPC and every join. A room with no activity for 12
  -- hours counts as ended everywhere (see private.room_is_live), and
  -- create_room marks such rooms ended so their codes free up.
  last_activity_at timestamptz not null default now(),
  -- Something is current exactly when playback is not idle.
  constraint rooms_current_matches_playback
    check ((current_item_id is null) = (playback = 'idle')),
  constraint rooms_ended_is_frozen
    check (status <> 'ended' or (ended_at is not null and current_item_id is null))
);

-- Codes are reused once a room ends; unique only among live rooms.
create unique index rooms_live_code_key on public.rooms (code) where status <> 'ended';
create index rooms_code_idx on public.rooms (code, created_at desc);
-- create_room's sweep for rooms idle for 12 hours.
create index rooms_idle_idx on public.rooms (last_activity_at) where status <> 'ended';

create trigger rooms_touch before update on public.rooms
  for each row execute function private.touch_updated_at();

-- ---------------------------------------------------------------------------
-- room_secrets: the host key. No client access at all (no grants, no policies).
-- ---------------------------------------------------------------------------
create table public.room_secrets (
  room_id    uuid primary key references public.rooms (id) on delete cascade,
  host_key   text not null check (char_length(host_key) >= 32),
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- participants: one row per device per room
-- ---------------------------------------------------------------------------
create table public.participants (
  id           uuid primary key default gen_random_uuid(),
  room_id      uuid not null references public.rooms (id) on delete cascade,
  user_id      uuid not null,
  display_name text not null check (
                 char_length(display_name) between 1 and 30
                 and display_name = btrim(display_name)
                 and display_name !~ '[[:cntrl:]]'
               ),
  avatar       text not null check (avatar ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$'),
  colour       text not null check (
                 colour ~* '^(#[0-9a-f]{3}|#[0-9a-f]{4}|#[0-9a-f]{6}|#[0-9a-f]{8}|[a-z]{3,20}|(rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([0-9a-z.,%/ +-]{1,48}\))$'
               ),
  role         text not null default 'guest' check (role in ('tv', 'host', 'guest')),
  joined_at    timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint participants_room_user_key unique (room_id, user_id),
  -- Target for queue_items' composite FK (participant must be in the same room).
  constraint participants_id_room_key unique (id, room_id)
);

-- RLS helper looks rooms up by the caller's user id.
create index participants_user_idx on public.participants (user_id, room_id);

create trigger participants_touch before update on public.participants
  for each row execute function private.touch_updated_at();

-- ---------------------------------------------------------------------------
-- queue_items
-- ---------------------------------------------------------------------------
create table public.queue_items (
  id             uuid primary key default gen_random_uuid(),
  room_id        uuid not null references public.rooms (id) on delete cascade,
  -- restrict: a video that was ever queued stays in the catalogue (mark it
  -- embeddable = false instead of deleting it) so history keeps its title.
  video_id       text not null references public.catalogue_videos (video_id)
                 on update cascade on delete restrict,
  participant_id uuid not null,
  singer_name    text not null check (char_length(singer_name) between 1 and 30),
  -- Fractional sort key for cheap reorder; renormalised by move_queue_item.
  position       numeric not null,
  -- 'removed' is a soft delete (remove_queue_item): an UPDATE, which Realtime
  -- can filter by room and check against RLS, unlike a DELETE.
  status         text not null default 'queued'
                 check (status in ('queued', 'playing', 'done', 'skipped', 'failed', 'removed')),
  crowd_score    smallint check (crowd_score between 0 and 100),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  started_at     timestamptz,
  ended_at       timestamptz,
  constraint queue_items_participant_fk foreign key (participant_id, room_id)
    references public.participants (id, room_id) on delete cascade,
  constraint queue_items_id_room_key unique (id, room_id)
);

create index queue_items_room_order_idx on public.queue_items (room_id, status, position);
-- At most one playing item per room.
create unique index queue_items_one_playing_key
  on public.queue_items (room_id) where status = 'playing';
-- Same singer cannot have the same video waiting twice (already_queued).
create unique index queue_items_no_duplicate_waiting_key
  on public.queue_items (room_id, participant_id, video_id) where status = 'queued';
create index queue_items_video_idx on public.queue_items (video_id);

create trigger queue_items_touch before update on public.queue_items
  for each row execute function private.touch_updated_at();

-- The room's current item must be one of its own items.
alter table public.rooms
  add constraint rooms_current_item_fk foreign key (current_item_id, id)
  references public.queue_items (id, room_id);

-- ---------------------------------------------------------------------------
-- video_failure_reports: the TV saying "this video would not play here".
-- A client RPC never changes global catalogue state (anyone can be a tv), so
-- advance_queue(..., 'failed') files a report instead of touching
-- catalogue_videos.embeddable. The worker re-checks reported videos against
-- the YouTube API, flips embeddable itself and sets checked_at. The reporting
-- room refuses the video for the rest of its life either way (it failed on
-- that TV); other rooms follow the catalogue.
-- No client access (service_role only).
-- ---------------------------------------------------------------------------
create table public.video_failure_reports (
  id          uuid primary key default gen_random_uuid(),
  video_id    text not null references public.catalogue_videos (video_id)
              on update cascade on delete cascade,
  room_id     uuid references public.rooms (id) on delete set null,
  reported_by uuid not null,
  reported_at timestamptz not null default now(),
  checked_at  timestamptz
);

-- The worker's to-do list.
create index video_failure_reports_unchecked_idx
  on public.video_failure_reports (video_id) where checked_at is null;
-- The per-room refusal in add_to_queue and start_next.
create index video_failure_reports_room_idx
  on public.video_failure_reports (room_id, video_id);

-- ---------------------------------------------------------------------------
-- room_code_misses: failed code-taking attempts per device, for the rate
-- limit in join_room, claim_host and claim_tv (10 misses in 10 minutes). A miss is an
-- unknown or ended room code, or a wrong host key; successes are not stored.
-- No client access.
-- ---------------------------------------------------------------------------
create table public.room_code_misses (
  id         bigint generated always as identity primary key,
  user_id    uuid not null,
  kind       text not null check (kind in ('code', 'host_key')),
  missed_at  timestamptz not null default now()
);

create index room_code_misses_user_idx on public.room_code_misses (user_id, missed_at);
create index room_code_misses_age_idx on public.room_code_misses (missed_at);

-- create_room's caps look rooms up by creator.
create index rooms_created_by_idx on public.rooms (created_by, created_at);
