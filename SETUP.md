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

Accounts can then only be made with your invite code.

## 3. Add your invite code
1. Open [Edge Functions > Secrets](https://supabase.com/dashboard/project/_/functions/secrets).
2. Key: `INVITE_CODE`. Value: a long phrase to give your players. Click **Save**.

Never put the code in this repo. The repo is public.

To send someone a link with the code already filled in, add it to the end of the login
page's address, with `%20` in place of any spaces: `login.html#invite=THE-CODE`. Send it
privately, because anyone with the link can join.

## 4. Add the sign-up function
1. Open [Edge Functions](https://supabase.com/dashboard/project/_/functions) and choose
   **Deploy a new function > Via Editor**.
2. Name it exactly `sign-up`. Replace the sample code with all of
   `supabase/functions/sign-up/index.ts`, then click **Deploy function**.
3. Open the function's settings and turn **Verify JWT** off. People signing up aren't
   logged in yet, so the function checks the invite code instead.

## 5. Connect the site
Open [Settings > API Keys](https://supabase.com/dashboard/project/_/settings/api-keys) and copy
the publishable key (`sb_publishable_...`) into `config.js`. The project URL is in the
**Connect** window, opened from the top of the dashboard. Never use the secret key here.

## 6. Make yourself commissioner
Create your account on the site, then run this in the SQL Editor with your username:

```sql
update public.members set role = 'commissioner' where display_name = 'Joey';
```

## Trying it with a pretend week
Run `supabase/test-week.sql` in the SQL Editor. When you're done, run
`supabase/remove-test-week.sql`. To delete a test account after that:

```sql
delete from public.members where display_name = 'Test2';
delete from auth.users where email = 'test2@pickem.invalid'; -- lowercase
```

## Adding a real week
Until phase 3 does this automatically, copy `supabase/week-17.sql`, change the week, the
freeze time and the games, and run it before Wednesday at 11:59 PM Eastern. You can edit
and run it again until the freeze.

## Correcting a frozen line
This needs a reason, and the whole league can see it in the log. Find the game's id
in the `games` table, then run this with the new home spread and total:

```sql
select public.correct_line(12, -3.5, 45.5, 'Typed the wrong number');
```

## If a player forgets their password
Accounts have no email, so you reset it. Run this with their username in lowercase,
then tell them the new password. The reset is logged automatically.

```sql
update auth.users
set encrypted_password = extensions.crypt('new-password-here', extensions.gen_salt('bf'))
where email = 'their-username@pickem.invalid';
```
