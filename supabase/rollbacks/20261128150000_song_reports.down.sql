-- Down for 0013: drops song reports (report_song, the admin_*song_report*
-- functions and the song_reports table).
--
-- DATA, stated plainly:
--   * Every song report is DELETED (song_reports is dropped), open ones
--     included. Export them first anywhere real.
--   * Videos hidden through admin_resolve_song_reports('hide') stay hidden:
--     that was a curator edit of catalogue_videos, which this does not undo.
-- Development use; anywhere real, take a backup and get the owner's go-ahead first.

set search_path = public, extensions;
set local lock_timeout = '5s';

drop function if exists public.admin_song_report_counts();
drop function if exists public.admin_resolve_song_reports(text[], text);
drop function if exists public.admin_list_song_reports(text, integer, integer);
drop function if exists public.report_song(uuid, text, text, text);
drop table if exists public.song_reports;
