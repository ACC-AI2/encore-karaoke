-- Encore 0012: reactions and the crowd score.
--
-- 1. reactions: one row per emoji tap. Written only by send_reaction(room,
--    emoji); members of the room read them under the usual membership rule,
--    and the table is in supabase_realtime: screens hear a reaction as an
--    INSERT event. Never part of room_snapshot.
--    * Rate limits: 4 per participant in any 2 seconds (sustained 2 a second,
--      a burst of 4), and, as a backstop, 20 per room in any second. Both
--      are counted from reactions rows by index, under a per-room advisory
--      lock, so parallel senders cannot overshoot either. Nothing here
--      updates rooms or participants (both are in the publication, and
--      every update there makes every screen refetch).
--    * Retention: every send_reaction deletes up to 200 rows (any room)
--      older than 2 minutes. Reactions are transient (not replayed after a
--      reconnect), the rate limit needs 2 seconds of history, so 2 minutes
--      is plenty. Worst case, a 50-person room tapping flat out holds
--      50 x 2/s x 120 s = 12,000 rows; a normal party a few hundred. Rows
--      left when every room goes quiet are swept by the next reaction
--      anywhere, and go with their room otherwise (cascade).
--      The deletes reach the WAL and so Realtime. Our client listens for
--      INSERTs only, but any signed-in client could subscribe to DELETEs on
--      this table: RLS does not apply to deletes, so it would get them for
--      every room, carrying the primary key alone (a random uuid, and the
--      timing). Accepted risk: nothing about a room or a person is in it.
-- 2. song_ratings: one 1-5 score per participant per item, written only by
--    rate_song(item, score); no client access. The aggregate lives on
--    queue_items (crowd_score numeric(2,1), the mean to one decimal, and
--    rating_count), so a change reaches screens through the existing
--    Realtime path. Those two columns are the broadcast trigger and a cache:
--    room_snapshot computes crowdScore and ratingCount from song_ratings
--    itself, so a vote that did not broadcast still shows on everyone's
--    next snapshot, and history is always right. room_snapshot adds
--    myRating, the caller's own score.
--    * Window: while the item plays; once done, until the song after it
--      (the next item to start) finishes; with nothing after it, 10 minutes
--      from its end (a song that starts later does not reopen it). Skipped,
--      failed, waiting and removed items: never. Ended room: room_ended.
--    * The device that added the item (participant_id) and the tv cannot
--      rate it. Rating again replaces; the same score again is a no-op that
--      writes nothing (no queue_items update, no Realtime event). A changed
--      score that leaves rating_count and the rounded mean as they were
--      updates song_ratings only (the rater's client refetches its own
--      myRating after the call).
--    * Rate limit: 3 changed or new scores per participant in any 3 seconds
--      (sustained 1 a second, a burst of 3), across items: too_fast, for
--      that caller only. Within it, a rating is always stored.
--    * Broadcast ceiling: at most 10 queue_items updates per room in any 2
--      seconds. Over it, the rating is stored but the queue_items UPDATE
--      (the Realtime event) is skipped; the next snapshot for any reason
--      shows it. It never refuses, so colluding devices cannot block anyone
--      else's vote. It counts only events that did broadcast, so it limits
--      exactly what it is for (Realtime volume).
--    * Both are counted from rating_events, an unpublished table of recent
--      changes (song_ratings can't show them: re-rating one item rewrites
--      one row). Each call deletes the participant's own expired events, so
--      the table holds at most 3 rows per participant.
--    * Locks: the membership check runs once before any lock, so a removed
--      device or a stranger never locks the room row. Then the room row FOR
--      SHARE (the order advance_queue and skip_song use: room, then items),
--      so a rating and a song change never interleave; raters do not block
--      one another on the room. Then the item FOR NO KEY UPDATE, so
--      concurrent raters recompute the aggregate one at a time and none is
--      lost. Then a per-room advisory lock for the limiter counts.
--    * remove_participant (replaced here, as in 0011 otherwise) also
--      withdraws the removed guest's ratings on items still open to rating
--      and recomputes those items' scores. Closed items keep them (history).
-- 3. queue_items.crowd_score was reserved by 0003 as smallint 0-100 and
--    never written. It becomes numeric(2,1) 1-5. The migration refuses to
--    run if any row has a value (so no data is rewritten silently).
--
-- Removed devices and non-members are refused by every new function (the
-- same checks and order as enter_room: room_not_found, not_joined, removed,
-- room_ended). anon can execute nothing new.
--
-- Who may call what: see supabase/README.md.

