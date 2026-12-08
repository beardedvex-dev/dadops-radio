// =====================================================================
//  Dad Net (DAD Ops radio) - net control (Cloudflare Worker + one Durable Object)
//
//  Dad Net is a second set of comms next to Discord, for any game. Squads
//  keep talking in Discord as normal; the radio has its own channels that
//  members join and talk on with push-to-talk (usually each squad's lead,
//  so the leads can reach each other). One channel at a time.
//
//  What runs where:
//    * This Worker sends out the radio page (the files in /public) and
//      hands every /api/net connection to the "crew" Durable Object.
//    * The Durable Object ("Radio", below) is the switchboard: it checks
//      who you are with the dadops.gg sign-in, keeps track of the channels,
//      who's in which and who's talking, and is the only thing that talks
//      to Cloudflare Realtime (the voice relay), because that needs the
//      App Secret, which must never reach a browser.
//
//  Settings (wrangler.jsonc "vars", plus secrets):
//    SUPABASE_URL, SUPABASE_KEY  the same public values as dadops.gg
//    REALTIME_APP_ID             (secret) from Cloudflare > Realtime > SFU
//    REALTIME_APP_SECRET         (secret) from the same place
//    DISCORD_BOT_TOKEN           (secret, optional) Maj. Horton's bot token, to show
//                                which Discord voice channel each person is in
//    DISCORD_RALLY_POINT_ID      (secret, optional) The Rally Point's channel ID
//                                (how the radio finds the DAD Ops server)
//    TURN_KEY_ID                 (secret, optional) a TURN key from Cloudflare >
//    TURN_KEY_API_TOKEN          Realtime > TURN Server: the backup route for
//                                networks that block voice (see SETUP.md)
//    DADNET_KEY                  (secret, optional) shared with dadops.gg (Vercel), so
//                                Dad Net can tell the website who's on which radio
//                                channel (Horton's lineup card), for the S3's net log
//                                and Dad Net hours (140 on the website)
//    DADNET_REPORT_URL           optional, defaults to https://dadops.gg/api/discord-sync
//    TEMP_CLOSE_MS               optional, how long an empty channel someone made
//                                stays open (default 5 minutes)
//    SFU_BASE, DISCORD_API, TURN_BASE  optional, only changed for local tests
// =====================================================================

// The standing channels: always there, for anyone (Private and up). S3 - Core
// and BeardedVeX can rename them on the Channels screen; this is the set
// "Put back the standard channels" restores. Anyone can also make a channel
// of their own, which closes 5 minutes after the last person leaves.
export const CHANNELS = {
  alpha:   { name: "Alpha", short: "A", desc: "Open channel. Grab it for your game's leads, or just to talk." },
  bravo:   { name: "Bravo", short: "B", desc: "Open channel. Grab it for your game's leads, or just to talk." },
  charlie: { name: "Charlie", short: "C", desc: "Open channel. Grab it for your game's leads, or just to talk." },
};
const RESERVED = new Set(["direct", "cycle", "talk", "constructor", "prototype", "__proto__"]);
const MAX_STANDING = 6, MAX_TEMP = 10;
const GAME_KEY = /^[a-z][a-z0-9-]{1,19}$/;
// A channel from the Channels screen or "Make a channel", checked and tidied.
// Answers { ch } or { error }.
export function cleanChannel(c) {
  if (!c || typeof c !== "object") return { error: "That isn't a channel." };
  const name = String(c.name ?? "").replace(/\s+/g, " ").trim();
  if (name.length < 2 || name.length > 30) return { error: "Give it a name of 2 to 30 characters." };
  let short = String(c.short ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!short) short = shortFor(name);
  if (short.length < 1 || short.length > 5) return { error: "The short tag is 1 to 5 letters or numbers (like A or GZ1)." };
  const desc = String(c.desc ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
  const game = GAME_KEY.test(String(c.game || "")) ? String(c.game) : null;
  return { ch: { name, short, desc, game } };
}
// "Gray Zone Leads" -> "GZL", "Alpha" -> "ALPHA", "Squad 2" -> "S2".
export function shortFor(name) {
  const words = String(name).toUpperCase().replace(/[^A-Z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
  if (!words.length) return "CH";
  if (words.length === 1) return words[0].slice(0, 5);
  return words.map((w) => (/^\d+$/.test(w) ? w : w[0])).join("").slice(0, 5);
}
const keyFor = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 16) || "ch";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/config") {
      return json({ supabaseUrl: env.SUPABASE_URL, supabaseKey: env.SUPABASE_KEY });
    }
    if (url.pathname === "/api/net") {
      if (request.headers.get("Upgrade") !== "websocket") return json({ error: "Expected a WebSocket" }, 426);
      const id = env.RADIO.idFromName("crew");
      return env.RADIO.get(id).fetch(request);
    }
    if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
    return env.ASSETS.fetch(request);
  },
};

