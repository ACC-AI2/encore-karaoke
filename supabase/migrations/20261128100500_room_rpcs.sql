-- Encore 0005: room RPCs (decision 2: every write goes through these).
--
-- All are security definer with search_path = '' (everything schema-qualified),
-- check the caller via auth.uid(), and raise errors whose MESSAGE is exactly a
-- RoomErrorCode from src/lib/room/types.ts. Malformed arguments that only a
-- buggy client could send (bad enum value, bad theme id) raise 'unknown' with
-- a DETAIL saying which argument.
--
-- Exception: join_room, claim_host, claim_tv and peek_room take a room code, are
-- rate-limited, and must keep the record of a miss, so they RETURN
-- {"ok": false, "error": code} instead of raising (a raise would roll the
-- record back). See "Code-guessing rate limit" below.
--
-- No function here that a client can call changes global catalogue state.
--
-- Locking: every mutating RPC locks the room row (SELECT ... FOR UPDATE)
-- before touching anything else in the room, so concurrent calls on one room
-- run one after another and lock order is always room -> items.
--
-- Activity: every write RPC and every join bumps rooms.last_activity_at (an
-- UPDATE of the room row, so screens also get one room event per change). A
-- room idle for 12 hours counts as ended everywhere.
--
-- Limits: 50 participants per room (room_full); 10 waiting songs per guest
-- and 200 per room (queue_full); 20 rooms created per device per 24 hours
-- (too_many_rooms); one live room per tv device.

set search_path = public, extensions;

-- ===========================================================================
-- Private helpers (not executable by clients)
-- ===========================================================================

create or replace function private.normalise_code(p_code text)
returns text
language sql
immutable
set search_path = ''
as $$
  select upper(regexp_replace(left(coalesce(p_code, ''), 40), '\s', '', 'g'));
$$;

-- Trims and collapses whitespace in a display name.
create or replace function private.clean_name(p_display_name text)
returns text
language sql
immutable
set search_path = ''
as $$
  select btrim(regexp_replace(left(coalesce(p_display_name, ''), 200), '\s+', ' ', 'g'));
$$;

-- Null when the join profile is valid; else 'invalid_name' (display name) or
-- 'invalid_profile' (avatar or colour).
create or replace function private.profile_error(p_display_name text, p_avatar text, p_colour text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when char_length(private.clean_name(p_display_name)) not between 1 and 30
      or private.clean_name(p_display_name) ~ '[[:cntrl:]]' then 'invalid_name'
    when p_avatar is null or p_avatar !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$' then 'invalid_profile'
    when p_colour is null or p_colour !~* '^(#[0-9a-f]{3}|#[0-9a-f]{4}|#[0-9a-f]{6}|#[0-9a-f]{8}|[a-z]{3,20}|(rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([0-9a-z.,%/ +-]{1,48}\))$' then 'invalid_profile'
  end;
$$;

-- Participant row -> the Participant type in src/lib/room/types.ts.
create or replace function private.participant_json(p public.participants)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p.id, 'roomId', p.room_id, 'userId', p.user_id,
    'displayName', p.display_name, 'avatar', p.avatar,
    'colour', p.colour, 'role', p.role
  );
$$;

create or replace function private.refusal(p_error text)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object('ok', false, 'error', p_error);
$$;

