// Discord bot: admin tools, player self-service, a "linked" role and a live log channel.
// Runs inside the backend process and shares its database.
//
// Environment variables (Render -> Environment):
//   DISCORD_BOT_TOKEN   Developer Portal -> Bot -> Reset Token
//   DISCORD_CLIENT_ID   (already used for the Discord login) - the same application
//   DISCORD_GUILD_ID    your server's id (right click the server -> Copy Server ID, needs Developer Mode)
// Optional:
//   ADMIN_ROLE_ID       a role that may use the admin commands (server Administrators always can)
//   ADMIN_USER_IDS      comma separated Discord user ids that may use the admin commands
//   LINKED_ROLE_ID      role given to players who linked the game (or set it later with /setlinkedrole)
//   BOT_MEMBERS_INTENT  "true" to also give the role automatically when a linked player joins the server
//                       (needs "Server Members Intent" switched on in the Developer Portal -> Bot)
// If the token / client id / guild id are missing the bot stays off and the backend runs as before.

const {
  Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder,
  PermissionFlagsBits, EmbedBuilder, ChannelType, MessageFlags
} = require("discord.js");
const Console = require("./ConsoleUtils");

const PURPLE = 0x8c26f2;
const GREEN = 0x3ba55d;
const RED = 0xed4245;
const GEMS = "gems";
const TOKENS = "stumble_coins"; // "Stumble tokens"
const NAME_CHANGE_COST = 100;   // same price as changing the name in the game

let database = null;
let client = null;
let ready = false;
let settings = { logChannelId: null, linkedRoleId: null };
const activity = new Map();     // account id -> last request time (for "online now")
const loginLogAt = new Map();   // account id -> last login log time (to avoid spam)

// ----------------------------------------------------------------------------- helpers
const cfg = () => ({
  token: process.env.DISCORD_BOT_TOKEN,
  clientId: process.env.DISCORD_CLIENT_ID,
  guildId: process.env.DISCORD_GUILD_ID
});
const enabled = () => { const c = cfg(); return !!(c.token && c.clientId && c.guildId); };

const users = () => database.collections.Users;
const links = () => database.db.collection("DiscordLinks");
const botSettings = () => database.db.collection("BotSettings");

const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const fmtDate = d => (d ? `<t:${Math.floor(new Date(d).getTime() / 1000)}:R>` : "never");
const bal = (u, name) => ((u.balances || []).find(b => b.name === name) || {}).amount || 0;
const num = n => Number(n || 0).toLocaleString("en-US");

function isAdmin(i) {
  if (i.memberPermissions && i.memberPermissions.has(PermissionFlagsBits.Administrator)) return true;
  const roleId = process.env.ADMIN_ROLE_ID;
  if (roleId && i.member && i.member.roles && i.member.roles.cache && i.member.roles.cache.has(roleId)) return true;
  const ids = (process.env.ADMIN_USER_IDS || "").split(",").map(s => s.trim()).filter(Boolean);
  return ids.includes(i.user.id);
}

