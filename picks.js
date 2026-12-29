/*
  The Picks page. It shows and saves picks, but it doesn't enforce the rules:
  the database does (supabase/schema.sql). If the two disagree, the database
  wins, and the page shows its message and reloads.
*/

const get = (id) => document.getElementById(id);
const CHOICES = ["a", "h", "o", "u"]; // away, home, over, under

const TEAMS = {
  ARI: ["Cardinals", "#97233f"], ATL: ["Falcons", "#a71930"], BAL: ["Ravens", "#241773"],
  BUF: ["Bills", "#00338d"], CAR: ["Panthers", "#00699b"], CHI: ["Bears", "#0b162a"],
  CIN: ["Bengals", "#c2370b"], CLE: ["Browns", "#5c2c0c"], DAL: ["Cowboys", "#003a70"],
  DEN: ["Broncos", "#c23c0c"], DET: ["Lions", "#0069a3"], GB: ["Packers", "#203731"],
  HOU: ["Texans", "#03202f"], IND: ["Colts", "#002c5f"], JAX: ["Jaguars", "#00616f"],
  KC: ["Chiefs", "#c8102e"], LAC: ["Chargers", "#0069a8"], LAR: ["Rams", "#003594"],
  LV: ["Raiders", "#333"], MIA: ["Dolphins", "#00737b"], MIN: ["Vikings", "#4f2683"],
  NE: ["Patriots", "#002244"], NO: ["Saints", "#6b5a2e"], NYG: ["Giants", "#0b2265"],
  NYJ: ["Jets", "#125740"], PHI: ["Eagles", "#004c54"], PIT: ["Steelers", "#222"],
  SEA: ["Seahawks", "#002244"], SF: ["49ers", "#aa0000"], TB: ["Buccaneers", "#b00a0a"],
  TEN: ["Titans", "#0c2340"], WAS: ["Commanders", "#5a1414"],
};

let member;       // the logged-in player's row in the league
let week;         // the week on screen
let games = [];
let picks = {};   // my picks: game id -> choice
let tiebreak;     // my saved tiebreaker, if any
let clockGap = 0; // how far this device's clock is from the database's

// ---------- Small helpers ----------

const now = () => Date.now() + clockGap;
const isOpen = () => now() >= Date.parse(week.freeze_at);
const hasStarted = (game) => now() >= Date.parse(game.kickoff);
const canPick = (game) => isOpen() && !hasStarted(game) && game.status === "scheduled";

const eastern = (options) => (time) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", ...options }).format(new Date(time));
const dayOf = eastern({ weekday: "long", month: "short", day: "numeric" });
const timeOf = eastern({ hour: "numeric", minute: "2-digit" });

const signed = (number) => (number > 0 ? "+" : "") + number;
const teamName = (team) => TEAMS[team]?.[0] ?? team;
const matchup = (game) => teamName(game.away) + " at " + teamName(game.home);

// The number on a button, such as +7 or 45.5. Empty if there's no line yet.
function lineFor(game, choice) {
  if (choice === "o" || choice === "u") return game.total ?? "";
  if (game.home_spread === null) return "";
  if (game.home_spread === 0) return "PK";
  return signed(choice === "h" ? game.home_spread : -game.home_spread);
}

