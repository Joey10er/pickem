# Pick'em project spec

A website for a private NFL pick'em league of about 45 to 60 players. It replaces a Google Form and an Excel sheet. `prototype.html` is the approved look and behavior: keep its design, and replace its sample data with real data. Phone first.

The owner has a CS degree but builds in the evenings, so keep the code simple, explain setup steps plainly, and work through the phases below one at a time. Stop at the end of each phase so he can try it.

## League rules

- For each game, a player picks ONE of four options: away spread, home spread, over, under.
- A correct pick is 1 point. A push is neither a win nor a loss. Records read W-L-P.
- Season standings rank by wins only. Players with equal wins share a rank.
- Every game counts, whatever day or time it's played: Thursday, holidays, international games and Monday (changed December 29, 2026; Thursday games used to be skipped).
- Each game's line freezes, and its picks open, 48 hours before that game's kickoff (changed December 29, 2026; it used to be one time for the whole week). Everyone picks against the same frozen number.
- Each pick closes when that game kicks off. A game with no pick is a loss.
- One account per player. No shared teams.
- Every week has exactly one winner: most wins, then the closest tiebreaker guess.
- Tiebreaker: each player chooses ANY one of that week's games from a dropdown and guesses its total points. Smallest miss wins, over or under, whichever game each player chose.
- The tiebreaker closes when the chosen game kicks off: after that, neither the game nor the guess can change. Until then a player may switch to any game that hasn't started.

### Defaults the owner can change

- If two players tie on wins AND are equally close, the one who saved their final tiebreaker first wins the week. Changing the game or the guess resets its time. A player with no guess loses the tiebreaker to anyone who made one. If none of the tied players guessed, the one whose last pick was saved earliest wins.
- If a game has no line when it freezes, the first line to arrive counts, and the public log shows it came late.

Keep these as settings on the league or week row, not scattered through the code.

## Fairness is the main feature

The last site was abandoned because players stopped trusting the person who ran it. The owner of this site also plays, so the rules must be enforced by the database, not by the page or by promise.

1. **Hidden picks.** Row level security returns another player's pick only after that game's kickoff, by the database clock. Before then, others see only how many picks someone has in.
2. **Closed at kickoff.** The database rejects any insert, update or delete of a pick after kickoff.
3. **Frozen lines.** A trigger rejects changes to a spread or total after the freeze, except through one correction function that requires a reason.
4. **Public log.** Every pick change is written by trigger to an append-only `pick_log` with the time. A pick's log entries become visible to the league at kickoff. Line corrections, score corrections and admin actions are visible to everyone right away. No one can edit or delete log rows through the site.
5. **No special powers.** A league's commissioner can remove a player and share the league code. The site owner can correct a line or score, with a reason, because every league shares them. Neither can see hidden picks or edit anyone's pick.
6. **Downloadable picks.** After each kickoff anyone can download that game's picks as a CSV, so there are copies outside the database.

Be honest about the limit: whoever owns the Supabase project can still open the database directly. Put that in the README, and suggest a second trusted player as co-owner.

## Stack

Match the owner's existing recipe book site (public repo `Joey10er/recipe-book`):

- Plain HTML, CSS and JavaScript on GitHub Pages. No framework and no build step.
- Supabase for accounts and data, as a NEW project separate from the recipe book.
- Reuse the login from that repo: `login.html`, `usernameToEmail` in `app.js`, `supabase/functions/sign-up/index.ts` and the matching parts of `SETUP.md`. It uses a username and password. Sign-up is open and asks for an email and phone (changed December 30, 2026). Change the made-up email domain to `@pickem.invalid` in both places.
- Turn off open sign-ups in Supabase. Row level security on every table.
- Only the project URL and publishable key go in `config.js`. The secret key and odds key are Supabase secrets. The repo is public, so never commit them.

Password resets: the player asks from the login page, and the site owner texts or emails them a one-time link. The owner never sees a password, but making a link would also let the owner into an account, so every one is logged. Automatic emails would need an email service.

## Data

- `leagues`: name, settings
- `members`: league, user, display name, role (player or commissioner)
- `weeks`: season, number, when its first game freezes, status
- `games`: week, away, home, kickoff (timestamptz), freeze time, home spread, total, scores, status, odds API id
- `picks`: league, user, game, choice (`a`, `h`, `o`, `u`), unique per league, user and game
- `tiebreaks`: league, user, week, chosen game, guess, saved at. One per player per week. Same hiding, kickoff and logging rules as picks, using the chosen game's kickoff
- `season_start`: league, user, W-L-P and weeks won before the site launched, with splits where known
- `pick_log` and `admin_log`: append-only
- `profiles`: user, username, email, phone, whether they run the site. Private to each player
- `photos`: user, a small profile photo. Only its owner can read or change it

Include `league_id` from day one so other groups can start leagues later without a rewrite. Players create and join leagues from the Account tab, each with its own code (added December 30, 2026). A league counts only games that kick off after it was created.

Grade in one SQL function or view, not in the browser. With away score A, home score H, home spread S and total T:

- home: H + S - A
- away: A - H - S
- over: A + H - T
- under: T - A - H

Positive is a win, negative a loss, zero a push. Compute standings from picks and results; never store a running total.

## Lines and scores

The Odds API (https://the-odds-api.com), free plan: 500 credits a month. Check its current docs for exact costs and parameters before coding.

- One scheduled Edge Function pulls NFL spreads and totals and saves them. Players' browsers never call the API.
- Use DraftKings for every line (owner can switch). If it has no line for a game at the freeze, use FanDuel and show that on the game.
- Show the sportsbook and the freeze time on the Picks page.
- Pull lines once a day, take the final pull 5 minutes before each game freezes, then stop changing that game's line.
- Work out each game's day and week in America/New_York, not UTC. Late games fall on the next day in UTC.
- Pull final scores after games end. Retry later rather than polling constantly.
- If a pull fails, keep the last data and show when it was updated. The commissioner can enter a line or score by hand, and it is logged.
- Handle postponed games and changed kickoff times.

## Phases

1. **Accounts and picks.** Schema, security rules, sign-up, login, and the Picks tab saving to the database, using lines entered by hand. Done when two test accounts can pick and neither can see the other's picks before kickoff.
2. **Grading and standings.** Scores entered by hand, plus the Home and League tabs. Import current season records from the league's Excel file into `season_start`.
3. **Automation.** Scheduled lines, the freeze, scores.
4. **Fairness screens.** The log page and the CSV download. The database rules themselves are part of phase 1.
5. **Later, not now.** Super Bowl props. No money handling of any kind.

## Tests that must pass before anyone is invited

- Player A cannot read player B's pick before kickoff, including by calling the Supabase API directly with the publishable key.
- A pick sent one second after kickoff is rejected by the database.
- The commissioner account cannot read hidden picks or change anyone's pick through the API.
- A frozen line cannot be changed without a logged reason.
- Grading is right for a win, a loss and a push on each of the four options.
- Every graded week produces exactly one winner, including when wins and misses are both tied.
- A tiebreaker cannot be saved for, or switched away from, a game that has started.
- Every game in a week appears, and can be picked before its kickoff, including a Wednesday or Thursday game. A Monday night game stays in the right week.
