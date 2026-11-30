-- Encore 0016: the midnight song waits for midnight, on the server.
--
-- Before this, the server picked the next song by queue position alone and knew
-- nothing about queue_items.special = 'midnight'; the TV kept the midnight song
-- from playing early by moving it out of the way, which failed when it was the
-- only song waiting (it played at 21:33) and pushed it behind the next song.
--
-- 1. private.start_next(p_room, p_allow_midnight) starts the first queued item
--    this room can play, passing over (leaving queued, untouched) every item
--    with special = 'midnight' unless p_allow_midnight. When only midnight songs
--    are waiting, the room goes idle (no current item, playback 'idle'), exactly
--    as when the queue is empty. Unplayable items in front are still marked
--    'failed' on the way, as before; a passed-over midnight song is never
--    marked failed here (it is checked when it is finally allowed).
--    private.start_next(p_room) stays, and passes false: skip_song (host and tv)
--    never starts a midnight song.
-- 2. advance_queue takes p_allow_midnight_song (default false). Only the tv
--    calls advance_queue, as before. The TV passes true on New Year's Eve from
--    three minutes before midnight (it then holds the song paused until after
--    the "Happy New Year" moment), and at any time when the room's theme is not
--    New Year or the day is not 31 December, so a marked song is never stranded
--    (src/themes/midnight.ts, midnightSongAllowed). Old three-argument calls
--    still work (the fourth has a default); it is one function, not two, so
--    PostgREST never has to choose between overloads.
--
-- No table, column, index, policy or data changes. Locks: none on any table;
-- only the two functions' catalogue rows (CREATE OR REPLACE, and DROP + CREATE
-- for advance_queue's new signature), inside one transaction, so no caller sees
-- advance_queue missing. Calls already running finish with the old definition.
--
-- Who may call what: see supabase/README.md.

set search_path = public, extensions;
set local lock_timeout = '5s';

-- ===========================================================================
-- start_next
-- ===========================================================================

-- Starts the first queued item this room can play, marking any unplayable
-- ones in front of it 'failed' (they would only fail on the TV). Midnight
-- songs are passed over (left queued) unless p_allow_midnight. Goes idle when
-- nothing is left to start. The caller holds the room lock and has already
-- finished the previous item. Returns the new current item id.
create function private.start_next(p_room uuid, p_allow_midnight boolean)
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
      and (p_allow_midnight or q.special is distinct from 'midnight')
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

-- The one-argument form (skip_song's): never a midnight song.
create or replace function private.start_next(p_room uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.start_next(p_room, false);
end;
$$;

revoke all on function private.start_next(uuid, boolean) from public;
revoke all on function private.start_next(uuid) from public;

-- ===========================================================================
-- advance_queue
-- ===========================================================================

drop function public.advance_queue(uuid, uuid, text);

-- Tv only. Finishes p_expected_item_id with p_outcome and starts the next
-- queued item (or goes idle). No-op when p_expected_item_id is not current
-- (null means "start from idle"). 'failed' files a video_failure_reports row:
-- this room stops playing and accepting the video at once; the catalogue
-- itself (embeddable) is only changed by the worker after re-checking with
-- YouTube, because anyone can create a room and be its tv.
-- p_allow_midnight_song (0016): a midnight song may be the one started; without
-- it, midnight songs are passed over, and with only midnight songs waiting the
-- room goes idle. Null counts as false.
-- Returns the new current item id.
create function public.advance_queue(
  p_room_id uuid,
  p_expected_item_id uuid,
  p_outcome text default 'done',
  p_allow_midnight_song boolean default false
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
  return private.start_next(p_room_id, coalesce(p_allow_midnight_song, false));
end;
$$;

revoke all on function public.advance_queue(uuid, uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.advance_queue(uuid, uuid, text, boolean) to authenticated;
