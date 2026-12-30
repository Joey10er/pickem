-- DELETES EVERY ACCOUNT, league, pick and pick history. It can't be undone.
-- Games, lines and scores stay. Run it only to start over.
--
-- Deleting users in the Supabase dashboard fails because their picks and league
-- records point to them. This removes those first.
-- It refuses once anyone has a pick in a game that has started, so it can't wipe
-- out a league that's under way.

begin;

do $$
begin
  if exists (select 1 from public.picks p join public.games g on g.id = p.game_id
    join public.weeks w on w.id = g.week_id where g.kickoff <= now() and w.number > 0) then
    raise exception 'Someone has a pick in a game that has started. Nothing was deleted.';
  end if;
end;
$$;

alter table public.picks disable trigger user;
alter table public.tiebreaks disable trigger user;

delete from public.pick_log;
delete from public.picks;
delete from public.tiebreaks;
delete from public.season_start;
delete from public.admin_log where league_id is not null;
delete from public.members;
delete from public.leagues;
delete from auth.users;

alter table public.picks enable trigger user;
alter table public.tiebreaks enable trigger user;

commit;

select 'Accounts left: ' || count(*) as result from auth.users;
