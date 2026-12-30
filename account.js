/*
  The Account tab: photo, username, leagues, and the site owner's password resets.
  The database checks every action here (supabase/leagues.sql and photos.sql).
*/

let photo; // my photo as a data: address, null if there's none, undefined until it loads

function showAccount() {
  get("username").textContent = profile.username;
  get("since").textContent = "Member since " + longDate(user.created_at);
  get("join-code").value ||= sessionStorage.getItem("joinCode") ?? "";
  showLeagues();
  loadPhoto();
  get("resets-box").hidden = !profile.is_owner;
  if (profile.is_owner) showResets();
}

const longDate = eastern({ month: "long", day: "numeric", year: "numeric" });

// Shows the database's own message when it has one (P0001), or a general one
const explain = (error) => toast(error.code === "P0001" ? error.message : "That didn't work. Please try again.");

async function copy(text, done) {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    toast("Your browser blocked copying.");
  }
}

// ---------- Leagues ----------

const siteAddress = (page) => new URL(page, window.location.href).href;
const codes = {}; // league id -> its code, for leagues I run

function showLeagues() {
  get("leagues").innerHTML = memberships.map((row) => {
    const runs = row.role === "commissioner";
    return `<div class="league" data-league="${row.league_id}">
      <strong>${escapeHtml(row.name)}</strong> <span class="note">${runs ? "You're the owner" : `Player. Owner: ${escapeHtml(owners[row.league_id] ?? "none")}`}</span>
      ${runs ? `<br>Code: <b>${codes[row.league_id] ?? "..."}</b>` : ""}
      <div class="bar">
        ${row === member ? '<button class="b" disabled>Viewing now</button>' : '<button class="b" data-do="open">Open</button>'}
        ${runs ? '<button class="b" data-do="invite">Copy invite link</button><button class="link" data-do="renew">Get a new code</button>' : ""}
      </div></div>`;
  }).join("") || '<p class="note">None yet. Join one with a code from a friend, or start your own.</p>';
  loadCodes();
}

async function loadCodes() {
  const missing = memberships.filter((row) => row.role === "commissioner" && !codes[row.league_id]);
  if (!missing.length) return;
  try {
    await Promise.all(missing.map(async (row) => {
      codes[row.league_id] = await ask(db.rpc("league_code", { p_league: row.league_id }));
    }));
    showLeagues();
  } catch (error) {
    explain(error);
  }
}

// Starting again is the simplest way to be sure nothing from the last league is left
function openLeague(id, hash) {
  localStorage.setItem("league", id);
  window.location.hash = hash;
  window.location.reload();
}

get("leagues").addEventListener("click", async (event) => {
  const what = event.target.dataset.do;
  const league = event.target.closest("[data-league]")?.dataset.league;
  if (what === "open") openLeague(league, "home");
  if (what === "invite" && codes[league]) copy(siteAddress("index.html#join=" + codes[league]), "Copied. Send it to your friends.");
  if (what === "renew" && confirm("Get a new code? The old code and links will stop working. Players already in stay in.")) {
    try {
      codes[league] = await ask(db.rpc("new_league_code", { p_league: league }));
      showLeagues();
    } catch (error) {
      explain(error);
    }
  }
});

function leagueForm(form, input, run, hash) {
  get(form).addEventListener("submit", async (event) => {
    event.preventDefault();
    event.submitter.disabled = true;
    try {
      const league = await ask(run(get(input).value));
      sessionStorage.removeItem("joinCode");
      openLeague(league, hash);
    } catch (error) {
      explain(error);
      event.submitter.disabled = false;
    }
  });
}
leagueForm("join-form", "join-code", (code) => db.rpc("join_league", { p_code: code }), "picks");
leagueForm("create-form", "league-name", (name) => db.rpc("create_league", { p_name: name }), "account");

// ---------- Password resets, for the site owner ----------

