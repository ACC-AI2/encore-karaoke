-- Down for 0008: remove the five seeded channels and their sync_state rows.
--
-- DESTROYS sync progress for these channels (page tokens, counters). Their
-- catalogue_videos rows stay (no FK), but re-seeding restarts each full sync,
-- which costs YouTube quota. Needs the owner's go-ahead anywhere real.

delete from public.channels
where channel_id in (
  'UCwTRjvjVge51X-ILJ4i22ew', 'UCYi9TC1HC_U2kaRAK6I4FSQ', 'UCbqcG1rdt9LMwOJN4PyGTKg',
  'UCHmKRqvKPYVx23RJ8uF6AtA', 'UCAIl_wGwpNAe0YIgZvf66jg'
);