set search_path = public, extensions;
-- Fail fast instead of queuing every room RPC behind a blocked DDL lock.
set local lock_timeout = '5s';

-- ===========================================================================
-- 3. queue_items: the aggregate columns
-- ===========================================================================
do $$
begin
  if exists (select 1 from public.queue_items where crowd_score is not null) then
    raise exception 'queue_items.crowd_score has values; 0012 expects the unused 0003 column'
      using hint = 'Nothing writes crowd_score before 0012. Inspect those rows before applying.';
  end if;
end;
$$;

alter table public.queue_items drop constraint queue_items_crowd_score_check;
alter table public.queue_items alter column crowd_score type numeric(2, 1) using null;
alter table public.queue_items
  add constraint queue_items_crowd_score_check check (crowd_score between 1 and 5),
  add column rating_count integer not null default 0 check (rating_count >= 0);

-- ===========================================================================
-- Tables
-- ===========================================================================
create table public.reactions (
  id             uuid primary key default gen_random_uuid(),
  room_id        uuid not null,
  participant_id uuid not null,
  -- The song playing when it was sent (rooms.current_item_id, itself
  -- FK-checked). No FK of its own: inserts at party rate should not take a
  -- key-share lock on the playing item that rate_song and advance_queue lock.
  item_id        uuid,
  emoji          text not null check (emoji in ('👏', '🔥', '😍', '😂', '🎉', '🙌')),
  created_at     timestamptz not null default now(),
  -- Through participants, not rooms: deleting a room still cascades (room ->
  -- participants -> reactions), and an insert never locks the room row that
  -- every room RPC takes FOR UPDATE.
  constraint reactions_participant_fk foreign key (participant_id, room_id)
    references public.participants (id, room_id) on delete cascade
);

-- send_reaction's rate limits (and the participants cascade).
create index reactions_participant_recent_idx on public.reactions (participant_id, created_at);
create index reactions_room_recent_idx on public.reactions (room_id, created_at);
-- The retention sweep.
create index reactions_created_idx on public.reactions (created_at);

create table public.song_ratings (
  item_id        uuid not null references public.queue_items (id) on delete cascade,
  participant_id uuid not null references public.participants (id) on delete cascade,
  score          smallint not null check (score between 1 and 5),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  primary key (item_id, participant_id)
);

-- For the participants cascade.
create index song_ratings_participant_idx on public.song_ratings (participant_id);

create trigger song_ratings_touch before update on public.song_ratings
  for each row execute function private.touch_updated_at();

-- rate_song's limiter: one row per accepted change, kept for the window only.
-- Not in Realtime; no client access.
create table public.rating_events (
  id             bigint generated always as identity primary key,
  room_id        uuid not null,
  participant_id uuid not null,
  at             timestamptz not null default now(),
  -- Whether this change updated queue_items (the broadcast ceiling counts these).
  broadcast      boolean not null,
  constraint rating_events_participant_fk foreign key (participant_id, room_id)
    references public.participants (id, room_id) on delete cascade
);

create index rating_events_participant_idx on public.rating_events (participant_id, at);
create index rating_events_room_idx on public.rating_events (room_id, at);

-- Supabase's default privileges granted everything to the API roles: take it
-- back. Clients may SELECT reactions (under RLS, for Realtime); nothing else.
revoke all on table public.reactions, public.song_ratings, public.rating_events
  from public, anon, authenticated;
grant select on table public.reactions to authenticated;
grant select, insert, update, delete on table public.reactions, public.song_ratings, public.rating_events
  to service_role;
-- rating_events' identity sequence got the same default grants (as in 0004).
revoke all on sequence public.rating_events_id_seq from public, anon, authenticated;
grant usage, select on sequence public.rating_events_id_seq to service_role;

alter table public.reactions     enable row level security;
alter table public.song_ratings  enable row level security;
alter table public.rating_events enable row level security;

-- Members of the room, not removed (my_room_ids, as for rooms and queue_items).
create policy reactions_select_joined on public.reactions
  for select to authenticated
  using (room_id in (select private.my_room_ids()));
-- song_ratings, rating_events: no policies, no client rows.

-- Realtime (as in 0007: guarded, harmless to re-run).
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    raise notice 'supabase_realtime publication not found; skipping';
    return;
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'reactions'
  ) then
    alter publication supabase_realtime add table public.reactions;
  end if;
end;
$$;

-- ===========================================================================
-- Helpers
-- ===========================================================================