// ---------------------------------------------------------------------
//  Who are you? Checks the dadops.gg sign-in and works out what you can do.
// ---------------------------------------------------------------------
export async function whoIs(env, token, now = Date.now()) {
  if (typeof token !== "string" || token.length < 20 || token.length > 4096) return { error: "Sign in again.", signIn: true };
  const base = String(env.SUPABASE_URL || "").replace(/\/+$/, "");
  const h = { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  const ures = await fetch(`${base}/auth/v1/user`, { headers: h });
  if (!ures.ok) return { error: "Your sign-in has expired. Sign in again.", signIn: true };
  const user = await ures.json();
  if (!user || !user.id) return { error: "Sign in again.", signIn: true };

  // The same check the website's Private-only pages use.
  const mres = await fetch(`${base}/rest/v1/rpc/member_pages_me`, { method: "POST", headers: h, body: "{}" });
  if (!mres.ok) return { error: "Couldn't check your rank on dadops.gg. Try again in a minute." };
  const m = await mres.json();
  let level;
  if (m && m.ok === true) level = "private";
  else if (m && m.why === "recruit") return { error: "Dad Net opens at Private. Your Battle Buddies can vouch you in on dadops.gg." };
  else if (m && m.why === "not_joined") return { error: "Finish joining DAD Ops on dadops.gg first." };
  else if (m && m.why === "locked") return { error: "This account can't use the radio." };
  else if (m && m.why === "away") return { error: "Rejoin the DAD Ops Discord to use the radio." };
  else return { error: "Sign in again." };

  // Callsign, rank and S3 badge (profiles are public on dadops.gg).
  let callsign = "Operator", staff = false, rank = null;
  const pres = await fetch(`${base}/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=callsign,staff,service_rank`, { headers: h });
  if (pres.ok) {
    const rows = await pres.json();
    if (rows && rows[0]) { callsign = rows[0].callsign || callsign; staff = rows[0].staff != null; rank = rows[0].service_rank || null; }
  } else {
    const p2 = await fetch(`${base}/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=callsign`, { headers: h });
    if (p2.ok) { const r = await p2.json(); if (r && r[0] && r[0].callsign) callsign = r[0].callsign; }
  }

  // Who can change the nets: BeardedVeX and S3 - Core (the same people as the
  // S3 Desk's Health tab on dadops.gg).
  let netsBoss = false;
  if (staff) {
    try {
      const r = await fetch(`${base}/rest/v1/rpc/desk_can`, { method: "POST", headers: h, body: JSON.stringify({ p_tab: "health" }) });
      netsBoss = r.ok && (await r.json()) === true;
    } catch { netsBoss = false; }
  }

  // Tonight's ops, any game: started up to 5 hours ago or starting within
  // the next 2 hours. Leading one makes you tonight's Squad Leader.
  // (An op with no game is from before the Games list: the website counts
  // those as its first game, WARDOGS.)
  let squadLeader = false, tonight = null, ops = [];
  const from = new Date(now - 5 * 3600e3).toISOString(), to = new Date(now + 2 * 3600e3).toISOString();
  let ores = await fetch(`${base}/rest/v1/ops?select=id,title,details,starts_at,lead_id,game&cancelled=eq.false&starts_at=gte.${from}&starts_at=lte.${to}&order=starts_at.asc`, { headers: h });
  if (!ores.ok) ores = await fetch(`${base}/rest/v1/ops?select=id,title,details,starts_at,lead_id&cancelled=eq.false&starts_at=gte.${from}&starts_at=lte.${to}&order=starts_at.asc`, { headers: h });
  if (ores.ok) {
    const rows = await ores.json();
    if (Array.isArray(rows) && rows.length) {
      ops = rows.slice(0, 6).map((o) => ({ game: o.game || "wardogs", title: o.title, details: o.details || "", startsAt: o.starts_at, mine: o.lead_id === user.id }));
      squadLeader = ops.some((o) => o.mine);
      tonight = ops.find((o) => o.mine) || ops[0];
    }
  }

  // Their Discord account ID (from the Discord sign-in), for the voice channel lookup.
  const ident = (user.identities || []).find((i) => i.provider === "discord");
  const discordId = String((ident && ident.identity_data && (ident.identity_data.provider_id || ident.identity_data.sub)) ||
    (user.user_metadata && (user.user_metadata.provider_id || user.user_metadata.sub)) || "");

  return { id: user.id, callsign, rank, level, staff, squadLeader, netsBoss, tonight, ops, discordId: /^\d{15,22}$/.test(discordId) ? discordId : null };
}

// A short tag for a voice channel: "Fireteam 2" -> "FT2", anything else -> its name.
export function voiceTag(name) {
  const clean = String(name || "").replace(/[^\p{L}\p{N}\s'&/-]/gu, " ").replace(/\s+/g, " ").trim();
  const ft = /fire\s*team\s*(\d+)/i.exec(clean) || /\bft\s*(\d+)/i.exec(clean);
  if (ft) return "FT" + ft[1];
  return clean.length > 16 ? clean.slice(0, 15) + "…" : clean || "Voice";
}

// The dadops.gg rank ladder, lowest first (same codes as the website).
const RANK_ORDER = ["recruit", "pvt", "pfc", "cpl", "sgt", "sfc", "2lt", "1lt", "cpt", "maj", "ltc", "col"];
export const rankAtLeast = (rank, min) => RANK_ORDER.indexOf(rank) >= RANK_ORDER.indexOf(min) && RANK_ORDER.indexOf(rank) >= 0;

// ---------------------------------------------------------------------
//  The switchboard
// ---------------------------------------------------------------------
export class Radio {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // The channels: { list: { key: channel }, order: [keys], temp: { key: { by, at, emptySince } } }
    this.chanState = null;
    ctx.blockConcurrencyWhile(async () => {
      this.chanState = (await ctx.storage.get("channels")) || null;
    });
  }

  // ---------- the channels ----------
  // The channels right now, standing ones first, then the ones people made.
  // A made channel closes once it's been empty for 5 minutes.
  channels(now = Date.now()) {
    if (!this.chanState) this.chanState = { list: structuredClone(CHANNELS), order: Object.keys(CHANNELS), temp: {} };
    const st = this.chanState, wait = +this.env.TEMP_CLOSE_MS || 5 * 60e3;
    const inUse = new Set(this.members().map(({ a }) => a.channel).filter(Boolean));
    let changed = false;
    for (const [k, t] of Object.entries(st.temp)) {
      if (inUse.has(k)) { if (t.emptySince) { t.emptySince = null; changed = true; } continue; }
      if (!t.emptySince) { t.emptySince = now; changed = true; continue; }
      if (now - t.emptySince >= wait) { delete st.list[k]; delete st.temp[k]; st.order = st.order.filter((x) => x !== k); changed = true; this.closed = true; }
    }
    if (changed) this.saveChannels();
    const out = {};
    for (const k of st.order) if (st.list[k]) {
      const t = st.temp[k];
      out[k] = { ...st.list[k], temp: !!t, by: t ? t.by : null, closesAt: t && t.emptySince ? t.emptySince + wait : null };
    }
    return out;
  }
  // Make sure the alarm runs while a made channel is waiting to close.
  async keepTicking() {
    const waiting = Object.values(this.chanState.temp).some((t) => t.emptySince);
    if (waiting && !(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 15000);
  }
  saveChannels() { this.ctx.waitUntil(this.ctx.storage.put("channels", this.chanState)); }
  // Everyone gets the new list. Anyone in a channel that's gone drops out of it.
  pushChannels() {
    const list = this.channels();
    for (const { ws, a } of this.members()) {
      if (a.channel && !list[a.channel]) {
        a.channel = null;
        if (a.talking) { a.talking = null; this.broadcast({ t: "talking", conn: a.conn, net: null }); }
        ws.serializeAttachment(a);
      }
    }
    this.broadcast({ t: "channels", channels: list, games: this.gameList() });
    this.pushRoster();
  }
  gameList() { return (this.games || []).map((g) => ({ key: g.key, label: g.label })); }
  newKey(name) {
    const base = keyFor(name), st = this.chanState;
    let key = base, i = 2;
    while (st.list[key] || RESERVED.has(key)) key = `${base}${i++}`;
    return key;
  }
  // Anyone (Private and up) can make a channel; it closes 5 minutes after it empties.
  makeChannel(a, msg) {
    this.channels();
    const st = this.chanState;
    const c = cleanChannel({ name: msg.name, desc: msg.desc, game: msg.game });
    if (c.error) return c;
    if (Object.keys(st.temp).length >= MAX_TEMP) return { error: `There are already ${MAX_TEMP} channels people made. Use one of those, or wait for one to close.` };
    if (Object.values(st.list).some((x) => x.name.toLowerCase() === c.ch.name.toLowerCase())) return { error: `There's already a channel called ${c.ch.name}.` };
    const key = this.newKey(c.ch.name);
    st.list[key] = c.ch; st.order.push(key);
    st.temp[key] = { by: a.me.callsign, at: Date.now(), emptySince: null };
    this.saveChannels();
    return { ok: true, key };
  }
  // The Channels screen (BeardedVeX and S3 - Core): the standing channels,
  // and closing any channel straight away.
  channelsCmd(a, msg) {
    if (!a.me.netsBoss) return { error: "Only BeardedVeX and S3 - Core can change the standing channels." };
    this.channels();
    const st = this.chanState;
    const standing = () => st.order.filter((k) => !st.temp[k]);
    if (msg.t === "chan:save") {
      const c = cleanChannel(msg.ch);
      if (c.error) return c;
      let key = String((msg.ch && msg.ch.key) || "");
      if (key && !st.list[key]) return { error: "That channel's gone. Reload and try again." };
      if (Object.entries(st.list).some(([k, x]) => k !== key && x.name.toLowerCase() === c.ch.name.toLowerCase())) return { error: `There's already a channel called ${c.ch.name}.` };
      if (!key) {
        if (standing().length >= MAX_STANDING) return { error: `Dad Net keeps up to ${MAX_STANDING} standing channels.` };
        key = this.newKey(c.ch.name);
        st.order.splice(standing().length, 0, key); // after the other standing channels
      }
      st.list[key] = c.ch;
      this.saveChannels();
      return { ok: true, key };
    }
    if (msg.t === "chan:close") {
      const key = String(msg.key || "");
      if (!st.list[key]) return { error: "That channel's already gone." };
      if (!st.temp[key] && standing().length <= 1) return { error: "Keep at least one standing channel." };
      delete st.list[key]; delete st.temp[key];
      st.order = st.order.filter((k) => k !== key);
      this.saveChannels();
      return { ok: true };
    }
    if (msg.t === "chan:move") {
      const list = standing(), i = list.indexOf(String(msg.key || "")), j = i + (Number(msg.dir) < 0 ? -1 : 1);
      if (i < 0 || j < 0 || j >= list.length) return { ok: true };
      [list[i], list[j]] = [list[j], list[i]];
      st.order = [...list, ...st.order.filter((k) => st.temp[k])];
      this.saveChannels();
      return { ok: true };
    }
    if (msg.t === "chan:reset") {
      const temp = st.order.filter((k) => st.temp[k]);
      for (const k of standing()) delete st.list[k];
      for (const [k, c] of Object.entries(CHANNELS)) {
        if (st.list[k]) { // a made channel took this name: it keeps going under a new key
          const nk = this.newKey(st.list[k].name + "x"); st.list[nk] = st.list[k]; st.temp[nk] = st.temp[k]; delete st.temp[k];
          temp[temp.indexOf(k)] = nk;
          for (const { ws, a: b } of this.members()) if (b.channel === k) { b.channel = nk; ws.serializeAttachment(b); }
        }
        st.list[k] = structuredClone(c);
      }
      st.order = [...Object.keys(CHANNELS), ...temp];
      this.saveChannels();
      return { ok: true };
    }
    return { error: "Unknown change." };
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ state: "hello", at: Date.now() });
    // Anyone who doesn't sign in within 15 seconds is dropped.
    const alarm = await this.ctx.storage.getAlarm();
    if (!alarm) await this.ctx.storage.setAlarm(Date.now() + 15000);
    return new Response(null, { status: 101, webSocket: client });
  }

  async alarm() {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() || {};
      if (a.state === "hello" && Date.now() - (a.at || 0) > 15000) { try { ws.close(4001, "Sign in took too long"); } catch {} }
    }
    // Close made channels that have been empty long enough.
    this.closed = false;
    this.channels();
    if (this.closed) this.pushChannels();
    await this.voiceTick();
    await this.flushReport().catch(() => {});
    // Keep ticking while anyone is connected (sign-in timeouts, Discord
    // channels) or while a made channel is waiting to close.
    const waiting = Object.values((this.chanState && this.chanState.temp) || {}).some((t) => t.emptySince);
    if (this.ctx.getWebSockets().length || waiting) await this.ctx.storage.setAlarm(Date.now() + 15000);
  }

  // ---------- the Games list (dadops.gg) ----------
  // The games that are switched on, with each one's voice category and muster
  // channel in Discord (fronts.discord). Public on dadops.gg, so the plain
  // public key reads it. Looked at every 5 minutes; if it can't be reached,
  // the last copy is kept.
  async loadGames() {
    if (this.games && Date.now() - (this.gamesAt || 0) < 5 * 60e3) return this.games;
    this.gamesAt = Date.now();
    try {
      const base = String(this.env.SUPABASE_URL || "").replace(/\/+$/, "");
      const r = await fetch(`${base}/rest/v1/fronts?select=key,label,position,discord&order=position.asc`,
        { headers: { apikey: this.env.SUPABASE_KEY, Authorization: `Bearer ${this.env.SUPABASE_KEY}` } });
      if (r.ok) {
        const rows = await r.json();
        const id = (v) => (/^\d{15,22}$/.test(String(v || "")) ? String(v) : null);
        if (Array.isArray(rows)) this.games = rows.map((g) => ({ key: g.key, label: g.label,
          voiceCat: id(g.discord && g.discord.voice_category), muster: id(g.discord && g.discord.muster) }));
      }
    } catch {}
    return (this.games ||= []);
  }
  gameLabel(key) { const g = (this.games || []).find((x) => x.key === key); return g ? g.label : key; }
  // The ops in someone's sign-in, with each game's name and muster channel.
  opsView(ops) {
    return (ops || []).map((o) => {
      const g = (this.games || []).find((x) => x.key === o.game);
      const muster = g && g.muster ? this.chanNames && this.chanNames.get(g.muster) : null;
      return { ...o, gameLabel: this.gameLabel(o.game), muster: muster || null };
    });
  }

  // ---------- which Discord voice channel each person is in ----------
  discord(path) {
    const base = (this.env.DISCORD_API || "https://discord.com/api/v10").replace(/\/+$/, "");
    return fetch(base + path, { headers: { Authorization: `Bot ${this.env.DISCORD_BOT_TOKEN}`, "User-Agent": "Dad Net (dadops.gg, 1.0)" } });
  }
  async voiceTick() {
    if (!this.env.DISCORD_BOT_TOKEN || !/^\d+$/.test(String(this.env.DISCORD_RALLY_POINT_ID || ""))) return;
    const people = this.members().filter(({ a }) => a.me && a.me.discordId);
    if (!people.length) return;
    try {
      if (!this.guildId) {
        const r = await this.discord(`/channels/${this.env.DISCORD_RALLY_POINT_ID}`);
        if (!r.ok) return;
        this.guildId = (await r.json()).guild_id;
      }
      await this.loadChannels(false);
      await this.loadGames();
    } catch { return; }
    let changed = false;
    for (let i = 0; i < people.length; i += 5) { // a few at a time to stay friendly with Discord
      await Promise.all(people.slice(i, i + 5).map(async ({ ws, a }) => {
        let voice = a.voice || null;
        try {
          const r = await this.discord(`/guilds/${this.guildId}/voice-states/${a.me.discordId}`);
          if (r.status === 404) voice = null;
          else if (r.ok) {
            const j = await r.json();
            // A channel we haven't seen yet (Horton just made tonight's team channels): look again.
            if (j.channel_id && !(this.chanNames && this.chanNames.has(String(j.channel_id)))) await this.loadChannels(true).catch(() => {});
            const name = j.channel_id ? (this.chanNames && this.chanNames.get(String(j.channel_id))) || "Voice" : null;
            voice = name ? { id: String(j.channel_id), name, tag: voiceTag(name) } : null;
          }
        } catch {}
        if (JSON.stringify(voice) !== JSON.stringify(a.voice || null)) { a.voice = voice; ws.serializeAttachment(a); changed = true; }
      }));
    }
    if (changed) this.pushRoster();
  }

  // The server's channels: names, plus which voice channels count as a team.
  // Cached 10 minutes; 'soon' looks again after a minute (for brand-new channels).
  async loadChannels(soon) {
    const age = Date.now() - (this.chanAt || 0);
    if (this.chanNames && age < (soon ? 60e3 : 10 * 60e3)) return;
    const r = await this.discord(`/guilds/${this.guildId}/channels`);
    if (!r.ok) return;
    const list = await r.json();
    this.chanAt = Date.now();
    this.chanNames = new Map(list.map((c) => [String(c.id), c.name]));
    this.chanInfo = new Map(list.map((c) => [String(c.id), { type: c.type, parent: c.parent_id ? String(c.parent_id) : null, position: Number(c.position) || 0 }]));
    if (!this.afkId || age > 10 * 60e3) {
      const g = await this.discord(`/guilds/${this.guildId}`).catch(() => null);
      if (g && g.ok) this.afkId = String((await g.json()).afk_channel_id || "");
    }
  }

  // Which game a Discord voice channel belongs to: the game whose voice
  // category (Games list) it's in, or none (the main channels, any game).
  gameOfChannel(ch) {
    const info = this.chanInfo && this.chanInfo.get(String(ch));
    const g = info && info.parent ? (this.games || []).find((x) => x.voiceCat === info.parent) : null;
    return g ? g.key : null;
  }
  // What game someone's playing, as far as Dad Net can tell: the game of the
  // Discord channel they're in, or of the op they're leading tonight.
  gameOf(a) {
    const g = a.voice && a.voice.id ? this.gameOfChannel(a.voice.id) : null;
    if (g) return g;
    const lead = (a.me.ops || []).find((o) => o.mine);
    return lead ? lead.game : null;
  }

  members() {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && a.state === "on") out.push({ ws, a });
    }
    return out;
  }

  roster() {
    return this.members().map(({ a }) => ({
      id: a.me.id, conn: a.conn, callsign: a.me.callsign, rank: a.me.rank || null, staff: a.me.staff,
      lead: (a.me.ops || []).some((o) => o.mine), game: this.gameOf(a),
      voice: a.voice ? { name: a.voice.name, tag: a.voice.tag, id: a.voice.id } : null,
      channel: a.channel || null, talking: a.talking || null,
      published: !!(a.sessionId && a.trackName),
    }));
  }

  // Short-lived TURN logins, shared by everyone, made fresh every 12 hours
  // (each is good for 24). The TURN key itself never leaves Cloudflare.
  async iceServers() {
    const stun = [{ urls: ["stun:stun.cloudflare.com:3478"] }];
    if (!this.env.TURN_KEY_ID || !this.env.TURN_KEY_API_TOKEN) return stun;
    if (this.ice && Date.now() - this.ice.at < 12 * 3600e3) return this.ice.list;
    try {
      const base = (this.env.TURN_BASE || "https://rtc.live.cloudflare.com/v1").replace(/\/+$/, "");
      const r = await fetch(`${base}/turn/keys/${encodeURIComponent(this.env.TURN_KEY_ID)}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.env.TURN_KEY_API_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: 86400 }),
      });
      if (!r.ok) return stun;
      const j = await r.json();
      // Browsers block port 53, so those addresses would only time out.
      const list = (j.iceServers || []).map((s) => {
        const urls = (Array.isArray(s.urls) ? s.urls : [s.urls]).filter((u) => typeof u === "string" && !/:53(\?|$)/.test(u));
        return urls.length ? { ...s, urls } : null;
      }).filter(Boolean);
      if (!list.length) return stun;
      this.ice = { at: Date.now(), list };
      return list;
    } catch { return stun; }
  }

  // A direct call ends: the person on the other end stops hearing it.
  endDirect(a) {
    const to = this.members().find(({ a: b }) => b.conn === a.direct);
    if (to) this.send(to.ws, { t: "direct", from: a.conn, callsign: a.me.callsign, on: false });
    a.direct = null;
  }

  send(ws, msg) { try { ws.send(JSON.stringify(msg)); } catch {} }
  broadcast(msg) { const s = JSON.stringify(msg); for (const { ws } of this.members()) { try { ws.send(s); } catch {} } }
  pushRoster() { this.broadcast({ t: "roster", members: this.roster() }); this.noteChange(); }

  // ---------- telling dadops.gg (Horton's lineup card) ----------
  // Who's in which radio channel. Sent in the shape the website already
  // reads: "command" lists everyone in a channel, with the channel's name as
  // their role, so the lineup card reads "Bob (Alpha), Jim (Gray Zone Leads)".
  // "channels" is the full picture, for the website to use later.
  // Callsigns only: no Discord IDs, nothing anyone said.
  reportState() {
    const ms = this.members(), list = this.channels();
    const inChan = ms.filter(({ a }) => a.channel && list[a.channel]);
    const seen = new Set(), command = [];
    for (const { a } of inChan) {
      if (seen.has(a.me.id)) continue;
      seen.add(a.me.id);
      command.push({ id: a.me.id, callsign: a.me.callsign, role: list[a.channel].name });
    }
    command.sort((x, y) => x.role.localeCompare(y.role, "en", { numeric: true }) || x.callsign.localeCompare(y.callsign));
    const channels = Object.entries(list).map(([k, c]) => ({
      name: c.name, game: c.game || null, temp: c.temp,
      people: [...new Set(inChan.filter(({ a }) => a.channel === k).map(({ a }) => a.me.callsign))],
    })).filter((c) => c.people.length);
    return { on_net: new Set(ms.map(({ a }) => a.me.id)).size, listening: 0, command, seats: [], channels, people: this.peopleState(), calls: (this.calls || []).slice(0, 50) };
  }
  // For the S3's net log and Dad Net hours (140 on the website): everyone on
  // Dad Net, the channel they're in, and whether they're in a Dad Ops Discord
  // voice channel (not Kids Woke Up), which is when their time counts.
  // Website account IDs only, nothing said.
  peopleState() {
    const list = this.channels();
    const byId = new Map();
    for (const { a } of this.members()) {
      const p = byId.get(a.me.id) || { id: a.me.id, nets: [], role: null, counting: false };
      if (a.channel && list[a.channel] && !p.nets.some((n) => n.net === a.channel)) {
        p.nets.push({ net: a.channel, name: list[a.channel].name, mode: "talk" });
        p.role = p.role || list[a.channel].name;
      }
      const v = a.voice;
      if (v && v.id && v.id !== this.afkId && !/kids\s*woke|\bafk\b/i.test(v.name || "")) p.counting = true;
      byId.set(a.me.id, p);
    }
    return [...byId.values()];
  }
  // A direct call started: noted once per pair every 5 minutes, sent with the next report.
  noteCall(fromId, toId) {
    const key = `${fromId}>${toId}`, now = Date.now();
    this.lastCall ||= new Map();
    if (now - (this.lastCall.get(key) || 0) < 5 * 60e3) return;
    this.lastCall.set(key, now);
    for (const [k, at] of this.lastCall) if (now - at > 5 * 60e3) this.lastCall.delete(k);
    this.calls ||= [];
    this.calls.push({ from: fromId, to: toId, at: new Date(now).toISOString() });
    if (this.calls.length > 50) this.calls.shift();
    this.noteChange();
  }
  noteChange() { this.reportDirty = true; this.ctx.waitUntil(this.flushReport().catch(() => {})); }
  // Sent when something changed (at most every 5 seconds) and every 4 minutes
  // while anyone's on, so the website knows the picture is still current.
  async flushReport() {
    if (!this.env.DADNET_KEY) return;
    const now = Date.now(), since = now - (this.lastReportAt || 0);
    if (!this.reportDirty && since < 240e3) return;
    if (since < 5000) { // too soon: the next alarm sends it
      const at = await this.ctx.storage.getAlarm();
      if (!at || at > now + 6000) await this.ctx.storage.setAlarm(now + 6000);
      return;
    }
    const state = this.reportState(), sentCalls = state.calls.length;
    const body = JSON.stringify({ dadnet: state });
    this.reportDirty = false;
    if (body === this.lastReportBody && since < 240e3) return;
    this.lastReportAt = now;
    const url = this.env.DADNET_REPORT_URL || "https://dadops.gg/api/discord-sync";
    try {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "x-dadnet-key": this.env.DADNET_KEY, "User-Agent": "Dad Net (dadops.gg, 1.0)" }, body });
      if (r.ok) { this.lastReportBody = body; if (this.calls) this.calls.splice(0, sentCalls); }
      else if (r.status !== 401 && r.status !== 403) this.reportDirty = true; // a wrong key waits for the 4-minute try
    } catch { this.reportDirty = true; }
  }

  sfu(path, method, body) {
    const base = (this.env.SFU_BASE || "https://rtc.live.cloudflare.com/v1").replace(/\/+$/, "");
    return fetch(`${base}/apps/${this.env.REALTIME_APP_ID}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.env.REALTIME_APP_SECRET}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  async webSocketMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)); } catch { return; }
    if (!msg || typeof msg.t !== "string") return;
    const a = ws.deserializeAttachment() || {};
    const reply = (m) => this.send(ws, { ...m, re: msg.id });

    try {
      if (msg.t === "hello") {
        if (a.state !== "hello") return;
        const [me] = await Promise.all([whoIs(this.env, msg.token), this.loadGames()]);
        if (me.error) { reply({ t: "denied", reason: me.error, signIn: !!me.signIn }); try { ws.close(4003, "Not allowed"); } catch {} return; }
        me.ops = this.opsView(me.ops);
        me.tonight = me.ops.find((o) => o.mine) || me.ops[0] || null;
        const conn = crypto.randomUUID().slice(0, 8);
        ws.serializeAttachment({ state: "on", me, conn, channel: null, talking: null });
        reply({ t: "welcome", me: { ...me, discordId: undefined }, conn, channels: this.channels(), games: this.gameList(), roster: this.roster() });
        this.pushRoster();
        this.ctx.waitUntil(this.voiceTick()); // look up their Discord channel straight away
        return;
      }
      if (a.state !== "on") return;

      // One channel at a time: joining one leaves the one you were in.
      if (msg.t === "join" || msg.t === "leave") {
        const list = this.channels();
        const ch = msg.t === "join" ? String(msg.ch || "") : null;
        if (ch && !list[ch]) return reply({ t: "error", reason: "That channel's closed." });
        if (a.talking) { a.talking = null; this.broadcast({ t: "talking", conn: a.conn, net: null }); }
        a.channel = ch;
        ws.serializeAttachment(a);
        reply({ t: "ok", channel: a.channel });
        this.channels(); // a made channel starts (or stops) its 5-minute clock
        await this.keepTicking();
        this.broadcast({ t: "channels", channels: this.channels(), games: this.gameList() });
        this.pushRoster();
        return;
      }

      if (msg.t === "chan:new") {
        const r = this.makeChannel(a, msg);
        if (r.error) return reply({ t: "error", reason: r.error });
        if (a.talking) { a.talking = null; this.broadcast({ t: "talking", conn: a.conn, net: null }); }
        a.channel = r.key; // you're in the channel you made
        ws.serializeAttachment(a);
        reply({ t: "ok", key: r.key, channel: r.key });
        this.pushChannels();
        return;
      }

      if (/^chan:/.test(msg.t)) {
        const r = this.channelsCmd(a, msg);
        if (r.error) return reply({ t: "error", reason: r.error });
        reply({ t: "ok", key: r.key });
        this.pushChannels();
        return;
      }

      // The direct line: talk to one person (msg.direct = their conn).
      if (msg.t === "talk" && msg.direct) {
        if (!(a.sessionId && a.trackName)) return reply({ t: "error", reason: "Your mic isn't connected yet." });
        const to = this.members().find(({ a: b }) => b.conn === msg.direct);
        if (!to || to.a.conn === a.conn) return reply({ t: "error", reason: "They're not on Dad Net right now." });
        if (a.direct === to.a.conn) return;
        if (a.direct) this.endDirect(a);
        if (a.talking) { a.talking = null; this.broadcast({ t: "talking", conn: a.conn, net: null }); }
        a.direct = to.a.conn;
        ws.serializeAttachment(a);
        this.send(to.ws, { t: "direct", from: a.conn, callsign: a.me.callsign, on: true });
        this.noteCall(a.me.id, to.a.me.id); // the S3's net log: that a call happened, nothing more
        return;
      }
      if (msg.t === "talk") {
        if (a.direct) { this.endDirect(a); ws.serializeAttachment(a); }
        const net = msg.net || null;
        if (net && a.channel !== net) return reply({ t: "error", reason: "Join that channel to talk on it." });
        if (net && !(a.sessionId && a.trackName)) return reply({ t: "error", reason: "Your mic isn't connected yet." });
        if ((a.talking || null) === net) return;
        a.talking = net;
        ws.serializeAttachment(a);
        this.broadcast({ t: "talking", conn: a.conn, net });
        return;
      }

      // How to connect: STUN always, plus Cloudflare's TURN relay (the backup
      // route through networks that block voice) when a TURN key is set.
      if (msg.t === "ice") return reply({ t: "ice", iceServers: await this.iceServers() });

      if (msg.t === "session") {
        if (a.sessionId) return reply({ t: "session", sessionId: a.sessionId });
        if (!this.env.REALTIME_APP_ID || !this.env.REALTIME_APP_SECRET) {
          return reply({ t: "error", reason: "The radio isn't finished being set up: the Realtime App ID or App Secret is missing in Cloudflare." });
        }
        const r = await this.sfu("/sessions/new", "POST");
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.sessionId) return reply({ t: "error", reason: "The voice relay didn't answer. Try again." });
        a.sessionId = j.sessionId;
        ws.serializeAttachment(a);
        return reply({ t: "session", sessionId: j.sessionId });
      }

      if (msg.t === "publish") {
        if (!a.sessionId) return reply({ t: "error", reason: "No voice session yet." });
        if (typeof msg.sdp !== "string" || typeof msg.mid !== "string") return;
        const trackName = `mic-${a.conn}`;
        const r = await this.sfu(`/sessions/${a.sessionId}/tracks/new`, "POST", {
          sessionDescription: { type: "offer", sdp: msg.sdp },
          tracks: [{ location: "local", mid: msg.mid, trackName }],
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.sessionDescription) return reply({ t: "error", reason: "Couldn't connect your mic to the relay." });
        a.trackName = trackName;
        ws.serializeAttachment(a);
        reply({ t: "published", sdp: j.sessionDescription.sdp });
        this.pushRoster();
        return;
      }

      if (msg.t === "pull") {
        if (!a.sessionId) return reply({ t: "error", reason: "No voice session yet." });
        const target = this.members().find(({ a: b }) => b.conn === msg.conn);
        if (!target || !target.a.sessionId || !target.a.trackName) return reply({ t: "pulled", conn: msg.conn, gone: true });
        const r = await this.sfu(`/sessions/${a.sessionId}/tracks/new`, "POST", {
          tracks: [{ location: "remote", sessionId: target.a.sessionId, trackName: target.a.trackName }],
        });
        const j = await r.json().catch(() => ({}));
        const tr = j.tracks && j.tracks[0];
        if (!r.ok || !tr || tr.errorCode) return reply({ t: "pulled", conn: msg.conn, gone: true });
        return reply({ t: "pulled", conn: msg.conn, mid: tr.mid, sdp: j.sessionDescription && j.sessionDescription.sdp,
          renegotiate: !!j.requiresImmediateRenegotiation });
      }

      if (msg.t === "renegotiate") {
        if (!a.sessionId || typeof msg.sdp !== "string") return;
        const r = await this.sfu(`/sessions/${a.sessionId}/renegotiate`, "PUT", { sessionDescription: { type: "answer", sdp: msg.sdp } });
        return reply({ t: r.ok ? "ok" : "error", reason: r.ok ? undefined : "The relay didn't accept the update." });
      }

      if (msg.t === "ping") return reply({ t: "pong" });
    } catch (e) {
      reply({ t: "error", reason: "Something went wrong on the net. Try again." });
    }
  }

  async webSocketClose(ws) {
    const a = ws.deserializeAttachment() || {};
    try { ws.close(1000, "bye"); } catch {}
    if (a.state === "on") {
      ws.serializeAttachment({ state: "gone" });
      if (a.talking) this.broadcast({ t: "talking", conn: a.conn, net: null });
      if (a.direct) this.endDirect(a);
      if (a.channel) { // a made channel they were last in starts its 5-minute clock
        this.channels();
        await this.keepTicking();
        this.broadcast({ t: "channels", channels: this.channels(), games: this.gameList() });
      }
      this.pushRoster();
    }
  }

  async webSocketError(ws) { return this.webSocketClose(ws); }
}