create or replace function private.check_theme(p_theme text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_theme is null or p_theme !~ '^[a-z0-9][a-z0-9-]{0,39}$' then
    raise exception 'unknown' using detail = 'theme id must match ^[a-z0-9][a-z0-9-]{0,39}$';
  end if;
  return p_theme;
end;
$$;

-- Live = not ended and active in the last 12 hours.
create or replace function private.room_is_live(p_status text, p_last_activity_at timestamptz)
returns boolean
language sql
stable
set search_path = ''
as $$
  select p_status <> 'ended' and p_last_activity_at > now() - interval '12 hours';
$$;

-- Is this device a participant of some live room? (The gate for reading the
-- catalogue: search_catalogue, get_songs.)
create or replace function private.in_live_room(p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_uid is not null and exists (
    select 1
    from public.participants p
    join public.rooms r on r.id = p.room_id
    where p.user_id = p_uid
      and private.room_is_live(r.status, r.last_activity_at)
  );
$$;

create or replace function private.touch_room(p_room uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.rooms set last_activity_at = now() where id = p_room;
$$;

-- Ends a room now. The playing song (if any) is recorded as done; waiting
-- songs stay 'queued' for the recap. The caller holds the room lock.
create or replace function private.end_room_now(p_room uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.queue_items q
     set status = 'done', ended_at = now()
    from public.rooms r
   where r.id = p_room and q.id = r.current_item_id;
  update public.rooms
     set status = 'ended', ended_at = now(), current_item_id = null,
         playback = 'idle', locked = true
   where id = p_room and status <> 'ended';
end;
$$;

-- Marks up to 50 idle rooms ended so their codes free up. Rooms another
-- transaction holds are skipped (they are in use, so not idle).
create or replace function private.sweep_idle_rooms()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  for v_id in
    select r.id from public.rooms r
    where r.status <> 'ended' and r.last_activity_at < now() - interval '12 hours'
    order by r.last_activity_at
    limit 50
    for update skip locked
  loop
    perform private.end_room_now(v_id);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- Code-guessing rate limit. Room codes are 4 letters on a public URL, so a
-- device gets 10 misses (unknown/ended code, wrong host key) per 10 minutes
-- across join_room, claim_host and claim_tv.
--
-- Mechanism: PostgREST runs each RPC in one transaction and any RAISE rolls
-- the whole transaction back, which would erase the miss we just recorded.
-- So these functions do not raise for expected refusals: they record the miss
-- and RETURN {"ok": false, "error": "<code>"}, and the transaction commits.
-- Each call takes a per-device advisory lock first so parallel guesses from
-- one device are counted one after another.
-- ---------------------------------------------------------------------------
create or replace function private.lock_code_attempts(p_uid uuid)
returns void
language sql
set search_path = ''
as $$
  select pg_advisory_xact_lock(hashtextextended('encore.code_attempts:' || p_uid::text, 0));
$$;

create or replace function private.too_many_code_misses(p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select count(*) >= 10
  from public.room_code_misses m
  where m.user_id = p_uid and m.missed_at > now() - interval '10 minutes';
$$;

create or replace function private.record_code_miss(p_uid uuid, p_kind text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.room_code_misses (user_id, kind) values (p_uid, p_kind);
  -- Housekeeping, now and then: misses older than a day count for nothing.
  if random() < 0.02 then
    delete from public.room_code_misses where missed_at < now() - interval '1 day';
  end if;
end;
$$;

-- Resolves a code to its live room (locked), without raising.
-- miss: null on success, else 'room_ended' (the code's room ended, or went
-- idle, in the last 12 hours: a guest's stale tab) or 'room_not_found'.
create or replace function private.resolve_code(p_code text, out room_id uuid, out miss text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code   text := private.normalise_code(p_code);
  v_status text;
  v_active timestamptz;
begin
  if v_code !~ '^[ABCDEFGHJKMNPQRSTUVWXYZ]{4}$' then
    miss := 'room_not_found';
    return;
  end if;
  select r.id, r.status, r.last_activity_at into room_id, v_status, v_active
  from public.rooms r
  where r.code = v_code and r.status <> 'ended'
  for update;
  if room_id is not null and private.room_is_live(v_status, v_active) then
    return;
  end if;
  if room_id is not null then
    -- Idle: counts as ended.
    room_id := null;
    miss := 'room_ended';
    return;
  end if;
  if exists (
    select 1 from public.rooms r
    where r.code = v_code and r.status = 'ended' and r.ended_at > now() - interval '12 hours'
  ) then
    miss := 'room_ended';
  else
    miss := 'room_not_found';
  end if;
end;
$$;

create or replace function private.host_key_matches(p_room uuid, p_key text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  -- Compare digests, not the keys: the comparison time then depends on the
  -- hashes, which reveals nothing usable about the stored key.
  select coalesce((
    select sha256(convert_to(coalesce(p_key, ''), 'UTF8')) = sha256(convert_to(s.host_key, 'UTF8'))
    from public.room_secrets s where s.room_id = p_room
  ), false);
$$;

-- room_full when the caller is not yet in the room and it has 50 people.
create or replace function private.room_full_for(p_room uuid, p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select not exists (select 1 from public.participants p where p.room_id = p_room and p.user_id = p_uid)
     and (select count(*) from public.participants p where p.room_id = p_room) >= 50;
$$;

-- Locks the room, checks the caller is a participant with one of p_roles,
-- bumps the room's activity, and returns the caller's participant row.
-- Check order (so a non-member learns nothing about a room's state):
-- room_not_found, not_joined, room_ended (ended or idle), not_allowed.
create or replace function private.enter_room(
  p_room uuid,
  p_roles text[],
  p_allow_ended boolean default false
)
returns public.participants
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid  uuid := auth.uid();
  v_room public.rooms;
  v_me   public.participants;
begin
  select r.* into v_room from public.rooms r where r.id = p_room for update;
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
  if not private.room_is_live(v_room.status, v_room.last_activity_at) and not p_allow_ended then
    raise exception 'room_ended';
  end if;
  if not (v_me.role = any (p_roles)) then
    raise exception 'not_allowed';
  end if;
  if v_room.status <> 'ended' then
    perform private.touch_room(p_room);
  end if;
  return v_me;
end;
$$;

-- Ends the current item (if any) with p_status. The caller holds the room lock.
create or replace function private.finish_current(p_room uuid, p_status text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item uuid;
begin
  select r.current_item_id into v_item from public.rooms r where r.id = p_room;
  if v_item is not null then
    update public.queue_items
       set status = p_status, ended_at = now()
     where id = v_item;
  end if;
  return v_item;
end;
$$;

-- Can this room play this video? Not when the catalogue says it cannot be
-- embedded, and never once this room's tv has reported it failing (even
-- after the worker has re-checked it: it failed on this TV).
create or replace function private.playable_in_room(p_video_id text, p_room uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select v.embeddable from public.catalogue_videos v where v.video_id = p_video_id), false)
     and not exists (
       select 1 from public.video_failure_reports f
       where f.room_id = p_room and f.video_id = p_video_id
     );
$$;

-- Starts the first queued item this room can play, marking any unplayable
-- ones in front of it 'failed' (they would only fail on the TV). Goes idle
-- when nothing is left. The caller holds the room lock and has already
-- finished the previous item. Returns the new current item id.
create or replace function private.start_next(p_room uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_next public.queue_items;
begin
  loop
    select q.* into v_next
    from public.queue_items q
    where q.room_id = p_room and q.status = 'queued'
    order by q.position, q.created_at, q.id
    limit 1
    for update;
    exit when not found;

    if private.playable_in_room(v_next.video_id, p_room) then
      update public.queue_items
         set status = 'playing', started_at = now()
       where id = v_next.id;
      update public.rooms
         set current_item_id = v_next.id, playback = 'playing'
       where id = p_room;
      return v_next.id;
    end if;

    update public.queue_items
       set status = 'failed', ended_at = now()
     where id = v_next.id;
  end loop;

  update public.rooms
     set current_item_id = null, playback = 'idle'
   where id = p_room;
  return null;
end;
$$;

-- Renumbers a room's queued items 1..n in their current order.
create or replace function private.renumber_queue(p_room uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.queue_items q
     set position = o.rn
    from (
      select q2.id, row_number() over (order by q2.position, q2.created_at, q2.id) as rn
      from public.queue_items q2
      where q2.room_id = p_room and q2.status = 'queued'
    ) o
   where q.id = o.id;
$$;

-- The functions above are revoked from PUBLIC explicitly as well as by 0001's
-- default privileges (belt and braces, and correct if 0001's default was
-- changed by hand).
revoke all on function private.normalise_code(text) from public;
revoke all on function private.clean_name(text) from public;
revoke all on function private.profile_error(text, text, text) from public;
revoke all on function private.participant_json(public.participants) from public;
revoke all on function private.refusal(text) from public;
revoke all on function private.check_theme(text) from public;
revoke all on function private.room_is_live(text, timestamptz) from public;
revoke all on function private.in_live_room(uuid) from public;
revoke all on function private.touch_room(uuid) from public;
revoke all on function private.end_room_now(uuid) from public;
revoke all on function private.sweep_idle_rooms() from public;
revoke all on function private.lock_code_attempts(uuid) from public;
revoke all on function private.too_many_code_misses(uuid) from public;
revoke all on function private.record_code_miss(uuid, text) from public;
revoke all on function private.resolve_code(text) from public;
revoke all on function private.host_key_matches(uuid, text) from public;
revoke all on function private.room_full_for(uuid, uuid) from public;
revoke all on function private.enter_room(uuid, text[], boolean) from public;
revoke all on function private.finish_current(uuid, text) from public;
revoke all on function private.playable_in_room(text, uuid) from public;
revoke all on function private.start_next(uuid) from public;
revoke all on function private.renumber_queue(uuid) from public;

-- ===========================================================================
-- Joining
-- ===========================================================================

-- The calling device becomes the room's tv. Returns the room id, its code and
-- the host key (shown once as the host QR; get_host_key re-reads it for the tv).
-- One device, one live party: the caller's other live rooms (where it is the
-- tv) are ended first. Rooms idle for 12 hours anywhere are marked ended too,
-- so their codes free up.
create or replace function public.create_room(p_theme_id text)
returns table (room_id uuid, code text, host_key text)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  c_alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ';
  v_uid      uuid := auth.uid();
  v_theme    text := private.check_theme(p_theme_id);
  v_code     text;
  v_room_id  uuid;
  v_old      uuid;
  v_key      text;
begin
  if v_uid is null then
    raise exception 'not_allowed' using detail = 'sign in (anonymously) first';
  end if;

  -- Cap per device: 20 created in any 24 hours. Serialised per device so
  -- parallel calls cannot both slip under it.
  perform pg_advisory_xact_lock(hashtextextended('encore.create_room:' || v_uid::text, 0));
  if (select count(*) from public.rooms r
       where r.created_by = v_uid and r.created_at > now() - interval '24 hours') >= 20 then
    raise exception 'too_many_rooms' using detail = '20 rooms per device per 24 hours';
  end if;

  for v_old in
    select r.id from public.rooms r
    join public.participants p on p.room_id = r.id
    where p.user_id = v_uid and p.role = 'tv' and r.status <> 'ended'
    order by r.id
    for update of r
  loop
    perform private.end_room_now(v_old);
  end loop;

  perform private.sweep_idle_rooms();

  -- Random code; retry on collision with another live room.
  for attempt in 1..25 loop
    select string_agg(substr(c_alphabet, 1 + floor(random() * length(c_alphabet))::int, 1), '')
      into v_code
      from generate_series(1, 4);
    begin
      insert into public.rooms (code, theme_id, created_by)
      values (v_code, v_theme, v_uid)
      returning id into v_room_id;
      exit;
    exception when unique_violation then
      v_room_id := null;
    end;
  end loop;

  if v_room_id is null then
    raise exception 'unknown' using detail = 'no free room code after 25 attempts';
  end if;

  -- 64 hex characters, 244 random bits from the CSPRNG behind gen_random_uuid().
  v_key := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  insert into public.room_secrets (room_id, host_key) values (v_room_id, v_key);

  insert into public.participants (room_id, user_id, display_name, avatar, colour, role)
  values (v_room_id, v_uid, 'TV', 'tv', '#ffffff', 'tv');

  room_id := v_room_id;
  code := v_code;
  host_key := v_key;
  return next;
end;
$$;

-- Idempotent per device: rejoining updates the profile and keeps the role.
--
-- Returns a result document instead of raising (see the rate limit above):
--   {"ok": true,  "participant": Participant}
--   {"ok": false, "error": "not_allowed" | "too_many_attempts" | "room_not_found"
--                        | "room_ended" | "room_full" | "invalid_name" | "invalid_profile"}
-- room_not_found and room_ended count as misses.
create or replace function public.join_room(
  p_code text,
  p_display_name text,
  p_avatar text,
  p_colour text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid     uuid := auth.uid();
  v_room_id uuid;
  v_miss    text;
  v_problem text;
  v_me      public.participants;
begin
  if v_uid is null then
    return private.refusal('not_allowed');
  end if;
  perform private.lock_code_attempts(v_uid);
  if private.too_many_code_misses(v_uid) then
    return private.refusal('too_many_attempts');
  end if;

  select r.room_id, r.miss into v_room_id, v_miss from private.resolve_code(p_code) r;
  if v_miss is not null then
    perform private.record_code_miss(v_uid, 'code');
    return private.refusal(v_miss);
  end if;

  v_problem := private.profile_error(p_display_name, p_avatar, p_colour);
  if v_problem is not null then
    return private.refusal(v_problem);
  end if;
  if private.room_full_for(v_room_id, v_uid) then
    return private.refusal('room_full');
  end if;

  insert into public.participants as p (room_id, user_id, display_name, avatar, colour, role)
  values (v_room_id, v_uid, private.clean_name(p_display_name), p_avatar, p_colour, 'guest')
  on conflict (room_id, user_id) do update
    set display_name = excluded.display_name,
        avatar       = excluded.avatar,
        colour       = excluded.colour
  returning p.* into v_me;
  perform private.touch_room(v_room_id);
  return jsonb_build_object('ok', true, 'participant', private.participant_json(v_me));
end;
$$;

-- Join if needed and become host. The tv stays tv. Same result document as
-- join_room, plus error "bad_host_key" (a miss; nothing else is written).
create or replace function public.claim_host(
  p_code text,
  p_host_key text,
  p_display_name text,
  p_avatar text,
  p_colour text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid     uuid := auth.uid();
  v_room_id uuid;
  v_miss    text;
  v_problem text;
  v_me      public.participants;
begin
  if v_uid is null then
    return private.refusal('not_allowed');
  end if;
  perform private.lock_code_attempts(v_uid);
  if private.too_many_code_misses(v_uid) then
    return private.refusal('too_many_attempts');
  end if;

  select r.room_id, r.miss into v_room_id, v_miss from private.resolve_code(p_code) r;
  if v_miss is not null then
    perform private.record_code_miss(v_uid, 'code');
    return private.refusal(v_miss);
  end if;
  if not private.host_key_matches(v_room_id, p_host_key) then
    perform private.record_code_miss(v_uid, 'host_key');
    return private.refusal('bad_host_key');
  end if;

  v_problem := private.profile_error(p_display_name, p_avatar, p_colour);
  if v_problem is not null then
    return private.refusal(v_problem);
  end if;
  if private.room_full_for(v_room_id, v_uid) then
    return private.refusal('room_full');
  end if;

  insert into public.participants as p (room_id, user_id, display_name, avatar, colour, role)
  values (v_room_id, v_uid, private.clean_name(p_display_name), p_avatar, p_colour, 'host')
  on conflict (room_id, user_id) do update
    set display_name = excluded.display_name,
        avatar       = excluded.avatar,
        colour       = excluded.colour,
        role         = case when p.role = 'tv' then 'tv' else 'host' end
  returning p.* into v_me;
  perform private.touch_room(v_room_id);
  return jsonb_build_object('ok', true, 'participant', private.participant_json(v_me));
end;
$$;

-- Moves the tv role to the calling device, for TVs whose browser forgets its
-- session (storage wiped on power-off). Joins the caller if needed (as "TV")
-- and makes the previous tv a guest. Same result document and miss counting
-- as claim_host. Already the tv: succeeds, changes nothing.
create or replace function public.claim_tv(p_code text, p_host_key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid     uuid := auth.uid();
  v_room_id uuid;
  v_miss    text;
  v_me      public.participants;
begin
  if v_uid is null then
    return private.refusal('not_allowed');
  end if;
  perform private.lock_code_attempts(v_uid);
  if private.too_many_code_misses(v_uid) then
    return private.refusal('too_many_attempts');
  end if;

  select r.room_id, r.miss into v_room_id, v_miss from private.resolve_code(p_code) r;
  if v_miss is not null then
    perform private.record_code_miss(v_uid, 'code');
    return private.refusal(v_miss);
  end if;
  if not private.host_key_matches(v_room_id, p_host_key) then
    perform private.record_code_miss(v_uid, 'host_key');
    return private.refusal('bad_host_key');
  end if;
  if private.room_full_for(v_room_id, v_uid) then
    return private.refusal('room_full');
  end if;

  update public.participants
     set role = 'guest'
   where room_id = v_room_id and role = 'tv' and user_id <> v_uid;

  insert into public.participants as p (room_id, user_id, display_name, avatar, colour, role)
  values (v_room_id, v_uid, 'TV', 'tv', '#ffffff', 'tv')
  on conflict (room_id, user_id) do update set role = 'tv'
  returning p.* into v_me;
  perform private.touch_room(v_room_id);
  return jsonb_build_object('ok', true, 'participant', private.participant_json(v_me));
end;
$$;

-- What anyone holding a code may see before joining (RoomPreview in
-- src/lib/room/types.ts), so /join can reject a wrong code early. It is a
-- code oracle, so it shares the miss limiter and never raises:
--   {"ok": true,  "room": {"code", "themeId", "status", "locked"}}
--   {"ok": true,  "room": null}          unknown, ended or idle code (a miss)
--   {"ok": false, "error": "not_allowed" | "too_many_attempts"}
-- Read-only apart from the miss record; does not count as room activity.
create or replace function public.peek_room(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid     uuid := auth.uid();
  v_room_id uuid;
  v_miss    text;
  v_room    public.rooms;
begin
  if v_uid is null then
    return private.refusal('not_allowed');
  end if;
  perform private.lock_code_attempts(v_uid);
  if private.too_many_code_misses(v_uid) then
    return private.refusal('too_many_attempts');
  end if;

  select r.room_id, r.miss into v_room_id, v_miss from private.resolve_code(p_code) r;
  if v_miss is not null then
    perform private.record_code_miss(v_uid, 'code');
    return jsonb_build_object('ok', true, 'room', null);
  end if;

  select r.* into v_room from public.rooms r where r.id = v_room_id;
  return jsonb_build_object('ok', true, 'room', jsonb_build_object(
    'code', v_room.code, 'themeId', v_room.theme_id,
    'status', v_room.status, 'locked', v_room.locked
  ));
end;
$$;

-- Has this device joined the room with this code? Zero or one row.
-- A live room with the code wins; otherwise the caller's most recent ended
-- (or idle) room with that code, so a recap still opens. Never raises.
-- Not rate-limited: "no row" means the same thing for an unknown code and
-- for a real room the caller has not joined, so it cannot probe codes.
create or replace function public.get_membership(p_code text)
returns setof public.participants
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid  uuid := auth.uid();
  v_code text := private.normalise_code(p_code);
  v_live uuid;
begin
  if v_uid is null or v_code !~ '^[ABCDEFGHJKMNPQRSTUVWXYZ]{4}$' then
    return;
  end if;
  select r.id into v_live from public.rooms r
  where r.code = v_code and private.room_is_live(r.status, r.last_activity_at);
  if v_live is not null then
    return query
      select p.* from public.participants p where p.room_id = v_live and p.user_id = v_uid;
    return;
  end if;
  return query
    select p.*
    from public.participants p
    join public.rooms r on r.id = p.room_id
    where r.code = v_code and p.user_id = v_uid
    order by r.created_at desc
    limit 1;
end;
$$;

-- The tv re-reads its host key (e.g. after a reload) to redraw the host QR.
create or replace function public.get_host_key(p_room_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_key text;
begin
  perform private.enter_room(p_room_id, array['tv']);
  select s.host_key into v_key from public.room_secrets s where s.room_id = p_room_id;
  return v_key;
end;
$$;

-- Everything a screen needs, shaped exactly like RoomSnapshot in
-- src/lib/room/types.ts (camelCase). Works for ended rooms too (recap).
-- Removed songs appear nowhere; history is the latest 100. An idle room is
-- reported as ended (nothing current, playback idle).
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
  v_live := private.room_is_live(v_room.status, v_room.last_activity_at);

  return (
    with people as (
      select p.*, private.participant_json(p) as j
      from public.participants p
      where p.room_id = p_room_id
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
        'startedAt', q.started_at
      ) as j
      from public.queue_items q
      join public.catalogue_videos v on v.video_id = q.video_id
      left join public.channels c on c.channel_id = v.channel_id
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
-- Queue
-- ===========================================================================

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

-- Guests remove their own queued songs; host and tv remove any queued song.
-- The playing song is skipped, not removed. A soft delete (status 'removed',
-- an UPDATE) so Realtime delivers it to the room's screens. Unknown or
-- already-removed item: no-op.
create or replace function public.remove_queue_item(p_item_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room_id uuid;
  v_me      public.participants;
  v_item    public.queue_items;
begin
  select q.room_id into v_room_id from public.queue_items q where q.id = p_item_id;
  if not found then
    return;
  end if;
  v_me := private.enter_room(v_room_id, array['tv', 'host', 'guest']);

  select q.* into v_item from public.queue_items q where q.id = p_item_id for update;
  if v_item.status = 'removed' then
    return;
  end if;
  if v_item.status <> 'queued' then
    raise exception 'not_allowed' using detail = 'only waiting songs can be removed';
  end if;
  if v_me.role = 'guest' and v_item.participant_id <> v_me.id then
    raise exception 'not_allowed';
  end if;

  update public.queue_items set status = 'removed', ended_at = now() where id = p_item_id;
end;
$$;

-- Host/tv: place p_item_id directly before p_before_item_id, or last when null.
-- Fractional positions (midpoint of the neighbours); when a gap gets too small
-- for a JS number to tell neighbours apart, the room's queue is renumbered
-- 1..n first. Unknown item: no-op.
create or replace function public.move_queue_item(p_item_id uuid, p_before_item_id uuid default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_min_gap constant numeric := 0.000001;
  v_room_id uuid;
  v_item    public.queue_items;
  v_before  public.queue_items;
  v_prev    numeric;
  v_new     numeric;
begin
  select q.room_id into v_room_id from public.queue_items q where q.id = p_item_id;
  if not found then
    return;
  end if;
  perform private.enter_room(v_room_id, array['tv', 'host']);

  select q.* into v_item from public.queue_items q where q.id = p_item_id for update;
  if v_item.status <> 'queued' then
    raise exception 'not_allowed' using detail = 'only waiting songs can be moved';
  end if;

  if p_before_item_id is null then
    select coalesce(floor(max(q.position)), 0) + 1 into v_new
    from public.queue_items q
    where q.room_id = v_room_id and q.status = 'queued' and q.id <> p_item_id;
    update public.queue_items set position = v_new where id = p_item_id;
    return;
  end if;

  if p_before_item_id = p_item_id then
    return;
  end if;

  for pass in 1..2 loop
    select q.* into v_before from public.queue_items q where q.id = p_before_item_id;
    if not found or v_before.room_id <> v_room_id or v_before.status <> 'queued' then
      raise exception 'not_allowed' using detail = 'before item must be a waiting song in this room';
    end if;

    select max(q.position) into v_prev
    from public.queue_items q
    where q.room_id = v_room_id and q.status = 'queued' and q.id <> p_item_id
      and (q.position, q.created_at, q.id) < (v_before.position, v_before.created_at, v_before.id);

    if v_prev is null then
      v_new := v_before.position - 1;
      exit;
    end if;
    if v_before.position - v_prev >= c_min_gap * 2 then
      v_new := round((v_prev + v_before.position) / 2, 12);
      exit;
    end if;
    -- Gap too small (or a tie): renumber and try once more.
    perform private.renumber_queue(v_room_id);
  end loop;

  update public.queue_items set position = v_new where id = p_item_id;
end;
$$;

-- ===========================================================================
-- Playback (host and tv)
-- ===========================================================================

-- No-op when nothing is current.
create or replace function public.set_playback(p_room_id uuid, p_state text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_state is null or p_state not in ('playing', 'paused') then
    raise exception 'unknown' using detail = 'state must be playing or paused';
  end if;
  perform private.enter_room(p_room_id, array['tv', 'host']);
  update public.rooms
     set playback = p_state
   where id = p_room_id and current_item_id is not null and playback <> p_state;
end;
$$;

-- Bumps restart_nonce (the tv seeks to 0) and resumes. No-op when idle.
create or replace function public.restart_song(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.enter_room(p_room_id, array['tv', 'host']);
  update public.rooms
     set restart_nonce = restart_nonce + 1, playback = 'playing'
   where id = p_room_id and current_item_id is not null;
end;
$$;

-- Marks the current item skipped and starts the next. p_expected_item_id is
-- optional: when given and no longer current, the call is a no-op, so two
-- host phones tapping skip at once skip one song, not two.
create or replace function public.skip_song(p_room_id uuid, p_expected_item_id uuid default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_current uuid;
begin
  perform private.enter_room(p_room_id, array['tv', 'host']);
  select r.current_item_id into v_current from public.rooms r where r.id = p_room_id;
  if v_current is null
     or (p_expected_item_id is not null and p_expected_item_id <> v_current) then
    return v_current;
  end if;
  perform private.finish_current(p_room_id, 'skipped');
  return private.start_next(p_room_id);
end;
$$;

-- Tv only. Finishes p_expected_item_id with p_outcome and starts the next
-- queued item (or goes idle). No-op when p_expected_item_id is not current
-- (null means "start from idle"). 'failed' files a video_failure_reports row:
-- this room stops playing and accepting the video at once; the catalogue
-- itself (embeddable) is only changed by the worker after re-checking with
-- YouTube, because anyone can create a room and be its tv.
-- Returns the new current item id.
create or replace function public.advance_queue(
  p_room_id uuid,
  p_expected_item_id uuid,
  p_outcome text default 'done'
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room public.rooms;
  v_item uuid;
begin
  if p_outcome is null or p_outcome not in ('done', 'failed') then
    raise exception 'unknown' using detail = 'outcome must be done or failed';
  end if;
  perform private.enter_room(p_room_id, array['tv']);
  -- Re-read after taking the lock: a concurrent call that got there first
  -- has already moved current_item_id on, which makes this call a no-op.
  select r.* into v_room from public.rooms r where r.id = p_room_id;

  if v_room.status <> 'open' then
    raise exception 'not_allowed' using detail = 'open the room first';
  end if;
  if v_room.current_item_id is distinct from p_expected_item_id then
    return v_room.current_item_id;
  end if;

  v_item := private.finish_current(p_room_id, p_outcome);
  if p_outcome = 'failed' and v_item is not null then
    insert into public.video_failure_reports (video_id, room_id, reported_by)
    select q.video_id, p_room_id, auth.uid()
    from public.queue_items q
    where q.id = v_item;
  end if;
  return private.start_next(p_room_id);
end;
$$;

-- ===========================================================================
-- Room settings (host and tv)
-- ===========================================================================

create or replace function public.set_locked(p_room_id uuid, p_locked boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_locked is null then
    raise exception 'unknown' using detail = 'locked must be true or false';
  end if;
  perform private.enter_room(p_room_id, array['tv', 'host']);
  update public.rooms set locked = p_locked where id = p_room_id and locked <> p_locked;
end;
$$;

create or replace function public.set_theme(p_room_id uuid, p_theme_id text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_theme text := private.check_theme(p_theme_id);
begin
  perform private.enter_room(p_room_id, array['tv', 'host']);
  update public.rooms set theme_id = v_theme where id = p_room_id and theme_id <> v_theme;
end;
$$;

-- lobby -> open. Already open: no-op.
create or replace function public.open_room(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.enter_room(p_room_id, array['tv', 'host']);
  update public.rooms
     set status = 'open', opened_at = now()
   where id = p_room_id and status = 'lobby';
end;
$$;

-- Ends the room (also an idle one). Every write RPC refuses an ended room
-- afterwards (room_ended). Ending twice is a no-op.
create or replace function public.end_room(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.enter_room(p_room_id, array['tv', 'host'], true);
  perform private.end_room_now(p_room_id);
end;
$$;

-- ===========================================================================
-- Execute privileges: signed-in devices only. Supabase's default privileges
-- grant EXECUTE on new public functions to anon and authenticated, so revoke
-- explicitly, then grant.
-- ===========================================================================

revoke all on function public.create_room(text) from public, anon, authenticated;
revoke all on function public.join_room(text, text, text, text) from public, anon, authenticated;
revoke all on function public.claim_host(text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.claim_tv(text, text) from public, anon, authenticated;
revoke all on function public.peek_room(text) from public, anon, authenticated;
revoke all on function public.get_membership(text) from public, anon, authenticated;
revoke all on function public.get_host_key(uuid) from public, anon, authenticated;
revoke all on function public.room_snapshot(uuid) from public, anon, authenticated;
revoke all on function public.add_to_queue(uuid, text) from public, anon, authenticated;
revoke all on function public.remove_queue_item(uuid) from public, anon, authenticated;
revoke all on function public.move_queue_item(uuid, uuid) from public, anon, authenticated;
revoke all on function public.set_playback(uuid, text) from public, anon, authenticated;
revoke all on function public.restart_song(uuid) from public, anon, authenticated;
revoke all on function public.skip_song(uuid, uuid) from public, anon, authenticated;
revoke all on function public.advance_queue(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.set_locked(uuid, boolean) from public, anon, authenticated;
revoke all on function public.set_theme(uuid, text) from public, anon, authenticated;
revoke all on function public.open_room(uuid) from public, anon, authenticated;
revoke all on function public.end_room(uuid) from public, anon, authenticated;

grant execute on function public.create_room(text) to authenticated;
grant execute on function public.join_room(text, text, text, text) to authenticated;
grant execute on function public.claim_host(text, text, text, text, text) to authenticated;
grant execute on function public.claim_tv(text, text) to authenticated;
grant execute on function public.peek_room(text) to authenticated;
grant execute on function public.get_membership(text) to authenticated;
grant execute on function public.get_host_key(uuid) to authenticated;
grant execute on function public.room_snapshot(uuid) to authenticated;
grant execute on function public.add_to_queue(uuid, text) to authenticated;
grant execute on function public.remove_queue_item(uuid) to authenticated;
grant execute on function public.move_queue_item(uuid, uuid) to authenticated;
grant execute on function public.set_playback(uuid, text) to authenticated;
grant execute on function public.restart_song(uuid) to authenticated;
grant execute on function public.skip_song(uuid, uuid) to authenticated;
grant execute on function public.advance_queue(uuid, uuid, text) to authenticated;
grant execute on function public.set_locked(uuid, boolean) to authenticated;
grant execute on function public.set_theme(uuid, text) to authenticated;
grant execute on function public.open_room(uuid) to authenticated;
grant execute on function public.end_room(uuid) to authenticated;
