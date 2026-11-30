-- Down for 0005: drop the room RPCs and their private helpers. No data is
-- touched, but clients can no longer write anything until 0005 is re-applied.

drop function if exists public.end_room(uuid);
drop function if exists public.open_room(uuid);
drop function if exists public.set_theme(uuid, text);
drop function if exists public.set_locked(uuid, boolean);
drop function if exists public.advance_queue(uuid, uuid, text);
drop function if exists public.skip_song(uuid, uuid);
drop function if exists public.restart_song(uuid);
drop function if exists public.set_playback(uuid, text);
drop function if exists public.move_queue_item(uuid, uuid);
drop function if exists public.remove_queue_item(uuid);
drop function if exists public.add_to_queue(uuid, text);
drop function if exists public.room_snapshot(uuid);
drop function if exists public.get_host_key(uuid);
drop function if exists public.get_membership(text);
drop function if exists public.peek_room(text);
drop function if exists public.claim_tv(text, text);
drop function if exists public.claim_host(text, text, text, text, text);
drop function if exists public.join_room(text, text, text, text);
drop function if exists public.create_room(text);

drop function if exists private.renumber_queue(uuid);
drop function if exists private.start_next(uuid);
drop function if exists private.playable_in_room(text, uuid);
drop function if exists private.finish_current(uuid, text);
drop function if exists private.enter_room(uuid, text[], boolean);
drop function if exists private.room_full_for(uuid, uuid);
drop function if exists private.host_key_matches(uuid, text);
drop function if exists private.resolve_code(text);
drop function if exists private.record_code_miss(uuid, text);
drop function if exists private.too_many_code_misses(uuid);
drop function if exists private.lock_code_attempts(uuid);
drop function if exists private.sweep_idle_rooms();
drop function if exists private.end_room_now(uuid);
drop function if exists private.touch_room(uuid);
drop function if exists private.in_live_room(uuid);
drop function if exists private.room_is_live(text, timestamptz);
drop function if exists private.check_theme(text);
drop function if exists private.refusal(text);
drop function if exists private.participant_json(public.participants);
drop function if exists private.profile_error(text, text, text);
drop function if exists private.clean_name(text);
drop function if exists private.normalise_code(text);