-- enter_room's checks in enter_room's order (room_not_found, not_joined,
-- removed, room_ended), without its FOR UPDATE and without touching the
-- room: for the calls a party makes often (reactions, ratings, reports),
-- which must not make every screen refetch. Returns the caller's row.
create or replace function private.live_member(p_room uuid)
returns public.participants
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid  uuid := auth.uid();
  v_room public.rooms;
  v_me   public.participants;
begin
  select r.* into v_room from public.rooms r where r.id = p_room;
  if not found then
    raise exception 'room_not_found';
  end if;
  if v_uid is null then
    raise exception 'not_joined';
  end if;
  select p.* into v_me from public.participants p
  where p.room_id = p_room and p.user_id = v_uid;
  if not found then
    raise exception 'not_joined';
  end if;
  if v_me.removed_at is not null then
    raise exception 'removed';
  end if;
  if not private.room_is_live(v_room.status, v_room.last_activity_at) then
    raise exception 'room_ended';
  end if;
  return v_me;
end;
$$;

-- Can this item be rated now? See the header (window). The song after a
-- done item is the next one to start: started_at at or after its ended_at
-- (equal when advance_queue moved straight on, in one transaction).
-- restart_song does not move started_at.
create or replace function private.rating_open(p_item public.queue_items)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when p_item.status = 'playing' then true
    when p_item.status <> 'done' or p_item.ended_at is null then false
    else coalesce(
      (select n.status = 'playing' and n.started_at < p_item.ended_at + interval '10 minutes'
         from public.queue_items n
        where n.room_id = p_item.room_id and n.id <> p_item.id
          and n.started_at >= p_item.ended_at
        order by n.started_at, n.id
        limit 1),
      now() < p_item.ended_at + interval '10 minutes')
  end;
$$;

revoke all on function private.live_member(uuid) from public;
revoke all on function private.rating_open(public.queue_items) from public;

-- ===========================================================================
-- 1. send_reaction
-- ===========================================================================

