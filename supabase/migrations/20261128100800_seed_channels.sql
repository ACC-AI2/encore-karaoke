-- Encore 0008: seed the first karaoke channels (verified against the YouTube
-- API on 2026-11-28). Idempotent: re-running changes nothing, and
-- it never overwrites a row the host or the worker has since edited.
--
-- Starring and syncing are separate: `starred` ranks a channel's videos first
-- in search; the `pending` sync_state row is what makes the worker sync it.
-- Sonar Karaoke Thailand is synced but not starred.

insert into public.channels (channel_id, title, handle, language, starred)
values
  ('UCwTRjvjVge51X-ILJ4i22ew', 'Sing King',              '@singkingkaraoke',      'en', true),
  ('UCYi9TC1HC_U2kaRAK6I4FSQ', 'Stingray Karaoke',       '@stingraykaraoke',      'en', true),
  ('UCbqcG1rdt9LMwOJN4PyGTKg', 'KaraFun Karaoke',        '@karafun',              'en', true),
  ('UCHmKRqvKPYVx23RJ8uF6AtA', 'GMM Karaoke',            '@gmmkaraoke',           'th', true),
  ('UCAIl_wGwpNAe0YIgZvf66jg', 'Sonar Karaoke Thailand', '@sonarkaraokethailand', 'th', false)
on conflict (channel_id) do nothing;

insert into public.sync_state (channel_id, status)
values
  ('UCwTRjvjVge51X-ILJ4i22ew', 'pending'),
  ('UCYi9TC1HC_U2kaRAK6I4FSQ', 'pending'),
  ('UCbqcG1rdt9LMwOJN4PyGTKg', 'pending'),
  ('UCHmKRqvKPYVx23RJ8uF6AtA', 'pending'),
  ('UCAIl_wGwpNAe0YIgZvf66jg', 'pending')
on conflict (channel_id) do nothing;
