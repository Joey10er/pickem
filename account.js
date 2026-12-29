/*
  The Account tab: a profile photo and the player's username. The photo is saved
  in the database (supabase/photos.sql), and only its owner can read it.
*/

let photo; // my photo as a data: address, null if there's none, undefined until it loads

async function showAccount() {
  get("username").textContent = member.display_name;
  if (photo !== undefined) return;
  try {
    const row = await ask(db.from("photos").select("image").eq("user_id", member.user_id).maybeSingle());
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
    await ask(db.from("photos").upsert({ user_id: member.user_id, image }));
    return image;
  });
});
get("photo-remove").addEventListener("click", () => changePhoto(async () => {
  await ask(db.from("photos").delete().eq("user_id", member.user_id));
  return null;
}));