let resets = [];
async function showResets() {
  try {
    resets = await ask(db.rpc("open_resets"));
    get("resets").innerHTML = resets.map((row) => `<div class="league" data-user="${row.user_id}">
      <strong>${escapeHtml(row.username)}</strong> <span class="note">asked ${dayOf(row.requested_at)}, ${timeOf(row.requested_at)} ET</span>
      <div class="bar"><button class="b" data-do="link">Make a link</button></div></div>`).join("")
      || '<p class="note">Nobody has asked for one.</p>';
  } catch (error) {
    explain(error);
  }
}

get("resets").addEventListener("click", async (event) => {
  if (event.target.dataset.do !== "link") return;
  const box = event.target.closest("[data-user]");
  const row = resets.find((each) => each.user_id === box.dataset.user);
  event.target.disabled = true;
  try {
    const link = siteAddress("login.html#reset=" + await ask(db.rpc("make_reset", { p_user: row.user_id })));
    const text = `Hi ${row.username}, set a new pick'em password here. The link works once, for 24 hours: ${link}`;
    const body = encodeURIComponent(text);
    box.querySelector(".bar").innerHTML =
      (row.phone ? `<a class="b" href="sms:${escapeHtml(row.phone)}?&body=${body}">Text it</a>` : "")
      + (row.email ? `<a class="b" href="mailto:${encodeURIComponent(row.email)}?subject=${encodeURIComponent("Your pick'em password")}&body=${body}">Email it</a>` : "")
      + '<button class="b">Copy it</button>';
    box.querySelector("button").onclick = () => copy(text, "Copied.");
  } catch (error) {
    explain(error);
    event.target.disabled = false;
  }
});

// ---------- Photo ----------

async function loadPhoto() {
  if (photo !== undefined) return;
  try {
    const row = await ask(db.from("photos").select("image").eq("user_id", user.id).maybeSingle());
    showPhoto(row?.image ?? null);
  } catch (error) {
    // PGRST205 means the table isn't there, because photos.sql hasn't been run
    get("photo-note").textContent = error.code === "PGRST205"
      ? "Photos aren't turned on yet." : "Couldn't load your photo. Reload the page to try again.";
  }
}

function showPhoto(image) {
  photo = image;
  get("photo").hidden = !image;
  if (image) get("photo").src = image;
  else get("photo").removeAttribute("src");
  get("silhouette").toggleAttribute("hidden", Boolean(image));
  get("photo-choose").textContent = image ? "Change photo" : "Upload photo";
  get("photo-choose").disabled = false;
  get("photo-remove").hidden = !image;
  get("photo-note").textContent = "";
}

// Crops to a square and shrinks it. Redrawing also drops anything hidden in the
// file, such as where the photo was taken.
async function shrink(file) {
  const image = new Image();
  image.src = URL.createObjectURL(file);
  try {
    await image.decode();
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 320;
    const draw = canvas.getContext("2d");
    draw.fillStyle = "#fff"; // behind a see-through picture
    draw.fillRect(0, 0, 320, 320);
    draw.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, 320, 320);
    return canvas.toDataURL("image/jpeg", 0.85);
  } finally {
    URL.revokeObjectURL(image.src);
  }
}

// Turns the buttons off while saving, and keeps the old photo if it fails
async function changePhoto(work) {
  get("photo-choose").disabled = get("photo-remove").disabled = true;
  get("photo-note").textContent = "Saving...";
  try {
    showPhoto(await work());
  } catch (error) {
    console.error(error);
    showPhoto(photo);
    toast("That didn't save. Check your connection and try again.");
  }
  get("photo-remove").disabled = false;
}

get("photo-choose").addEventListener("click", () => get("photo-file").click());
get("photo-file").addEventListener("change", async () => {
  const [file] = get("photo-file").files;
  get("photo-file").value = ""; // so the same file can be chosen again
  if (!file) return;
  let image;
  try {
    image = await shrink(file);
  } catch {
    return toast("That file couldn't be opened as a picture. Try a JPG or PNG.");
  }
  changePhoto(async () => {
    await ask(db.from("photos").upsert({ user_id: user.id, image }));
    return image;
  });
});
get("photo-remove").addEventListener("click", () => changePhoto(async () => {
  await ask(db.from("photos").delete().eq("user_id", user.id));
  return null;
}));
