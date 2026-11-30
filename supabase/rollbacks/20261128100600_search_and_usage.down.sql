-- Down for 0006: drop search_catalogue and the quota functions. No data is
-- touched (api_usage and api_user_usage belong to 0002).

drop function if exists public.consume_user_quota(uuid, text, integer);
drop function if exists public.record_api_usage(text, integer);
drop function if exists public.get_songs(text[]);
drop function if exists public.search_catalogue(text, text, integer);