// Accepts the in-game number (5 or #5), an exact name, a name start, or a Discord @mention / id
async function findPlayer(query) {
  const q = String(query || "").trim();
  if (!q) return null;

  const mention = q.match(/^<@!?(\d{15,25})>$/) || q.match(/^(\d{15,25})$/);
  if (mention) {
    const link = await links().findOne({ discordId: mention[1] }, { sort: { linkedAt: -1 } });
    if (link) return await users().findOne({ deviceId: link.deviceId });
    return null;
  }
  if (/^#?\d{1,9}$/.test(q)) return await users().findOne({ id: parseInt(q.replace("#", ""), 10) });

  return (await users().findOne({ username: q }))
    || (await users().findOne({ username: new RegExp("^" + esc(q) + "( |$)", "i") }));
}

// the account belonging to the Discord user who ran a command
async function ownAccount(discordId) {
  const link = await links().findOne({ discordId }, { sort: { linkedAt: -1 } });
  if (!link) return null;
  return await users().findOne({ deviceId: link.deviceId });
}

function embed(title, description, color = PURPLE) {
  return new EmbedBuilder().setTitle(title).setDescription(description || null).setColor(color).setTimestamp();
}

// ----------------------------------------------------------------------------- logs
async function log(title, description, fields = [], color = PURPLE) {
  try {
    if (!ready || !settings.logChannelId) return;
    const channel = await client.channels.fetch(settings.logChannelId).catch(() => null);
    if (!channel || !channel.send) return;
    const e = embed(title, description, color);
    if (fields.length) e.addFields(fields.map(f => ({ name: f.name, value: String(f.value).slice(0, 1000) || "-", inline: f.inline !== false })));
    await channel.send({ embeds: [e] });
  } catch (err) {
    Console.error("DiscordBot", "log failed:", err.message);
  }
}

// ----------------------------------------------------------------------------- roles
async function setLinkedRole(discordId, give) {
  try {
    const roleId = settings.linkedRoleId || process.env.LINKED_ROLE_ID;
    if (!ready || !roleId) return false;
    const guild = await client.guilds.fetch(cfg().guildId);
    const member = await guild.members.fetch(discordId).catch(() => null);
    if (!member) return false; // not in the server (yet)
    if (give) await member.roles.add(roleId, "Linked game account");
    else await member.roles.remove(roleId, "Unlinked game account");
    return true;
  } catch (err) {
    Console.error("DiscordBot", "role update failed (is the bot role above the linked role, with Manage Roles?):", err.message);
    return false;
  }
}

// called by DiscordAuth when someone finishes / removes the Discord login
async function onLinked(discordId, discordName, deviceId) {
  const account = deviceId ? await users().findOne({ deviceId }) : null;
  const gotRole = await setLinkedRole(discordId, true);
  await log("Discord linked", `**${discordName}** (<@${discordId}>) linked a device.`, [
    { name: "Account", value: account ? `#${account.id} ${account.username}` : "new player (no account yet)" },
    { name: "Role", value: gotRole ? "given" : "not given (not in server / role not set)" }
  ], GREEN);
}
async function onUnlinked(discordId) {
  await setLinkedRole(discordId, false);
  await log("Discord unlinked", `<@${discordId}> logged out of the game.`, [], RED);
}

// ----------------------------------------------------------------------------- events from the backend
function touch(accountId) { if (accountId != null) activity.set(accountId, Date.now()); }
function onNewAccount(user) {
  return log("New account", `**${user.username}** just created an account.`, [
    { name: "Number", value: "#" + user.id }, { name: "Country", value: user.country || "?" }
  ], GREEN);
}
function onLogin(user) {
  const last = loginLogAt.get(user.id) || 0;
  if (Date.now() - last < 30 * 60 * 1000) return;
  loginLogAt.set(user.id, Date.now());
  return log("Login", `**${user.username}** logged in.`, [{ name: "Number", value: "#" + user.id }, { name: "Version", value: user.version || "?" }]);
}
function onUsernameChange(user, oldName, newName, source = "game") {
  return log("Username changed", `**${oldName}** → **${newName}**`, [{ name: "Number", value: "#" + user.id }, { name: "Via", value: source }]);
}

// ----------------------------------------------------------------------------- command definitions
const admin = PermissionFlagsBits.Administrator;
const playerOpt = o => o.setName("player").setDescription("Account number, name, or @discord user").setRequired(true);

const commands = [
  // ---- admin
  new SlashCommandBuilder().setName("ban").setDescription("Ban a player (admin)").setDefaultMemberPermissions(admin)
    .addStringOption(playerOpt).addStringOption(o => o.setName("reason").setDescription("Why")),
  new SlashCommandBuilder().setName("unban").setDescription("Unban a player (admin)").setDefaultMemberPermissions(admin)
    .addStringOption(playerOpt),
  new SlashCommandBuilder().setName("gemsgive").setDescription("Give gems (admin)").setDefaultMemberPermissions(admin)
    .addStringOption(playerOpt).addIntegerOption(o => o.setName("amount").setDescription("Gems").setRequired(true).setMinValue(1).setMaxValue(1000000)),
  new SlashCommandBuilder().setName("tokensgive").setDescription("Give Stumble tokens (admin)").setDefaultMemberPermissions(admin)
    .addStringOption(playerOpt).addIntegerOption(o => o.setName("amount").setDescription("Tokens").setRequired(true).setMinValue(1).setMaxValue(1000000)),
  new SlashCommandBuilder().setName("player-count").setDescription("How many players there are (admin)").setDefaultMemberPermissions(admin),
  new SlashCommandBuilder().setName("account-details").setDescription("Show everything about an account (admin)").setDefaultMemberPermissions(admin)
    .addStringOption(playerOpt),
  new SlashCommandBuilder().setName("setusername").setDescription("Force a new username on an account, free (admin)").setDefaultMemberPermissions(admin)
    .addStringOption(playerOpt).addStringOption(o => o.setName("name").setDescription("New name").setRequired(true).setMinLength(3).setMaxLength(12)),
  new SlashCommandBuilder().setName("unlinkdiscord").setDescription("Remove a player's Discord link, they must log in again (admin)").setDefaultMemberPermissions(admin)
    .addStringOption(playerOpt),
  new SlashCommandBuilder().setName("setlogs").setDescription("Send backend logs to this channel (admin)").setDefaultMemberPermissions(admin)
    .addChannelOption(o => o.setName("channel").setDescription("Log channel").addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true)),
  new SlashCommandBuilder().setName("setlinkedrole").setDescription("Choose the role players get after linking (admin)").setDefaultMemberPermissions(admin)
    .addRoleOption(o => o.setName("role").setDescription("Linked role").setRequired(true)),
  new SlashCommandBuilder().setName("syncroles").setDescription("Give the linked role to every linked player in the server (admin)").setDefaultMemberPermissions(admin),
  // ---- everyone
  new SlashCommandBuilder().setName("changeusername").setDescription(`Change your in-game name (costs ${NAME_CHANGE_COST} gems)`)
    .addStringOption(o => o.setName("name").setDescription("New name, 3-12 characters").setRequired(true).setMinLength(3).setMaxLength(12)),
  new SlashCommandBuilder().setName("myaccount").setDescription("Show your own game account"),
  new SlashCommandBuilder().setName("help").setDescription("What this bot can do")
].map(c => c.toJSON());

