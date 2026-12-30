/*
  Code shared by every page: the connection to Supabase, and who is logged in.
*/

// Is the site connected to Supabase yet? (see config.js)
const accountsOn = SUPABASE_URL !== "" && SUPABASE_PUBLISHABLE_KEY !== "";
const db = accountsOn
  ? supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY)
  : null;

// A league link looks like index.html#join=THE-CODE. Keep the code while the visitor
// logs in or signs up. The Account tab uses it.
const joinLink = new URLSearchParams(window.location.hash.slice(1)).get("join");
if (joinLink) {
  sessionStorage.setItem("joinCode", joinLink);
  history.replaceState(null, "", window.location.pathname + "#account");
}

// Supabase logs people in by email, so each username gets a made-up address.
// No mail is ever sent to it. This must match the sign-up function.
function usernameToEmail(username) {
  return username.trim().toLowerCase() + "@pickem.invalid";
}

// Gives back the logged-in user, or sends the visitor to the login page
async function requireLogin() {
  const { data } = accountsOn ? await db.auth.getSession() : { data: {} };
  if (!data.session) {
    window.location.replace("login.html");
    return new Promise(() => {}); // stop here while the page changes
  }
  return data.session.user;
}

async function logOut() {
  await db.auth.signOut({ scope: "local" });
  window.location.replace("login.html");
}

// Runs one of our functions on Supabase, with an error message people can read
async function callFunction(name, body) {
  const { data, error } = await db.functions.invoke(name, { body });
  if (!error) return data;
  let message = "Something went wrong. Please try again.";
  try {
    message = (await error.context.json()).error || message;
  } catch {
    // The reply had no message in it, so keep the general one
  }
  throw new Error(message);
}
