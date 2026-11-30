-- Down for 0002: DESTROYS THE CATALOGUE (every synced video, channel, sync
-- cursor, saved live search, the quota log and the per-device quota counts)
-- and the household. A full re-sync costs YouTube quota. Development rollback
-- only; needs the owner's go-ahead anywhere real. Run 0003's down first
-- (queue_items references catalogue_videos).

drop view if exists public.songs;
drop table if exists public.api_user_usage;
drop table if exists public.api_usage;
drop table if exists public.search_fallbacks;
drop table if exists public.sync_state;
drop table if exists public.catalogue_videos;
drop table if exists public.channels;
drop table if exists public.households;
drop function if exists private.channels_propagate_starred();
drop function if exists private.catalogue_videos_set_starred();