// ----------------------------------------------------------------------------- command handlers
async function accountEmbed(u) {
  const link = await links().findOne({ deviceId: u.deviceId }, { sort: { linkedAt: -1 } });
  return embed(`#${u.id} · ${u.username}`, u.isBanned ? "🚫 **BANNED**" + (u.banReason ? ` — ${u.banReason}` : "") : null, u.isBanned ? RED : PURPLE)
    .addFields(
      { name: "Gems", value: num(bal(u, GEMS)), inline: true },
      { name: "Tokens", value: num(bal(u, TOKENS)), inline: true },
      { name: "Coins", value: num(bal(u, "coins")), inline: true },
      { name: "Crowns", value: num(u.crowns), inline: true },
      { name: "XP", value: num(u.experience), inline: true },
      { name: "Skill rating", value: num(u.skillRating), inline: true },
      { name: "Skins / friends", value: `${(u.skins || []).length} / ${(u.friends || []).length}`, inline: true },
      { name: "Country", value: `${u.country || "?"} ${u.region || ""}`, inline: true },
      { name: "Game version", value: String(u.version || "?"), inline: true },
      { name: "Created", value: fmtDate(u.creationDate), inline: true },
      { name: "Last login", value: fmtDate(u.last), inline: true },
      { name: "Discord", value: link ? `${link.discordName || "linked"} (<@${link.discordId}>)` : "not linked", inline: true }
    );
}

