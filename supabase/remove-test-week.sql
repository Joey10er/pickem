-- Deletes the pretend week and every pick made in it. Real weeks aren't touched.
--
-- The rules don't allow deleting picks after kickoff, so this switches them off
-- for a moment. That only works here in the SQL Editor, never through the site.

begin;

alter table public.picks disable trigger user;
alter table public.tiebreaks disable trigger user;
alter table public.games disable trigger user;

delete from public.pick_log where game_id in
  (select g.id from public.games g join public.weeks w on w.id = g.week_id where w.number = 0);
delete from public.picks where game_id in
  (select g.id from public.games g join public.weeks w on w.id = g.week_id where w.number = 0);
delete from public.tiebreaks where week_id in (select id from public.weeks where number = 0);
delete from public.games where week_id in (select id from public.weeks where number = 0);
delete from public.weeks where number = 0;

alter table public.picks enable trigger user;
alter table public.tiebreaks enable trigger user;
alter table public.games enable trigger user;

commit;