-- Any member of an open room (lobby: not_allowed). Bad emoji: unknown. Over
-- 4 in 2 seconds from this participant, or 20 in a second from the whole
-- room: too_fast (refused taps are not stored, so not counted).
create function public.send_reaction(p_room_id uuid, p_emoji text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_burst  constant integer  := 4;
  c_window constant interval := interval '2 seconds';
  c_room   constant integer  := 20; -- per room per second

  c_keep   constant interval := interval '2 minutes';
  v_me     public.participants;
  v_room   public.rooms;
begin
  if p_emoji is null or p_emoji not in ('👏', '🔥', '😍', '😂', '🎉', '🙌') then
    raise exception 'unknown' using detail = 'emoji must be one of the reaction set';
  end if;
  v_me := private.live_member(p_room_id);
  select r.* into v_room from public.rooms r where r.id = p_room_id;
  if v_room.status <> 'open' then
    raise exception 'not_allowed' using detail = 'open the room first';
  end if;

  -- A room's taps are counted one at a time, so parallel taps cannot slip
  -- past either limit. (Taken after the membership checks: strangers never
  -- get to the lock. Held for one insert and a bounded delete.)
  perform pg_advisory_xact_lock(hashtextextended('encore.reactions:' || p_room_id::text, 0));
  if (
    select count(*) from (
      select 1 from public.reactions x
      where x.participant_id = v_me.id and x.created_at > now() - c_window
      limit c_burst
    ) recent
  ) >= c_burst then
    raise exception 'too_fast';
  end if;
  if (
    select count(*) from (
      select 1 from public.reactions x
      where x.room_id = p_room_id and x.created_at > now() - interval '1 second'
      limit c_room
    ) recent
  ) >= c_room then
    raise exception 'too_fast' using detail = 'the room is reacting too fast';
  end if;

  insert into public.reactions (room_id, participant_id, item_id, emoji)
  values (p_room_id, v_me.id, v_room.current_item_id, p_emoji);

  -- Retention, a bounded batch per call; rows another call is deleting are skipped.
  delete from public.reactions x
   where x.id in (
     select y.id from public.reactions y
     where y.created_at < now() - c_keep
     order by y.created_at
     limit 200
     for update skip locked
   );
end;
$$;

-- ===========================================================================
-- 2. rate_song
-- ===========================================================================

-- p_score 1-5 (anything else: unknown). Unknown item: not_joined (as for an
-- item in someone else's room, so a stranger learns nothing). Then the room
-- checks (live_member's), then: the tv, the adder, or outside the window:
-- rating_closed. The same score again: nothing. More than 3 changes in 3
-- seconds from this participant: too_fast. Over the room's broadcast
-- ceiling: stored, not broadcast.
create function public.rate_song(p_item_id uuid, p_score integer)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_burst   constant integer  := 3;
  c_window  constant interval := interval '3 seconds';
  c_room    constant integer  := 10; -- broadcasts per room per 2 seconds
  v_room_id uuid;
  v_me      public.participants;
  v_item    public.queue_items;
  v_old     smallint;
  v_sent    integer := 0;
begin
  if p_score is null or p_score not between 1 and 5 then
    raise exception 'unknown' using detail = 'score must be 1 to 5';
  end if;
  select q.room_id into v_room_id from public.queue_items q where q.id = p_item_id;
  if not found then
    raise exception 'not_joined';
  end if;

  -- A cheap filter before any lock: removed devices and strangers stop here.
  perform private.live_member(v_room_id);
  -- Room first (see the header): advance_queue and skip_song hold it FOR
  -- UPDATE while they move the queue on, so the window is read settled.
  perform 1 from public.rooms r where r.id = v_room_id for share;
  v_me := private.live_member(v_room_id);
  if v_me.role = 'tv' then
    raise exception 'rating_closed' using detail = 'the tv does not rate';
  end if;

  select q.* into v_item from public.queue_items q where q.id = p_item_id for no key update;
  if v_item.participant_id = v_me.id then
    raise exception 'rating_closed' using detail = 'your own song';
  end if;
  if not private.rating_open(v_item) then
    raise exception 'rating_closed';
  end if;

  select s.score into v_old from public.song_ratings s
  where s.item_id = p_item_id and s.participant_id = v_me.id;
  if v_old = p_score then
    return; -- nothing changes: no write, so no event for every screen
  end if;

  -- A room's changes are counted one at a time (after the item lock: the
  -- lock order stays room, item). A participant belongs to one room, so
  -- this serialises its changes across items too.
  perform pg_advisory_xact_lock(hashtextextended('encore.ratings:' || v_room_id::text, 0));
  delete from public.rating_events e
   where e.participant_id = v_me.id and e.at <= now() - c_window;
  if (select count(*) from public.rating_events e where e.participant_id = v_me.id) >= c_burst then
    raise exception 'too_fast';
  end if;

  insert into public.song_ratings as s (item_id, participant_id, score)
  values (p_item_id, v_me.id, p_score)
  on conflict (item_id, participant_id) do update set score = excluded.score;

  -- Broadcast only under the room's ceiling, and only when what screens show
  -- changes. Otherwise the stored vote waits for the next snapshot.
  if (
    select count(*) from (
      select 1 from public.rating_events e
      where e.room_id = v_room_id and e.broadcast and e.at > now() - interval '2 seconds'
      limit c_room
    ) recent
  ) < c_room then
    update public.queue_items q
       set crowd_score = a.mean, rating_count = a.n
      from (
        select round(avg(s.score), 1) as mean, count(*)::integer as n
        from public.song_ratings s where s.item_id = p_item_id
      ) a
     where q.id = p_item_id
       and (q.rating_count is distinct from a.n or q.crowd_score is distinct from a.mean);
    get diagnostics v_sent = row_count;
  end if;
  insert into public.rating_events (room_id, participant_id, broadcast)
  values (v_room_id, v_me.id, v_sent > 0);
end;
$$;

-- ===========================================================================
-- remove_participant: as in 0011, and the removed guest's ratings on items
-- still open to rating are withdrawn, their scores recomputed (one UPDATE
-- per affected item). Ratings of closed items stay.
-- ===========================================================================
create or replace function public.remove_participant(p_room_id uuid, p_participant_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_target public.participants;
  v_items  uuid[];
begin
  perform private.enter_room(p_room_id, array['tv', 'host']);
  select p.* into v_target from public.participants p
  where p.id = p_participant_id and p.room_id = p_room_id
  for update;
  if not found or v_target.removed_at is not null then
    return;
  end if;
  if v_target.role <> 'guest' then
    raise exception 'not_allowed' using detail = 'only guests can be removed';
  end if;

  update public.queue_items
     set status = 'removed', ended_at = now()
   where room_id = p_room_id and participant_id = v_target.id and status = 'queued';
  update public.participants set removed_at = now() where id = v_target.id;

  -- Under the room lock (enter_room), so the windows are settled.
  with gone as (
    delete from public.song_ratings s
     using public.queue_items q
     where s.participant_id = v_target.id and q.id = s.item_id and private.rating_open(q)
    returning s.item_id
  )
  select array_agg(distinct g.item_id) into v_items from gone g;
  if v_items is not null then
    update public.queue_items q
       set crowd_score  = (select round(avg(s.score), 1) from public.song_ratings s where s.item_id = q.id),
           rating_count = (select count(*)::integer from public.song_ratings s where s.item_id = q.id)
     where q.id = any (v_items);
  end if;
end;
$$;

-- ===========================================================================
-- room_snapshot: items carry crowdScore and ratingCount (computed from
-- song_ratings) and the caller's myRating (as in 0011 otherwise).
-- ===========================================================================
create or replace function public.room_snapshot(p_room_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid  uuid := auth.uid();
  v_room public.rooms;
  v_me   public.participants;
  v_live boolean;
begin
  select r.* into v_room from public.rooms r where r.id = p_room_id;
  if not found then
    raise exception 'room_not_found';
  end if;
  select p.* into v_me from public.participants p
  where p.room_id = p_room_id and p.user_id = v_uid;
  if v_uid is null or not found then
    raise exception 'not_joined';
  end if;
  if v_me.removed_at is not null then
    raise exception 'removed';
  end if;
  v_live := private.room_is_live(v_room.status, v_room.last_activity_at);

  return (
    with people as (
      select p.*, private.participant_json(p) as j
      from public.participants p
      where p.room_id = p_room_id and p.removed_at is null
    ),
    items as (
      select q.*, jsonb_build_object(
        'id', q.id, 'roomId', q.room_id,
        'song', jsonb_build_object(
          'videoId', v.video_id, 'song', v.song, 'artist', v.artist,
          'versionTags', to_jsonb(v.version_tags), 'rawTitle', v.raw_title,
          'channelId', v.channel_id, 'channelTitle', c.title,
          'durationSeconds', v.duration_seconds, 'language', v.language,
          'thumbnailUrl', v.thumbnail_url, 'source', v.source,
          'starredChannel', v.channel_starred
        ),
        'participantId', q.participant_id, 'singerName', q.singer_name,
        'position', q.position, 'status', q.status, 'createdAt', q.created_at,
        'startedAt', q.started_at,
        'crowdScore', agg.mean, 'ratingCount', agg.n,
        'myRating', mine.score
      ) as j
      from public.queue_items q
      join public.catalogue_videos v on v.video_id = q.video_id
      left join public.channels c on c.channel_id = v.channel_id
      left join public.song_ratings mine on mine.item_id = q.id and mine.participant_id = v_me.id
      -- From song_ratings, not the queue_items cache (see the header): one
      -- lookup per item on song_ratings' primary key (item_id, participant_id).
      cross join lateral (
        select round(avg(s.score), 1) as mean, count(*)::integer as n
        from public.song_ratings s where s.item_id = q.id
      ) agg
      where q.room_id = p_room_id and q.status <> 'removed'
    ),
    recent as (
      select i.j, i.ended_at, i.updated_at, i.id
      from items i
      where i.status in ('done', 'skipped', 'failed')
      order by coalesce(i.ended_at, i.updated_at) desc, i.id
      limit 100
    )
    select jsonb_build_object(
      'room', jsonb_build_object(
        'id', v_room.id, 'code', v_room.code, 'themeId', v_room.theme_id,
        'status', case when v_live then v_room.status else 'ended' end,
        'locked', v_room.locked,
        'currentItemId', case when v_live then v_room.current_item_id end,
        'playback', case when v_live then v_room.playback else 'idle' end,
        'restartNonce', v_room.restart_nonce
      ),
      'me', (select j from people where id = v_me.id),
      'participants', coalesce(
        (select jsonb_agg(j order by joined_at, id) from people), '[]'::jsonb),
      'queue', coalesce(
        (select jsonb_agg(j order by (status = 'playing') desc, position, created_at, id)
           from items where status in ('playing', 'queued')), '[]'::jsonb),
      'history', coalesce(
        (select jsonb_agg(j order by coalesce(ended_at, updated_at) desc, id) from recent),
        '[]'::jsonb)
    )
  );
end;
$$;

-- ===========================================================================
-- Execute privileges (room_snapshot was replaced in place and keeps 0005's).
-- ===========================================================================
revoke all on function public.send_reaction(uuid, text) from public, anon, authenticated;
revoke all on function public.rate_song(uuid, integer) from public, anon, authenticated;
grant execute on function public.send_reaction(uuid, text) to authenticated;
grant execute on function public.rate_song(uuid, integer) to authenticated;
