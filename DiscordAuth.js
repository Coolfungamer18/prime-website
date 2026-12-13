// Discord login gate.
//
// First launch: the game opens  <PUBLIC_URL>/auth/discord/start?device=<deviceId>  in the browser,
// the player logs in with Discord, Discord sends them back to /auth/discord/callback, and the
// device is saved as "linked". After that /user/login lets that device in every time.
//
// Environment variables (Render -> Environment):
//   DISCORD_CLIENT_ID      from https://discord.com/developers/applications -> your app -> OAuth2
//   DISCORD_CLIENT_SECRET  same page
//   PUBLIC_URL             this server's public address, e.g. https://backend-p4up.onrender.com
//                          (add  PUBLIC_URL/auth/discord/callback  under OAuth2 -> Redirects)
// If CLIENT_ID / CLIENT_SECRET / PUBLIC_URL are missing the gate is OFF, so a missing setting can
// never lock every player out.

const crypto = require("crypto");
const axios = require("axios");
const express = require("express");
const Console = require("./ConsoleUtils");

const STATE_TTL_MS = 10 * 60 * 1000;
let links = null; // Mongo collection

function cfg() {
  return {
    id: process.env.DISCORD_CLIENT_ID,
    secret: process.env.DISCORD_CLIENT_SECRET,
    base: (process.env.PUBLIC_URL || "").replace(/\/+$/, "")
  };
}

function enabled() {
  const c = cfg();
  return !!(c.id && c.secret && c.base);
}

function redirectUri() {
  return cfg().base + "/auth/discord/callback";
}

function startUrl(deviceId) {
  return cfg().base + "/auth/discord/start?device=" + encodeURIComponent(deviceId);
}

// ---- signed state (stops anyone forging a link for somebody else's device) ----
function b64(s) { return Buffer.from(s).toString("base64url"); }
function sign(data) {
  return crypto.createHmac("sha256", cfg().secret).update(data).digest("base64url");
}
function makeState(deviceId) {
  const payload = b64(JSON.stringify({ d: deviceId, e: Date.now() + STATE_TTL_MS, n: crypto.randomBytes(8).toString("hex") }));
  return payload + "." + sign(payload);
}
function readState(state) {
  if (typeof state !== "string" || !state.includes(".")) return null;
  const [payload, sig] = state.split(".");
  const expected = sign(payload);
  const a = Buffer.from(sig || "");
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (!data.d || Date.now() > data.e) return null;
    return data;
  } catch { return null; }
}

async function init(db) {
  links = db.collection("DiscordLinks");
  await links.createIndex({ deviceId: 1 }, { unique: true });
  await links.createIndex({ discordId: 1 });
  Console.log("DiscordAuth", enabled() ? "Discord login is ON" : "Discord login is OFF (set DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, PUBLIC_URL)");
}

async function isLinked(deviceId) {
  if (!links) return false;
  return !!(await links.findOne({ deviceId: String(deviceId) }));
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function page(title, message, ok) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#16102b;font-family:system-ui,sans-serif;color:#fff}
.card{max-width:360px;margin:16px;padding:32px 24px;text-align:center;background:#231a45;border-radius:16px}
h1{margin:0 0 12px;font-size:22px;color:${ok ? "#b48cff" : "#ff7a7a"}} p{margin:0;line-height:1.5;color:#d9d2f0}
</style></head><body><div class="card"><h1>${esc(title)}</h1><p>${esc(message)}</p></div></body></html>`;
}

const router = express.Router();

router.get("/start", async (req, res) => {
  if (!enabled()) return res.status(503).send(page("Not available", "Discord login is not set up on this server.", false));
  const device = String(req.query.device || "");
  if (!device || device.length > 200) return res.status(400).send(page("Invalid link", "Open this page from the game.", false));

  if (await isLinked(device)) {
    return res.send(page("Already linked", "This device is already linked. Go back to the game and press retry.", true));
  }

  const q = new URLSearchParams({
    client_id: cfg().id,
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: "identify",
    state: makeState(device)
  });
  res.redirect("https://discord.com/oauth2/authorize?" + q.toString());
});

// "Logout" button in the game's settings: forget this device, so the next launch asks for Discord again
router.get("/logout", async (req, res) => {
  const device = String(req.query.device || "");
  if (!device || device.length > 200 || !links) return res.status(400).send(page("Invalid link", "Open this page from the game.", false));
  const old = await links.findOne({ deviceId: device });
  await links.deleteOne({ deviceId: device });
  if (old) require("./DiscordBot").onUnlinked(old.discordId).catch(() => {});
  res.send(page("Logged out", "Your Discord login was removed from this device. Open the game again to log in.", true));
});

router.get("/callback", async (req, res) => {
  if (!enabled()) return res.status(503).send(page("Not available", "Discord login is not set up on this server.", false));
  if (req.query.error) return res.status(400).send(page("Login cancelled", "You did not allow access. Go back to the game and try again.", false));

  const state = readState(req.query.state);
  if (!state || !req.query.code) return res.status(400).send(page("Link expired", "Go back to the game and start the login again.", false));

  try {
    const tokenRes = await axios.post(
      "https://discord.com/api/oauth2/token",
      new URLSearchParams({
        client_id: cfg().id,
        client_secret: cfg().secret,
        grant_type: "authorization_code",
        code: String(req.query.code),
        redirect_uri: redirectUri()
      }).toString(),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 }
    );

    const me = await axios.get("https://discord.com/api/users/@me", {
      headers: { Authorization: "Bearer " + tokenRes.data.access_token },
      timeout: 10000
    });

    await links.updateOne(
      { deviceId: state.d },
      { $set: { discordId: me.data.id, discordName: me.data.global_name || me.data.username, linkedAt: new Date() } },
      { upsert: true }
    );

    Console.log("DiscordAuth", `Linked device to Discord user ${me.data.username} (${me.data.id})`);
    require("./DiscordBot").onLinked(me.data.id, me.data.global_name || me.data.username, state.d).catch(() => {});
    res.send(page("You're in!", `Logged in as ${me.data.global_name || me.data.username}. Go back to the game and press retry.`, true));
  } catch (err) {
    Console.error("DiscordAuth", "Callback failed:", err.response?.data || err.message);
    res.status(500).send(page("Something went wrong", "Discord login failed. Go back to the game and try again.", false));
  }
});

module.exports = { init, enabled, isLinked, startUrl, router };
