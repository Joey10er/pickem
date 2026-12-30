/*
  The Home and League tabs, and the public log. Standings and grading come from
  the database (supabase/automation-and-standings.sql). Nothing is worked out here.
*/

const VIEWS = ["home", "picks", "league", "account", "log"];
let view = "home";
let standings = { season: [], week: [], counts: [], totals: [] };
let homeMode = "season";   // season or week
let leagueMode = "season"; // season, week or games
let openPlayer = null;     // the user id whose picks are open on the League tab

async function loadTables() {
  const inWeek = { p_league: member.league_id, p_week: week.id };
  const [season, weekRows, counts, totals] = await Promise.all([
    ask(db.rpc("season_table", { p_league: member.league_id, p_season: week.season })),
    ask(db.rpc("week_table", inWeek)),
    ask(db.rpc("pick_counts", inWeek)),
    ask(db.rpc("pick_totals", inWeek)),
  ]);
  return { season, week: weekRows, counts, totals };
}

const record = (row) => (row ? [row.wins, row.losses, row.pushes].join("-") : "0-0-0");
const anyFinal = () => games.some((game) => results[game.id]);
const nameOf = (userId) =>
  standings.season.find((row) => row.user_id === userId)?.display_name ?? "A removed player";

function ordinal(n) {
  const teen = n % 100 > 10 && n % 100 < 14;
  return n + (teen ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th");
}

// ---------- Tabs ----------

function route() {
  if (!games.length && !emptyShown) return; // still loading
  const name = window.location.hash.slice(1);
  view = VIEWS.includes(name) ? name : "home";
  // The Account tab works without a league or games, but not without a login
  const blocked = emptyShown && !(view === "account" && profile);
  for (const each of VIEWS) get("v-" + each).hidden = blocked || each !== view;
  get("empty").hidden = !blocked;
  for (const link of document.querySelectorAll("nav a")) {
    const current = link.hash === "#" + (view === "log" ? "league" : view);
    if (current) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  showHeader();
  if (blocked) return;
  if (view === "log") showLog();
  if (view === "account") showAccount();
}
window.addEventListener("hashchange", () => {
  openPlayer = null;
  route();
  if (games.length) showLeague();
  window.scrollTo(0, 0);
});

function showSegments(id, options, chosen, choose) {
  get(id).innerHTML = Object.entries(options).map(([value, label]) =>
    `<button data-value="${value}" aria-pressed="${value === chosen}">${label}</button>`).join("");
  get(id).onclick = (event) => event.target.dataset.value && choose(event.target.dataset.value);
}

// ---------- Home ----------

// A list of games with one player's picks and how they did
function pickRows(theirs, isMe) {
  return games.map((game) => {
    const choice = theirs[game.id];
    const final = results[game.id];
    const outcome = final && (choice ? final[choice] : "l");
    const hidden = !choice && !isMe && !hasStarted(game);
    const text = choice ? pickLabel(game, choice) : hidden ? "Hidden until kickoff" : "No pick";
    const ending = { w: ", hit", l: ", miss", p: ", push" }[outcome] ?? "";
    const when = final ? `${game.away_score}–${game.home_score}`
      : game.status === "postponed" ? "Postponed" : `${dayOf(game.kickoff).slice(0, 3)} ${timeOf(game.kickoff)}`;
    return `<div class="row"><span><strong>${escapeHtml(game.away)} at ${escapeHtml(game.home)}</strong> ${when}</span>
      <b class="${hidden ? "hid" : { w: "y", l: "x" }[outcome] ?? ""}">${escapeHtml(text)}${ending}</b></div>`;
  }).join("");
}

function showHome() {
  showSegments("home-seg", { season: "Season", week: weekName() }, homeMode, (mode) => { homeMode = mode; showHome(); });

  let splits = standings.season.find((row) => row.user_id === member.user_id).splits;
  if (homeMode === "week") {
    splits = { f: [0, 0, 0], d: [0, 0, 0], o: [0, 0, 0], u: [0, 0, 0] };
    for (const game of games) {
      const choice = picks[game.id];
      if (!choice || !results[game.id]) continue;
      const side = choice === "o" || choice === "u" ? choice
        : game.home_spread === 0 ? null : (game.home_spread < 0) === (choice === "h") ? "f" : "d";
      if (side) splits[side][["w", "l", "p"].indexOf(results[game.id][choice])]++;
    }
  }
  get("splits").innerHTML = Object.entries({ f: "Favorites", d: "Underdogs", o: "Overs", u: "Unders" }).map(([key, name]) => {
    const [wins, losses] = splits[key];
    const percent = wins + losses ? Math.round((wins / (wins + losses)) * 100) : 0;
    return `<div><div class="n">${splits[key].join("-")}</div><span>${name}<em>${wins + losses ? percent + "%" : "–"}</em></span>
      <div class="meter"><i style="width:${percent}%"></i></div></div>`;
  }).join("");

  get("recap-title").textContent = weekName();
  get("recap-record").textContent = anyFinal()
    ? record(standings.week.find((row) => row.user_id === member.user_id))
    : `${games.filter((game) => picks[game.id]).length}/${games.length} picked`;
  get("recap").innerHTML = pickRows(picks, true);
}

// ---------- League ----------

function showLeague() {
  showSegments("league-seg", { season: "Season", week: weekName(), games: "By game" }, leagueMode,
    (mode) => { leagueMode = mode; showLeague(); });
  get("week-pick").hidden = weeks.length < 2;
  get("week-pick").innerHTML = weeks.map((w) => `<option value="${w.id}">${weekName(w)}</option>`).reverse().join("");
  get("week-pick").value = week.id;

  get("league-main").hidden = openPlayer !== null;
  get("player").hidden = openPlayer === null;
  get("standings").hidden = leagueMode === "games";
  get("by-game").hidden = leagueMode !== "games";
  if (openPlayer) return showPlayer();
  if (leagueMode === "games") return showByGame();
  showTable();
}

function showTable() {
  const search = get("search").value.trim().toLowerCase();
  const inWeek = leagueMode === "week";
  const started = anyFinal();
  const winner = standings.week.find((row) => row.won);
  get("standings-note").textContent = inWeek && winner
    ? `${winner.display_name} won ${weekName()}. Tap a player to see their picks.`
    : "Tap a player to see their picks.";
  get("col-3").textContent = !inWeek ? "Weeks won" : started ? "Off by" : "";
  get("col-4").textContent = inWeek && !started ? "Picks in" : "Record";

  const counts = Object.fromEntries(standings.counts.map((row) => [row.user_id, row.picked]));
  const rows = (inWeek ? standings.week : standings.season)
    .filter((row) => row.display_name.toLowerCase().includes(search));
  get("rows").innerHTML = rows.map((row) => `
    <tr class="${row.user_id === member.user_id ? "me" : ""}" data-user="${row.user_id}">
      <td>${inWeek && !started ? "–" : row.place}</td>
      <td><button>${escapeHtml(row.display_name)}</button>${row.display_name === owners[member.league_id] ? ' <span class="tag">Owner</span>' : ""}${inWeek && row.won ? " (winner)" : ""}</td>
      <td>${!inWeek ? row.weeks_won : started ? row.miss ?? "–" : ""}</td>
      <td>${inWeek && !started ? `${counts[row.user_id] ?? 0}/${games.length}` : record(row)}</td>
    </tr>`).join("") || "<tr><td></td><td>No player by that name</td><td></td><td></td></tr>";
}

function showByGame() {
  const closed = games.filter(hasStarted);
  if (!closed.length) {
    get("by-game").innerHTML = '<div class="lock"><h2>Hidden until kickoff</h2><p>Nobody can see anyone else\'s pick until that game starts.</p></div>';
    return;
  }
  get("by-game").innerHTML = '<div class="lg">' + closed.map((game) => {
    const totals = Object.fromEntries(standings.totals
      .filter((row) => row.game_id === game.id).map((row) => [row.choice, row.picked]));
    const most = Math.max(1, ...Object.values(totals));
    return `<article>
      <div class="gh"><span>${escapeHtml(matchup(game))}</span><span>${results[game.id] ? `${game.away_score}–${game.home_score}` : "Closed"}</span></div>
      ${CHOICES.map((choice) => `<div class="r ${picks[game.id] === choice ? "me" : ""}"><b>${escapeHtml(pickLabel(game, choice))}</b>
        <div class="t"><i style="width:${((totals[choice] ?? 0) / most) * 100}%"></i></div><span>${totals[choice] ?? 0}</span></div>`).join("")}
      <button class="link" data-download="${game.id}">Download these picks</button>
    </article>`;
  }).join("") + "</div>";
}

// Another player's picks. The database leaves out the ones that are still hidden.
async function showPlayer() {
  const userId = openPlayer;
  const theirs = { league_id: member.league_id, user_id: userId };
  try {
    const [rows, guess] = await Promise.all([
      ask(db.from("picks").select("game_id, choice").match(theirs).in("game_id", games.map((game) => game.id))),
      ask(db.from("tiebreaks").select("*").match({ ...theirs, week_id: week.id }).maybeSingle()),
    ]);
    if (openPlayer !== userId) return; // someone else was opened in the meantime
    const row = standings.week.find((each) => each.user_id === userId);
    const game = guess && games.find((each) => each.id === guess.game_id);
    get("player").innerHTML = `<div class="bar"><button class="b" id="back">Back to standings</button></div>
      <div class="hr"><h2>${escapeHtml(nameOf(userId))}, ${weekName()}</h2><span class="n">${anyFinal() ? record(row) : ""}</span></div>
      ${pickRows(Object.fromEntries(rows.map((each) => [each.game_id, each.choice])), userId === member.user_id)}
      <div class="row"><span><strong>Tiebreaker</strong> ${game ? escapeHtml(matchup(game)) + (row?.miss != null ? `, off by ${row.miss}` : "") : ""}</span>
        <b class="${game ? "" : "hid"}">${game ? guess.guess + " points" : "None to show yet"}</b></div>`;
    get("back").onclick = () => { openPlayer = null; showLeague(); };
  } catch {
    toast("Couldn't load those picks. Please try again.");
  }
}

get("rows").addEventListener("click", (event) => {
  const user = event.target.closest("tr")?.dataset.user;
  if (!user) return;
  openPlayer = user;
  showLeague();
  window.scrollTo(0, 0);
});
get("search").addEventListener("input", showTable);
get("week-pick").addEventListener("change", () => {
  chosenWeek = Number(get("week-pick").value);
  if (chosenWeek === currentWeek.id) chosenWeek = undefined; // move on when the week does
  tieUnsaved = false;
  endUndo();
  refresh();
});

// Saves one game's picks as a spreadsheet file, so copies exist outside the database
get("by-game").addEventListener("click", async (event) => {
  const game = games.find((each) => each.id === Number(event.target.dataset.download));
  if (!game) return;
  try {
    const match = { league_id: member.league_id, game_id: game.id };
    const [rows, guesses] = await Promise.all([
      ask(db.from("picks").select("*").match(match).order("saved_at")),
      ask(db.from("tiebreaks").select("*").match(match).order("saved_at")),
    ]);
    const lines = [
      ["Player", "Game", "Type", "Pick", "Saved (UTC)"],
      ...rows.map((row) => [nameOf(row.user_id), `${game.away} at ${game.home}`, "Pick", pickLabel(game, row.choice), row.saved_at]),
      ...guesses.map((row) => [nameOf(row.user_id), `${game.away} at ${game.home}`, "Tiebreaker", row.guess, row.saved_at]),
    ];
    const text = lines.map((line) => line.map((cell) => `"${String(cell).replaceAll('"', '""')}"`).join(",")).join("\r\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
    link.download = `${weekName().toLowerCase().replace(" ", "-")}-${game.away}-at-${game.home}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  } catch {
    toast("Couldn't download those picks. Please try again.");
  }
});

// ---------- Public log ----------

// Lines and scores are fixed by the site owner, who may not be in this league
const actorName = (userId) =>
  standings.season.some((row) => row.user_id === userId) ? nameOf(userId) : "the site owner or a removed player";

async function showLog() {
  get("pick-log-title").textContent = `${weekName()} pick changes`;
  showTools();
  try {
    const closed = games.filter(hasStarted);
    const [admin, changes] = await Promise.all([
      ask(db.from("admin_log").select("*").order("id", { ascending: false }).limit(100)),
      closed.length ? ask(db.from("pick_log").select("*")
        .in("game_id", closed.map((game) => game.id)).order("id", { ascending: false }).limit(1000)) : [],
    ]);
    const time = (at) => `${dayOf(at)}, ${timeOf(at)} ET`;
    get("admin-log").innerHTML = admin.map((entry) => `<div class="row"><span>
      <strong>${escapeHtml(entry.action[0].toUpperCase() + entry.action.slice(1))}:</strong> ${escapeHtml(entry.details)}
      ${entry.reason ? `<br>Reason: ${escapeHtml(entry.reason)}` : ""}
      <br>${time(entry.at)}, ${entry.actor ? "by " + escapeHtml(actorName(entry.actor)) : "automatic or directly in the database"}</span></div>`).join("")
      || '<p class="note">Nothing yet.</p>';
    get("pick-log").innerHTML = changes.map((entry) => {
      const game = games.find((each) => each.id === entry.game_id);
      const what = entry.kind === "pick" ? pickLabel(game, entry.choice) : `tiebreaker, ${entry.guess} points`;
      const did = { insert: "picked", update: "changed to", delete: "removed" }[entry.action];
      return `<div class="row"><span><strong>${escapeHtml(nameOf(entry.user_id))}</strong> ${did} ${escapeHtml(what)}
        (${escapeHtml(game.away)} at ${escapeHtml(game.home)})<br>${time(entry.at)}${entry.changed_by === entry.user_id ? "" : ", <strong>not by the player</strong>"}</span></div>`;
    }).join("") || '<p class="note">Nothing yet.</p>';
  } catch {
    toast("Couldn't load the log. Please try again.");
  }
}

// ---------- Site owner tools ----------

function showTools() {
  get("tools").hidden = !profile.is_owner;
  const chosen = get("tool-game").value;
  get("tool-game").innerHTML = games.map((game) => `<option value="${game.id}">${escapeHtml(matchup(game))}</option>`).join("");
  if (games.some((game) => String(game.id) === chosen)) get("tool-game").value = chosen;
  else fillTool();
}

function fillTool() {
  const game = games.find((each) => each.id === Number(get("tool-game").value));
  const score = get("tool-kind").value === "score";
  get("tool-label-1").textContent = score ? teamName(game.away) : `${teamName(game.home)} spread`;
  get("tool-label-2").textContent = score ? teamName(game.home) : "Total";
  get("tool-1").value = (score ? game.away_score : game.home_spread) ?? "";
  get("tool-2").value = (score ? game.home_score : game.total) ?? "";
  get("tool-1").step = get("tool-2").step = score ? "1" : "0.5";
}
get("tool-game").addEventListener("change", fillTool);
get("tool-kind").addEventListener("change", fillTool);

get("tool-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.submitter;
  const [first, second] = [Number(get("tool-1").value), Number(get("tool-2").value)];
  const about = { p_game: Number(get("tool-game").value), p_reason: get("tool-reason").value };
  button.disabled = true;
  try {
    await ask(get("tool-kind").value === "score"
      ? db.rpc("correct_score", { ...about, p_away_score: first, p_home_score: second })
      : db.rpc("correct_line", { ...about, p_home_spread: first, p_total: second }));
    get("tool-reason").value = "";
    toast("Saved and logged.");
    await refresh();
  } catch (error) {
    toast(error.code === "P0001" ? error.message : "That didn't save. Please try again.");
  }
  button.disabled = false;
});

start();
