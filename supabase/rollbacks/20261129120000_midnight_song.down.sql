-- Down for 0016: restores 0005's advance_queue(uuid, uuid, text) and
-- start_next(uuid), and drops start_next(uuid, boolean).
--
-- No data is touched. Behaviour after it: the server again starts the next song
-- by queue position alone, midnight song included, so a midnight song can play
-- early unless the app still moves it out of the way (an app from before 0016
-- does; the app built with 0016 does not). An app built with 0016 calls
-- advance_queue with p_allow_midnight_song only when it is true, which this
-- three-argument function refuses (PostgREST finds no such function): roll the
-- app back too.

set search_path = public, extensions;
set local lock_timeout = '5s';

drop function public.advance_queue(uuid, uuid, text, boolean);

create function public.advance_queue(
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

revoke all on function public.advance_queue(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.advance_queue(uuid, uuid, text) to authenticated;

-- 0005's body: the first queued item by position, whatever it is.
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

revoke all on function private.start_next(uuid) from public;

drop function private.start_next(uuid, boolean);