// A pick in words, such as "WAS +7" or "Over 45.5"
function pickLabel(game, choice) {
  const side = { a: game.away, h: game.home, o: "Over", u: "Under" }[choice];
  return side + " " + lineFor(game, choice);
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

let toastTimer;
function toast(text) {
  get("toast").textContent = text;
  get("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (get("toast").hidden = true), 6000);
}

// Runs a database request and gives back its rows, or throws its error
async function ask(request) {
  const { data, error } = await request;
  if (error) throw error;
  return data;
}

// ---------- Loading ----------

// Shows the newest week whose picks have opened, or else the next one coming up
async function findWeek() {
  const weeks = await ask(db.from("weeks").select("*").order("freeze_at"));
  return weeks.filter((w) => Date.parse(w.freeze_at) <= now()).pop() ?? weeks[0];
}

async function load() {
  week = await findWeek();
  if (!week) return showEmpty("No games yet", "The first week hasn't been added.");

  const mine = { league_id: member.league_id, user_id: member.user_id };
  const [gameRows, tieRow, counts] = await Promise.all([
    ask(db.from("league_games").select("*")
      .match({ league_id: member.league_id, week_id: week.id }).order("kickoff").order("id")),
    ask(db.from("tiebreaks").select("*").match({ ...mine, week_id: week.id }).maybeSingle()),
    ask(db.rpc("pick_counts", { p_league: member.league_id, p_week: week.id })),
  ]);
  if (!gameRows.length) return showEmpty("No games yet", "This week's games haven't been added.");

  games = gameRows;
  tiebreak = tieRow;
  clockGap = Date.parse(games[0].server_time) - Date.now();
  const rows = await ask(
    db.from("picks").select("game_id, choice").match(mine).in("game_id", games.map((g) => g.id))
  );
  picks = Object.fromEntries(rows.map((row) => [row.game_id, row.choice]));

  get("empty").hidden = true;
  get("picks").hidden = false;
  showAll();
  showWho(counts);
}

function showEmpty(heading, text) {
  get("empty").innerHTML = `<h2>${heading}</h2><p>${text}</p>`;
  get("empty").hidden = false;
  get("picks").hidden = true;
}

// ---------- Showing ----------

let shownState; // which games were open the last time the page was drawn
const openState = () => isOpen() + ":" + games.filter(canPick).length;

function showAll() {
  shownState = openState();
  showHeader();
  showGames();
  showTiebreak();
}

function showHeader() {
  const done = Object.keys(picks).length;
  get("title").textContent = week.number ? `Week ${week.number} picks` : "Test week picks";
  get("count").textContent = `${done}/${games.length}`;
  get("sub").textContent = done === games.length
    ? "Touchdown. You're all in."
    : "One pick per game. One point each.";
  get("ball").style.left = 5 + (done / games.length) * 90 + "%";

  const books = [...new Set(games.map((game) => game.sportsbook).filter(Boolean))].join(" and ");
  const freeze = `${dayOf(week.freeze_at)}, ${timeOf(week.freeze_at)} ET`;
  get("lines").textContent =
    (books ? `Lines from ${books}. ` : "") +
    (isOpen()
      ? `Frozen ${freeze}. Change any pick until that game kicks off. Tap a pick again to remove it.`
      : `Lines can still move. They freeze, and picks open, ${freeze}.`);

  get("auto").disabled = !games.some((game) => canPick(game) && !picks[game.id]);
  get("clear").disabled = !undo && !games.some((game) => canPick(game) && picks[game.id]);
}

function optionButton(game, choice) {
  const team = { a: game.away, h: game.home }[choice];
  const line = lineFor(game, choice);
  const word = choice === "o" ? "Over" : "Under";
  const chip = team
    ? `<span class="chip n" style="background:${TEAMS[team]?.[1] ?? "#333"}">${escapeHtml(team)}</span>`
    : `<span class="chip t n">${word}</span>`;
  return `<button class="o" data-game="${game.id}" data-choice="${choice}"
    aria-pressed="${picks[game.id] === choice}" ${canPick(game) && line !== "" ? "" : "disabled"}
    aria-label="${escapeHtml(team ? teamName(team) : word)} ${line}">${chip}<span class="n">${line || "–"}</span></button>`;
}

function showGames() {
  let day = "";
  let html = "";
  for (const game of games) {
    if (dayOf(game.kickoff) !== day) {
      html += (day ? "</div>" : "") + `<h2>${dayOf(game.kickoff)}</h2><div class="games">`;
      day = dayOf(game.kickoff);
    }
    const label = game.status === "postponed" ? "Postponed"
      : hasStarted(game) ? "Closed" : timeOf(game.kickoff) + " ET";
    html += `<article>
      <div class="gh"><span>${escapeHtml(matchup(game))}</span><span>${label}</span></div>
      <div class="four">${CHOICES.map((choice) => optionButton(game, choice)).join("")}</div>
      ${hasStarted(game) && !picks[game.id] ? '<p class="res x">No pick, no point</p>' : ""}
    </article>`;
  }
  get("list").innerHTML = html + "</div>";
}

function showTiebreak() {
  const saved = tiebreak && games.find((game) => game.id === tiebreak.game_id);
  const locked = !isOpen() || (saved && !canPick(saved)) || !games.some(canPick);

  // Don't overwrite what someone is in the middle of typing or choosing
  if (locked || !tieUnsaved) {
    const chosen = saved ?? games.findLast(canPick) ?? games.at(-1);
    get("tie-game").innerHTML = games.map((game) =>
      `<option value="${game.id}" ${canPick(game) || game === saved ? "" : "disabled"}>${escapeHtml(matchup(game))}</option>`
    ).join("");
    get("tie-game").value = chosen.id;
    get("tie").value = tiebreak?.guess ?? "";
  }
  get("tie-game").disabled = get("tie").disabled = locked;
  get("tie-note").textContent = saved
    ? `Saved: ${matchup(saved)}, ${tiebreak.guess} points.${locked ? " Closed." : ""}`
    : locked ? (isOpen() ? "Closed. You didn't make a guess." : "") : "Not saved yet. Type a guess to save it.";
}

// The list of players, with how many picks each has in
function showWho(counts) {
  const openNames = new Set([...document.querySelectorAll(".who[open]")].map((el) => el.dataset.user));
  get("who").replaceChildren(...counts.map((player) => {
    const el = document.createElement("details");
    el.className = "who" + (player.user_id === member.user_id ? " me" : "");
    el.dataset.user = player.user_id;
    el.innerHTML = `<summary><span>${escapeHtml(player.display_name)}</span><b>${player.picked} of ${games.length} in</b></summary><div></div>`;
    el.addEventListener("toggle", () => el.open && showPlayer(el));
    el.open = openNames.has(player.user_id);
    return el;
  }));
}

// One player's picks. The database leaves out the ones that are still hidden.
async function showPlayer(el) {
  try {
    const rows = await ask(
      db.from("picks").select("game_id, choice")
        .match({ league_id: member.league_id, user_id: el.dataset.user })
        .in("game_id", games.map((game) => game.id))
    );
    const theirs = Object.fromEntries(rows.map((row) => [row.game_id, row.choice]));
    const isMe = el.dataset.user === member.user_id;
    el.lastElementChild.innerHTML = games.map((game) => {
      const choice = theirs[game.id];
      const hidden = !choice && !isMe && !hasStarted(game);
      const text = choice ? pickLabel(game, choice) : hidden ? "Hidden until kickoff" : "No pick";
      return `<div class="row"><span>${escapeHtml(game.away + " at " + game.home)}</span><b class="${hidden ? "hid" : ""}">${escapeHtml(text)}</b></div>`;
    }).join("");
  } catch {
    toast("Couldn't load those picks. Please try again.");
  }
}

// ---------- Saving ----------

// Saves run one at a time, so quick taps reach the database in order
let queue = Promise.resolve();
let waiting = 0;
function save(work) {
  waiting++;
  queue = queue.then(work).then(
    () => { waiting--; },
    async (error) => {
      waiting--;
      // P0001 is a message written in schema.sql, so it's safe to show
      toast(error.code === "P0001" ? error.message
        : error.code ? "That didn't save. Reload the page and try again."
        : "That didn't save. Check your connection and try again.");
      tieUnsaved = false;
      await refresh();
    }
  );
  return queue;
}

// Gets everything again, unless a save is still on its way
async function refresh() {
  if (waiting || !member) return;
  try {
    await load();
  } catch {
    toast("Couldn't reach the league. Showing what loaded last.");
  }
}

async function refreshCounts() {
  if (waiting || !member) return;
  showWho(await ask(db.rpc("pick_counts", { p_league: member.league_id, p_week: week.id })));
}

const pickRow = (gameId) => ({
  league_id: member.league_id, user_id: member.user_id, game_id: Number(gameId), choice: picks[gameId],
});

// Saves several games in one request. A game with no pick has its row deleted.
function savePicks(gameIds) {
  const rows = gameIds.filter((id) => picks[id]).map(pickRow);
  const removed = gameIds.filter((id) => !picks[id]);
  showHeader();
  save(async () => {
    if (rows.length) await ask(db.from("picks").upsert(rows));
    if (removed.length) {
      await ask(db.from("picks").delete()
        .match({ league_id: member.league_id, user_id: member.user_id }).in("game_id", removed));
    }
  }).then(refreshCounts).catch(() => {}); // the counts can wait for the next refresh
}

get("list").addEventListener("click", (event) => {
  const button = event.target.closest(".o");
  if (!button) return;
  const { game, choice } = button.dataset;
  if (picks[game] === choice) delete picks[game];
  else picks[game] = choice;
  endUndo();
  for (const other of button.parentElement.children) {
    other.setAttribute("aria-pressed", other.dataset.choice === picks[game]);
  }
  savePicks([Number(game)]);
});

get("auto").addEventListener("click", () => {
  const empty = games.filter((game) => canPick(game) && !picks[game.id]);
  const changed = [];
  for (const game of empty) {
    const choices = CHOICES.filter((choice) => lineFor(game, choice) !== "");
    if (!choices.length) continue;
    picks[game.id] = choices[Math.floor(Math.random() * choices.length)];
    changed.push(game.id);
  }
  endUndo();
  if (changed.length) savePicks(changed);
  showGames();
});

// Clear can be undone for 6 seconds
let undo, undoTimer;
function endUndo() {
  undo = null;
  clearTimeout(undoTimer);
  get("clear").textContent = "Clear";
}
get("clear").addEventListener("click", () => {
  let changed;
  if (undo) {
    changed = Object.keys(undo).map(Number).filter((id) => canPick(games.find((game) => game.id === id)));
    for (const id of changed) picks[id] = undo[id];
    endUndo();
  } else {
    changed = games.filter((game) => canPick(game) && picks[game.id]).map((game) => game.id);
    if (!changed.length) return;
    undo = Object.fromEntries(changed.map((id) => [id, picks[id]]));
    for (const id of changed) delete picks[id];
    get("clear").textContent = "Undo clear";
    undoTimer = setTimeout(() => { endUndo(); showHeader(); }, 6000);
  }
  if (changed.length) savePicks(changed);
  showGames();
});

// The tiebreaker saves shortly after the last change, once there's a guess
let tieUnsaved = false;
let tieTimer;
function tieChanged() {
  tieUnsaved = true;
  clearTimeout(tieTimer);
  get("tie").value = get("tie").value.replace(/\D/g, "");
  if (get("tie").value === "") {
    get("tie-note").textContent = tiebreak
      ? `Your last saved guess still counts: ${tiebreak.guess} points.`
      : "Not saved yet. Type a guess to save it.";
    return;
  }
  get("tie-note").textContent = "Saving...";
  tieTimer = setTimeout(saveTiebreak, 700);
}
function saveTiebreak() {
  const row = {
    league_id: member.league_id, user_id: member.user_id, week_id: week.id,
    game_id: Number(get("tie-game").value), guess: Number(get("tie").value),
  };
  if (row.guess > 200) {
    get("tie-note").textContent = "Not saved. Guess 200 points or fewer.";
    return;
  }
  save(async () => {
    const saved = await ask(db.from("tiebreaks").upsert(row).select().single());
    tiebreak = saved;
    // Leave the boxes alone if they changed again while this was saving
    if (Number(get("tie-game").value) === row.game_id && get("tie").value === String(row.guess)) {
      tieUnsaved = false;
      showTiebreak();
    }
  });
}
get("tie").addEventListener("input", tieChanged);
get("tie-game").addEventListener("change", tieChanged);

get("copy").addEventListener("click", async () => {
  const saved = tiebreak && games.find((game) => game.id === tiebreak.game_id);
  const text = [
    `My ${get("title").textContent}`,
    ...games.map((game) =>
      `${game.away} @ ${game.home}: ${picks[game.id] ? pickLabel(game, picks[game.id]) : "no pick"}`),
    ...(saved ? [`Tiebreaker: ${saved.away} @ ${saved.home}, ${tiebreak.guess} points`] : []),
  ].join("\n");
  try {
    await navigator.clipboard.writeText(text);
    toast("Copied. Paste it in the group chat.");
  } catch {
    toast("Your browser blocked copying.");
  }
});

get("log-out").addEventListener("click", logOut);

// ---------- Start ----------

get("yards").innerHTML = [10, 20, 30, 40, 50, 40, 30, 20, 10]
  .map((n, i) => `<div class="yd" style="left:${9 * (i + 1)}%"><span class="n">${n}</span></div>`).join("");

async function start() {
  const user = await requireLogin();
  try {
    member = await ask(
      db.from("members").select("*").eq("user_id", user.id).is("removed_at", null).limit(1).maybeSingle()
    );
    if (!member) return showEmpty("You're not in the league", "Ask the commissioner to check your account.");
    get("me").textContent = `Logged in as ${member.display_name}.`;
    await load();
  } catch (error) {
    console.error(error);
    return showEmpty("Couldn't load the league", "Check your connection and reload the page.");
  }

  // A browser holds one login at a time, shared by all its tabs. If another tab
  // logs in as someone else, stop here, because this tab's saves would be rejected.
  db.auth.onAuthStateChange((event, session) => {
    if (!member || session?.user.id === member.user_id) return;
    if (!session) return window.location.replace("login.html");
    member = null;
    get("me").textContent = "";
    showEmpty("Another account logged in", "This browser is now logged in as a different player. Reload to continue as them. To use two accounts at once, open the second in a private window.");
  });

  // Close games as they kick off, and catch up when someone returns to the tab
  setInterval(() => { if (member && week && openState() !== shownState) refresh(); }, 5000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
}
start();
