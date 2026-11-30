-- Encore 0013: guests report a bad video; the curator reviews.
--
-- 1. song_reports: one row per device (auth uid) per video, with a reason
--    and an optional note. Written only by report_song; no client read at
--    all; NOT in the Realtime publication. Reporting again replaces the
--    reason and note. A dismissed or actioned report opens again only when
--    the reason changes (the same reason again leaves its state; the note
--    may still update). Nobody else's row changes.
--    * Cap: 20 new videos per device in any 24 hours (too_many_reports),
--      counted from the device's own rows by index. Replacing a report does
--      not count. Nothing published (rooms, participants, queue_items) is
--      touched, so a report never makes screens refetch.
--    * A report never changes the library. Hiding is the curator's call
--      (admin_resolve_song_reports 'hide', through private.curator_update,
--      the path admin_update_videos uses, so the curation guard allows it).
--    * Separate from video_failure_reports (the TV's automatic playback
--      failures, which the worker re-checks with YouTube). A 'wont_play'
--      report does not feed that flow: anyone can file one, and the worker
--      would spend quota on it.
-- 2. reported_at: when the device last reported (created or replaced).
--    updated_at also moves when the curator changes the state, so the
--    admin list orders by reported_at instead.
-- 3. Admin functions, service_role only, security invoker (like 0009's):
--    admin_list_song_reports, admin_resolve_song_reports,
--    admin_song_report_counts.
--
-- Who may call what: see supabase/README.md.

set search_path = public, extensions;
set local lock_timeout = '5s';

create table public.song_reports (
  video_id    text not null references public.catalogue_videos (video_id)
              on update cascade on delete cascade,
  user_id     uuid not null,
  -- The room it was reported from (context for the curator).
  room_id     uuid references public.rooms (id) on delete set null,
  reason      text not null check (
                reason in ('wrong_song', 'advert', 'wont_play', 'bad_quality', 'not_karaoke', 'other')
              ),
  note        text check (
                note is null
                or (char_length(note) between 1 and 200
                    -- Controls (C0 but tab and line breaks, C1), soft hyphen,
                    -- zero-width and bidi controls, BOM: invisible or reordering.
                    and note !~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]')
              ),
  state       text not null default 'open' check (state in ('open', 'dismissed', 'actioned')),
  created_at  timestamptz not null default now(),
  reported_at timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  primary key (video_id, user_id)
);

-- report_song's daily cap.
create index song_reports_user_recent_idx on public.song_reports (user_id, created_at);
-- The admin list and counts, by state.
create index song_reports_state_idx on public.song_reports (state, video_id);
-- For the rooms FK (on delete set null).
create index song_reports_room_idx on public.song_reports (room_id);

create trigger song_reports_touch before update on public.song_reports
  for each row execute function private.touch_updated_at();

revoke all on table public.song_reports from public, anon, authenticated;
grant select, insert, update, delete on table public.song_reports to service_role;
alter table public.song_reports enable row level security;
-- No policies: no rows for any client role.

-- ===========================================================================
-- report_song
-- ===========================================================================

-- Any member of a live room (lobby or open), not removed (live_member, 0012).
-- p_reason: one of the six (unknown otherwise). p_note: trimmed, blank means
-- none, at most 200 characters, no control characters but tab and line
-- breaks, no C1 controls, soft hyphen, zero-width or bidi controls or BOM
-- (unknown otherwise; a client bug, the UI limits the field). The
-- video must be in the catalogue (song_not_found).
create function public.report_song(
  p_room_id uuid,
  p_video_id text,
  p_reason text,
  p_note text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_per_day constant integer := 20;
  v_uid   uuid := auth.uid();
  v_video text := btrim(left(coalesce(p_video_id, ''), 64));
  v_note  text := nullif(regexp_replace(left(coalesce(p_note, ''), 2000), '^\s+|\s+$', '', 'g'), '');
begin
  if p_reason is null
     or p_reason not in ('wrong_song', 'advert', 'wont_play', 'bad_quality', 'not_karaoke', 'other') then
    raise exception 'unknown' using detail = 'reason must be one of the report reasons';
  end if;
  if char_length(v_note) > 200 or v_note ~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]' then
    raise exception 'unknown' using detail = 'note must be at most 200 characters, without control characters';
  end if;
  perform private.live_member(p_room_id);
  if not exists (select 1 from public.catalogue_videos v where v.video_id = v_video) then
    raise exception 'song_not_found';
  end if;

  -- One device's reports are counted one at a time.
  perform pg_advisory_xact_lock(hashtextextended('encore.song_reports:' || v_uid::text, 0));

  update public.song_reports r
     set reason = p_reason, note = v_note, room_id = p_room_id, reported_at = now(),
         -- A dismissed or actioned report opens again only for a new reason.
         state = case when r.reason = p_reason then r.state else 'open' end
   where r.video_id = v_video and r.user_id = v_uid;
  if found then
    return;
  end if;

  if (
    select count(*) from (
      select 1 from public.song_reports r
      where r.user_id = v_uid and r.created_at > now() - interval '24 hours'
      limit c_per_day
    ) today
  ) >= c_per_day then
    raise exception 'too_many_reports';
  end if;
  insert into public.song_reports (video_id, user_id, room_id, reason, note)
  values (v_video, v_uid, p_room_id, p_reason, v_note);
end;
$$;

-- ===========================================================================
-- Admin (service_role only; security invoker)
-- ===========================================================================

-- One row per reported video, counting only reports in p_state ('open',
-- 'dismissed', 'actioned' or 'all'): report_count, reasons {reason: count},
-- notes (the 5 most recent non-empty: [{reason, note, at}]),
-- first_reported_at (earliest created_at), last_reported_at (latest
-- reported_at), total_count (videos matching, for paging). Most reported
-- first, then most recently reported. Limit 1-500, offset >= 0.
create function public.admin_list_song_reports(
  p_state text default 'open',
  p_limit integer default 100,
  p_offset integer default 0
)
returns table (
  video_id          text,
  song              text,
  artist            text,
  raw_title         text,
  channel_id        text,
  channel_title     text,
  thumbnail_url     text,
  duration_seconds  integer,
  hidden            boolean,
  embeddable        boolean,
  report_count      integer,
  reasons           jsonb,
  notes             jsonb,
  first_reported_at timestamptz,
  last_reported_at  timestamptz,
  total_count       bigint
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_state text := coalesce(p_state, 'open');
begin
  if v_state not in ('open', 'dismissed', 'actioned', 'all') then
    raise exception 'unknown' using detail = 'state must be open, dismissed, actioned or all';
  end if;
  return query
    with picked as (
      select r.* from public.song_reports r
      where v_state = 'all' or r.state = v_state
    ),
    per_video as (
      select p.video_id,
             count(*)::integer as n,
             min(p.created_at) as first_at,
             max(p.reported_at) as last_at
      from picked p
      group by p.video_id
    )
    select
      v.video_id, v.song, v.artist, v.raw_title, v.channel_id, ch.title, v.thumbnail_url,
      v.duration_seconds, v.hidden, v.embeddable,
      pv.n,
      (select jsonb_object_agg(x.reason, x.c)
         from (select p.reason, count(*) as c from picked p
                where p.video_id = pv.video_id group by p.reason) x),
      coalesce((
        select jsonb_agg(jsonb_build_object('reason', y.reason, 'note', y.note, 'at', y.reported_at)
                         order by y.reported_at desc)
        from (select p.reason, p.note, p.reported_at from picked p
               where p.video_id = pv.video_id and p.note is not null
               order by p.reported_at desc, p.user_id
               limit 5) y
      ), '[]'::jsonb),
      pv.first_at, pv.last_at,
      count(*) over ()
    from per_video pv
    join public.catalogue_videos v on v.video_id = pv.video_id
    left join public.channels ch on ch.channel_id = v.channel_id
    order by pv.n desc, pv.last_at desc, v.video_id
    limit least(greatest(coalesce(p_limit, 100), 1), 500)
    offset greatest(coalesce(p_offset, 0), 0);
end;
$$;

-- Act on the reports of p_video_ids (at most 200; repeats and unknown ids
-- ignored). Returns the number of videos affected.
--   hide     hide the videos (private.curator_update, as admin_update_videos)
--            and mark their open reports actioned. Affected: videos hidden.
--   dismiss  mark their open reports dismissed; the videos are untouched.
--            Affected: videos with open reports.
--   reopen   mark their dismissed and actioned reports open again; does not
--            unhide. Affected: videos with such reports.
-- Errors: invalid_edit (bad action, too many ids).
create function public.admin_resolve_song_reports(p_video_ids text[], p_action text)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_ids   text[];
  v_count integer;
begin
  if cardinality(p_video_ids) > 200 then
    raise exception 'invalid_edit' using detail = 'at most 200 video ids';
  end if;
  if p_action is null or p_action not in ('hide', 'dismiss', 'reopen') then
    raise exception 'invalid_edit' using detail = 'action must be hide, dismiss or reopen';
  end if;
  select coalesce(array_agg(distinct u.id), '{}') into v_ids
  from unnest(coalesce(p_video_ids, '{}')) u(id) where u.id is not null;

  if p_action = 'hide' then
    v_count := private.curator_update(v_ids, '{"hidden": true}'::jsonb);
    update public.song_reports r set state = 'actioned'
     where r.video_id = any (v_ids) and r.state = 'open';
    return v_count;
  end if;

  with changed as (
    update public.song_reports r
       set state = case when p_action = 'dismiss' then 'dismissed' else 'open' end
     where r.video_id = any (v_ids)
       and (case when p_action = 'dismiss' then r.state = 'open' else r.state <> 'open' end)
    returning r.video_id
  )
  select count(distinct c.video_id)::integer into v_count from changed c;
  return v_count;
end;
$$;

-- {"open": n, "dismissed": n, "actioned": n}: videos with at least one
-- report in that state (a video can count in more than one).
create function public.admin_song_report_counts()
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'open',      count(distinct r.video_id) filter (where r.state = 'open'),
    'dismissed', count(distinct r.video_id) filter (where r.state = 'dismissed'),
    'actioned',  count(distinct r.video_id) filter (where r.state = 'actioned')
  )
  from public.song_reports r;
$$;

-- ===========================================================================
-- Execute privileges
-- ===========================================================================
revoke all on function public.report_song(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.report_song(uuid, text, text, text) to authenticated;

revoke all on function public.admin_list_song_reports(text, integer, integer) from public, anon, authenticated;
revoke all on function public.admin_resolve_song_reports(text[], text) from public, anon, authenticated;
revoke all on function public.admin_song_report_counts() from public, anon, authenticated;
grant execute on function public.admin_list_song_reports(text, integer, integer) to service_role;
grant execute on function public.admin_resolve_song_reports(text[], text) to service_role;
grant execute on function public.admin_song_report_counts() to service_role;
