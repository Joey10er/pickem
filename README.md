# NFL pick'em league

A private pick'em league site: plain HTML, CSS and JavaScript, with Supabase for accounts
and picks. `SPEC.md` has the rules and the plan, and `SETUP.md` has the setup steps.

## Why you can trust it

The person who runs this site also plays, so the database enforces the rules, not the page.
They are in the `.sql` files in the `supabase` folder, which anyone can read.

- Nobody can see your pick until that game kicks off, including the commissioner. Others see
  only how many picks you have in.
- No pick can be added, changed or removed after kickoff, by the database's clock.
- Each game's line freezes, and its picks open, 48 hours before that game's kickoff. A
  correction needs a reason, and it's logged.
- Every pick change is logged, and so is every correction. The log is on the site, under
  League. Nobody can edit it there.
- After each kickoff, anyone can download that game's picks, so there are copies elsewhere.
- A league's commissioner can't change lines or scores. Only the site owner can, with a reason.
- Your email and phone are private. The site owner sees them only if you ask for a password reset.
- The database does the grading, from the picks and the final scores.

## The limit

Whoever owns the Supabase project can still open the database directly. They could read
hidden picks, switch off these rules, or change the log. No code in this repo can prevent
that. To reduce the risk, make a second trusted player a co-owner of the Supabase project, so
no one person is the only one looking.

## Run it on your computer

From this folder, run `python3 -m http.server 8000`, then open http://localhost:8000.

## Publish a change

Browsers keep files for about 10 minutes. When you change a script or `style.css`, raise the
number in every `?v=5` in `index.html` and `login.html`, so nobody gets a mix of old and new files.

## Test the rules

The tests run those files in a throwaway database on your computer. You need Node.

```
cd tests
npm install
npm test
```
