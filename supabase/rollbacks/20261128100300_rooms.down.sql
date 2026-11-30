-- Down for 0003: DESTROYS ALL ROOM DATA (rooms, host keys, participants and
-- queues, including history, video failure reports and the code-miss log).
-- Development rollback only; never run against a project with parties worth
-- keeping without a backup and the owner's go-ahead.

drop table if exists public.room_code_misses;
drop table if exists public.video_failure_reports;
alter table if exists public.rooms drop constraint if exists rooms_current_item_fk;
drop table if exists public.queue_items;
drop table if exists public.participants;
drop table if exists public.room_secrets;
drop table if exists public.rooms;