const handlers = {
  async ban(i) {
    const u = await findPlayer(i.options.getString("player"));
    if (!u) return i.editReply("Player not found.");
    const reason = i.options.getString("reason") || "No reason given";
    await users().updateOne({ id: u.id }, { $set: { isBanned: true, banReason: reason, bannedAt: new Date(), bannedBy: i.user.tag } });
    await i.editReply({ embeds: [embed("Banned", `**#${u.id} ${u.username}** is banned.\nReason: ${reason}`, RED)] });
    log("Player banned", `**#${u.id} ${u.username}** banned by ${i.user}.`, [{ name: "Reason", value: reason }], RED);
  },
  async unban(i) {
    const u = await findPlayer(i.options.getString("player"));
    if (!u) return i.editReply("Player not found.");
    await users().updateOne({ id: u.id }, { $set: { isBanned: false }, $unset: { banReason: "", bannedAt: "", bannedBy: "" } });
    await i.editReply({ embeds: [embed("Unbanned", `**#${u.id} ${u.username}** can play again.`, GREEN)] });
    log("Player unbanned", `**#${u.id} ${u.username}** unbanned by ${i.user}.`, [], GREEN);
  },
  async gemsgive(i) { return give(i, GEMS, "gems"); },
  async tokensgive(i) { return give(i, TOKENS, "tokens"); },
  async "player-count"(i) {
    const now = Date.now();
    const total = await users().countDocuments({});
    const banned = await users().countDocuments({ isBanned: true });
    const day = await users().countDocuments({ creationDate: { $gte: new Date(now - 86400000) } });
    const active24 = await users().countDocuments({ last: { $gte: new Date(now - 86400000) } });
    const linked = (await links().distinct("deviceId")).length;
    const online = [...activity.values()].filter(t => now - t < 5 * 60 * 1000).length;
    await i.editReply({ embeds: [embed("Player count", null).addFields(
      { name: "Total accounts", value: num(total), inline: true },
      { name: "Online now (5 min)", value: num(online), inline: true },
      { name: "Active in 24h", value: num(active24), inline: true },
      { name: "New in 24h", value: num(day), inline: true },
      { name: "Discord linked", value: num(linked), inline: true },
      { name: "Banned", value: num(banned), inline: true }
    )] });
  },
  async "account-details"(i) {
    const u = await findPlayer(i.options.getString("player"));
    if (!u) return i.editReply("Player not found.");
    await i.editReply({ embeds: [await accountEmbed(u)] });
  },
  async setusername(i) {
    const u = await findPlayer(i.options.getString("player"));
    if (!u) return i.editReply("Player not found.");
    const result = await renameAccount(u, i.options.getString("name"), { charge: false });
    if (result.error) return i.editReply(result.error);
    await i.editReply({ embeds: [embed("Username set", `**${u.username}** → **${result.name}**`, GREEN)] });
    onUsernameChange(u, u.username, result.name, `admin ${i.user.tag}`);
  },
  async unlinkdiscord(i) {
    const u = await findPlayer(i.options.getString("player"));
    if (!u) return i.editReply("Player not found.");
    const all = await links().find({ deviceId: u.deviceId }).toArray();
    await links().deleteMany({ deviceId: u.deviceId });
    for (const l of all) await setLinkedRole(l.discordId, false);
    await i.editReply({ embeds: [embed("Unlinked", `**#${u.id} ${u.username}** must log in with Discord again.`, GREEN)] });
    log("Discord unlinked", `**#${u.id} ${u.username}** unlinked by ${i.user}.`, [], RED);
  },
  async setlogs(i) {
    const channel = i.options.getChannel("channel");
    settings.logChannelId = channel.id;
    await botSettings().updateOne({ _id: "main" }, { $set: { logChannelId: channel.id } }, { upsert: true });
    await i.editReply({ embeds: [embed("Logs set", `Logs will be sent to ${channel}.`, GREEN)] });
    log("Logs enabled", `Logs are now sent to this channel (set by ${i.user}).`, [], GREEN);
  },
  async setlinkedrole(i) {
    const role = i.options.getRole("role");
    settings.linkedRoleId = role.id;
    await botSettings().updateOne({ _id: "main" }, { $set: { linkedRoleId: role.id } }, { upsert: true });
    await i.editReply({ embeds: [embed("Linked role set", `Players who link the game get ${role}.\nMake sure the bot's own role is **above** it and has *Manage Roles*.`, GREEN)] });
  },
  async syncroles(i) {
    const all = await links().find({}).toArray();
    let given = 0, missing = 0;
    for (const l of all) (await setLinkedRole(l.discordId, true)) ? given++ : missing++;
    await i.editReply({ embeds: [embed("Roles synced", `Given: **${given}**\nNot in server / failed: **${missing}**`, GREEN)] });
  },
  async changeusername(i) {
    const u = await ownAccount(i.user.id);
    if (!u) return i.editReply("You have no linked game account yet. Open the game and log in with Discord first.");
    if (u.isBanned) return i.editReply("This account is banned.");
    const result = await renameAccount(u, i.options.getString("name"), { charge: true });
    if (result.error) return i.editReply(result.error);
    await i.editReply({ embeds: [embed("Username changed", `**${u.username}** → **${result.name}**\n${NAME_CHANGE_COST} gems were taken.`, GREEN)] });
    onUsernameChange(u, u.username, result.name, "discord");
  },
  async myaccount(i) {
    const u = await ownAccount(i.user.id);
    if (!u) return i.editReply("You have no linked game account yet. Open the game and log in with Discord first.");
    await i.editReply({ embeds: [await accountEmbed(u)] });
  },
  async help(i) {
    const adminHelp = isAdmin(i)
      ? "\n\n**Admin**\n`/ban` `/unban` `/gemsgive` `/tokensgive` `/player-count` `/account-details` `/setusername` `/unlinkdiscord` `/setlogs` `/setlinkedrole` `/syncroles`"
      : "";
    await i.editReply({ embeds: [embed("Help", "**Players**\n`/changeusername` change your in-game name\n`/myaccount` see your account" + adminHelp)] });
  }
};

