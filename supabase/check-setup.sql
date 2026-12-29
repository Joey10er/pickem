-- Shows whether everything is running. It changes nothing, so run it any time.

select 'Rules switched on (should be 7 of 7)' as "check",
  count(*) filter (where tgenabled = 'O') || ' of ' || count(*) as result
from pg_trigger
where not tgisinternal
  and tgrelid in ('public.picks'::regclass, 'public.tiebreaks'::regclass, 'public.games'::regclass)
union all
select 'Scheduled jobs (should be 2)', count(*)::text from cron.job where jobname like 'pickem-%'
union all
select 'Newest week', coalesce((
  select 'Week ' || w.number || ', ' || count(g.id) || ' games, ' || count(g.home_spread) || ' with lines'
  from public.weeks w left join public.games g on g.week_id = w.id
  group by w.id order by w.freeze_at desc limit 1), 'none yet')
union all
select 'Next game to open', coalesce((
  select away || ' at ' || home || ', ' || to_char(freeze_at at time zone 'America/New_York', 'Dy Mon DD HH12:MI AM')
  from public.games where freeze_at > now() and status = 'scheduled' order by freeze_at, id limit 1), 'none loaded')
union all
select 'Last ' || task || ' pull', coalesce(to_char(last_success at time zone 'America/New_York', 'Mon DD HH12:MI AM'), 'none yet')
  || coalesce('. Problem: ' || last_error, '')
from public.sync_status;
