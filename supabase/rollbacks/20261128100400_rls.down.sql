-- Down for 0004: drop the select policies and the membership helper, and put
-- authenticated's statement_timeout back to Supabase's default (8s).
--
-- Deliberately leaves RLS ENABLED and client grants REVOKED, so rolling this
-- back locks clients out (deny all) rather than opening every table to the
-- publishable key. No data is touched.

drop policy if exists queue_items_select_joined on public.queue_items;
drop policy if exists participants_select_joined on public.participants;
drop policy if exists rooms_select_joined on public.rooms;

revoke select on table public.rooms, public.participants, public.queue_items from authenticated;

drop function if exists private.my_room_ids();

do $$
begin
  alter role authenticated set statement_timeout = '8s';
exception
  when insufficient_privilege or undefined_object then
    raise notice 'could not reset statement_timeout for authenticated (%); skipping', sqlerrm;
end;
$$;