async function give(i, currency, label) {
  const u = await findPlayer(i.options.getString("player"));
  if (!u) return i.editReply("Player not found.");
  const amount = i.options.getInteger("amount");
  await database.incrementUserBalance({ id: u.id }, currency, amount);
  const fresh = await users().findOne({ id: u.id });
  await i.editReply({ embeds: [embed(`Gave ${label}`, `**+${num(amount)} ${label}** to **#${u.id} ${u.username}**\nNow: ${num(bal(fresh, currency))}`, GREEN)] });
  log(`${label[0].toUpperCase() + label.slice(1)} given`, `${i.user} gave **${num(amount)} ${label}** to **#${u.id} ${u.username}**.`, [{ name: "New total", value: num(bal(fresh, currency)) }], GREEN);
}

// shared by /changeusername and /setusername; same rules as the in-game rename
async function renameAccount(user, requested, { charge }) {
  const name = String(requested || "").trim();
  if (name.length < 3 || name.length > 12) return { error: "The name must be 3 to 12 characters long." };
  if (/[<>{}\[\]()"'`~#$%^&*=+\\\/|:;,?!]/.test(name)) return { error: "That name has characters that are not allowed." };

  const tags = (user.inventory || [])
    .filter(x => x.itemType === "TAG" && typeof x.item === "string")
    .map(t => { let tag = t.item.replace(/^tag_/, ""); if (t.amount > 1) tag += `+${t.amount}`; return tag; });
  const finalName = tags.length ? name + " " + tags.join(" ") : name;

  if (finalName === user.username) return { error: "That is already your name." };
  if (await users().findOne({ username: finalName, id: { $ne: user.id } })) return { error: "That name is already taken." };
  if (charge && bal(user, GEMS) < NAME_CHANGE_COST) return { error: `You need ${NAME_CHANGE_COST} gems to change your name (you have ${num(bal(user, GEMS))}).` };

  const oldNames = Array.isArray(user.oldNames) ? user.oldNames : [];
  oldNames.push({ name: user.username, changedAt: new Date() });
  try {
    await users().updateOne({ id: user.id }, { $set: { username: finalName, "userProfile.userName": finalName, oldNames } });
  } catch (e) {
    if (e && e.code === 11000) return { error: "That name is already taken." };
    throw e;
  }
  if (charge) await database.incrementUserBalance({ id: user.id }, GEMS, -NAME_CHANGE_COST);
  return { name: finalName };
}

// ----------------------------------------------------------------------------- start
async function init(db) {
  database = db;
  if (!enabled()) {
    Console.log("DiscordBot", "Bot is OFF (set DISCORD_BOT_TOKEN, DISCORD_CLIENT_ID, DISCORD_GUILD_ID)");
    return;
  }
  try {
    const saved = await botSettings().findOne({ _id: "main" });
    if (saved) settings = { ...settings, ...saved };

    const intents = [GatewayIntentBits.Guilds];
    if (process.env.BOT_MEMBERS_INTENT === "true") intents.push(GatewayIntentBits.GuildMembers);
    client = new Client({ intents });

    client.once("clientReady", () => { ready = true; Console.log("DiscordBot", `Bot online as ${client.user.tag}`); });

    if (process.env.BOT_MEMBERS_INTENT === "true") {
      client.on("guildMemberAdd", async member => {
        const link = await links().findOne({ discordId: member.id });
        if (link) await setLinkedRole(member.id, true);
      });
    }

    client.on("interactionCreate", async i => {
      if (!i.isChatInputCommand()) return;
      const handler = handlers[i.commandName];
      if (!handler) return;
      const adminOnly = commands.find(c => c.name === i.commandName)?.default_member_permissions != null;
      try {
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        if (adminOnly && !isAdmin(i)) return await i.editReply("Only admins can use this command.");
        await handler(i);
      } catch (err) {
        Console.error("DiscordBot", `/${i.commandName} failed:`, err);
        try { await i.editReply("Something went wrong running that command."); } catch {}
      }
    });

    await new REST({ version: "10" }).setToken(cfg().token)
      .put(Routes.applicationGuildCommands(cfg().clientId, cfg().guildId), { body: commands });

    client.login(cfg().token).catch(err => Console.error("DiscordBot", "Login failed:", err.message));
  } catch (err) {
    Console.error("DiscordBot", "Could not start (the backend keeps running):", err.message);
  }
}

module.exports = { init, touch, log, onNewAccount, onLogin, onUsernameChange, onLinked, onUnlinked };
