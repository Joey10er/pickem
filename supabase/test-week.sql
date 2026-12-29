-- A pretend week for trying the site right now. Paste into the SQL Editor and Run.
-- Picks open immediately. The first game kicks off 10 minutes after you run this,
-- the second after 20 minutes, and the other two on Sunday and Monday of next week.
-- Don't run it on a Thursday: Thursday games are skipped, so the first two won't show.
-- To run it again, run remove-test-week.sql first.

begin;

insert into public.weeks (season, number, freeze_at)
values (2026, 0, clock_timestamp() + interval '1 hour');

insert into public.games (week_id, away, home, kickoff, home_spread, total, sportsbook)
select w.id, g.away, g.home, g.kickoff, g.home_spread, g.total, 'a test file'
from public.weeks w
cross join (values
  ('WAS', 'JAX', now() + interval '10 minutes', -7.0, 45.5),
  ('KC',  'LAC', now() + interval '20 minutes',  7.5, 43.5),
  ('NYG', 'DAL', (date_trunc('week', now() at time zone 'America/New_York') + interval '13 days 13 hours') at time zone 'America/New_York', -2.5, 52.5),
  ('NO',  'ATL', (date_trunc('week', now() at time zone 'America/New_York') + interval '14 days 20 hours') at time zone 'America/New_York',  3.0, 44.5)
) as g (away, home, kickoff, home_spread, total)
where w.season = 2026 and w.number = 0;

-- Freeze now, which opens picks
update public.weeks set freeze_at = clock_timestamp() where season = 2026 and number = 0;

commit;
