-- Week 17 of the 2026 season, entered by hand. Paste into the SQL Editor and Run.
--
-- This is a practice week, so running this freezes the lines and opens picks right
-- away instead of on Wednesday at 11:59 PM Eastern. After that the database rejects
-- changed lines. Each game's picks lock at its own kickoff.
-- DraftKings lines as listed by ESPN on December 29.
-- Columns: away, home, kickoff (Eastern), home spread, total.

begin;

insert into public.weeks (season, number, freeze_at)
values (2026, 17, '2026-12-30 23:59 America/New_York')
on conflict (season, number) do update set freeze_at = excluded.freeze_at;

insert into public.games (week_id, away, home, kickoff, home_spread, total, sportsbook)
select w.id, g.away, g.home, g.kickoff::timestamptz, g.home_spread, g.total, 'DraftKings'
from public.weeks w
cross join (values
  ('WAS', 'JAX', '2027-01-02 16:30 America/New_York',   -7.0, 45.5),
  ('KC',  'LAC', '2027-01-02 20:00 America/New_York',    7.0, 43.5),
  ('LAR', 'TB',  '2027-01-03 13:00 America/New_York',    3.5, 40.5),
  ('MIN', 'NYJ', '2027-01-03 13:00 America/New_York',    4.5, 37.5),
  ('PIT', 'TEN', '2027-01-03 13:00 America/New_York',    1.5, 37.5),
  ('NYG', 'DAL', '2027-01-03 13:00 America/New_York',   -3.0, 53.5),
  ('BUF', 'MIA', '2027-01-03 13:00 America/New_York',   17.5, 43.5),
  ('IND', 'CLE', '2027-01-03 13:00 America/New_York',   -4.5, 40.5),
  ('NO',  'ATL', '2027-01-03 13:00 America/New_York',    3.0, 44.5),
  ('SEA', 'CAR', '2027-01-03 13:00 America/New_York',    3.0, 45.5),
  ('LV',  'ARI', '2027-01-03 16:05 America/New_York',    5.5, 46.5),
  ('DET', 'CHI', '2027-01-03 16:25 America/New_York',   -3.5, 50.5),
  ('PHI', 'SF',  '2027-01-03 16:25 America/New_York',  -17.5, 40.5),
  ('DEN', 'NE',  '2027-01-03 20:20 America/New_York',    3.0, 38.5),
  ('HOU', 'GB',  '2027-01-04 20:15 America/New_York',   -3.5, 42.5)
) as g (away, home, kickoff, home_spread, total)
where w.season = 2026 and w.number = 17
on conflict (week_id, away, home) do update set
  kickoff = excluded.kickoff,
  home_spread = excluded.home_spread,
  total = excluded.total,
  sportsbook = excluded.sportsbook;

-- Freeze now, which opens picks. For a normal week, leave this part out.
update public.weeks set freeze_at = clock_timestamp()
where season = 2026 and number = 17 and freeze_at > clock_timestamp();

commit;
