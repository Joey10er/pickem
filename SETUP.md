# Setting up the league

GitHub Pages can only hand out files, so accounts and picks live in Supabase, a
hosted database. Use a project of its own, separate from the recipe book. If you have
more than one project, the links below ask which one to open.

## 1. Create the database
1. Open the [SQL Editor](https://supabase.com/dashboard/project/_/sql/new).
2. Paste in all of `supabase/schema.sql` and click **Run**. If Supabase shows a warning
   about the query, confirm it: the file turns on row level security itself.
3. It should say "Success. No rows returned". Run this file only once.

## 2. Turn off open sign-ups
1. Open [Authentication > Sign In / Providers](https://supabase.com/dashboard/project/_/auth/providers).
2. Turn off **Allow new users to sign up** and save. Leave the **Email** provider on.

Accounts can then only be made through the site's own sign-up form.

## 3. Add leagues, accounts and photos
First finish "Turning on automatic lines and scores" below. Then, in the SQL Editor, run all of
`supabase/photos.sql`, then all of `supabase/leagues.sql`, once each.

## 4. Add the sign-up function
1. Open [Edge Functions](https://supabase.com/dashboard/project/_/functions) and choose
   **Deploy a new function > Via Editor**.
2. Name it exactly `sign-up`. Replace the sample code with all of
   `supabase/functions/sign-up/index.ts`, then click **Deploy function**.
3. Open the function's settings and turn **Verify JWT** off. People signing up aren't
   logged in yet.

## 5. Connect the site
Open [Settings > API Keys](https://supabase.com/dashboard/project/_/settings/api-keys) and copy
the publishable key (`sb_publishable_...`) into `config.js`. The project URL is in the
**Connect** window, opened from the top of the dashboard. Never use the secret key here.

## 6. Make yourself the site owner
Create your account on the site, then run this in the SQL Editor with your username:

```sql
update public.profiles set is_owner = true where username = 'Joey';
```

The site owner can fix lines and scores, which every league shares, and make password reset
links. Being a league's commissioner is separate: whoever creates a league gets that.

## Leagues
Anyone with an account can start a league from the **Account** tab. Its commissioner gets a code
and an invite link there. A league counts only games that kick off after it was created.

## Trying it with a pretend week
Run `supabase/test-week.sql` in the SQL Editor. When you're done, run
`supabase/remove-test-week.sql`.

To start over, `supabase/remove-all-players.sql` deletes every account, league and pick.
Deleting a user in the dashboard fails once they've joined a league, because their history
points to their account.

## Turning on automatic lines and scores
1. Get a free key at [The Odds API](https://the-odds-api.com). It arrives by email.
2. In [Edge Functions > Secrets](https://supabase.com/dashboard/project/_/functions/secrets), add
   `ODDS_API_KEY` with the key as its value. Never put it in this repo.
3. In [Edge Functions](https://supabase.com/dashboard/project/_/functions), deploy a second function
   the same way as `sign-up`. Name it exactly `sync`, paste in all of
   `supabase/functions/sync/index.ts`, and turn **Verify JWT** off.
4. In the SQL Editor, run all of `supabase/automation-and-standings.sql` once. It also deletes
   the practice weeks and their picks. If you copied this project, first change the web
   address near the end of the file to your own project's.

Within a minute or two, the coming week's games and lines show up. After that:

- Each game's line freezes, and its picks open, 48 hours before its kickoff. The last update
  is 5 minutes before that. Until then, lines update about once a day.
- New games are added about 8 days ahead, whatever day they're on.
- Final scores come in from about 3 hours after each kickoff.
- Kickoff times are checked every hour.

To see how things are going, run `supabase/check-setup.sql`. If a pull has a problem it says so,
and the last good lines are kept.

## Turning on profile photos
In the SQL Editor, run all of `supabase/photos.sql` once.

## Each new season
Add a row with the Wednesday of week 1:

```sql
insert into public.seasons (season, first_wednesday) values (2027, '2027-09-08');
```

To keep playing in the playoffs, raise `last_week` for that season (the wild card round is 19).

## Correcting a line or a score
On the site, open **League > See the public log**. As site owner you get a form there. It changes
every league, needs a reason, and everyone can see it.

If a game is called off for good, mark it postponed so the week can finish without it:

```sql
update public.games set status = 'postponed' where id = 12;
```

## If a player forgets their password
They choose **Forgot password?** on the login page. The request shows up in your **Account** tab.
Make a link there and text or email it. Nothing alerts you, so ask them to tell you too.
Passwords are stored scrambled, so nobody can look one up.

If you forget your own, run this, then log in and it's done. The change is logged.

```sql
update auth.users
set encrypted_password = extensions.crypt('new-password-here', extensions.gen_salt('bf'))
where email = 'your-username@pickem.invalid'; -- lowercase
```
