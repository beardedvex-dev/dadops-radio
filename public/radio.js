// Dad Net - the radio page (the browser version, and the radio inside the desktop app).
// Signs in with the dadops.gg Discord login, connects to the net control
// (/api/net) and the Cloudflare voice relay. Dad Net is a second set of
// comms next to Discord: you sit in one radio channel at a time and talk
// with push-to-talk; it plays in the ear and at the volume you pick. It also feeds the Battle Board (board.html).
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm";

const $ = (id) => document.getElementById(id);
const VIEWS = ["v-signin", "v-ready", "v-net", "v-denied", "v-off", "v-nets"];
const show = (v) => VIEWS.forEach((id) => ($(id).hidden = id !== v));
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// ---------- settings kept in this browser ----------
// "talk" is your radio channel (whichever you're in): one key, one volume, one ear.
const DEFAULTS = {
  talk: { key: { code: "KeyB" }, pan: 0, vol: 75 },
  // The direct line: one key to talk to the person you picked (or reply), one to step through people.
  direct: { key: { code: "KeyK" }, pan: 0, vol: 85 },
  cycle: { key: { code: "KeyL" } },
};
const FALLBACK = { key: null, pan: 0, vol: 75 };
// In the desktop app, keys work everywhere (even while typing), so start on a mouse
// button nobody types with: Mouse 5 = talk. The direct line starts unset.
if (window.dadopsDesktop) { DEFAULTS.talk.key = { button: 4 }; DEFAULTS.direct.key = null; DEFAULTS.cycle.key = null; }
let settings = structuredClone(DEFAULTS);
try {
  const s = JSON.parse(localStorage.getItem("dadops-radio") || "null");
  if (s) {
    // Before channels (v0.8) every net had its own key: keep Command's as the talk key.
    if (!s.talk && s.command) s.talk = { ...s.command, pan: 0 };
    for (const k of Object.keys(DEFAULTS)) if (s[k]) settings[k] = { ...DEFAULTS[k], ...s[k] };
  }
} catch {}
// One job per key: if two ended up with the same key, the later one loses it.
{ const seen = new Set(); for (const k of Object.keys(settings)) { const id = JSON.stringify(settings[k].key); if (settings[k].key && seen.has(id)) settings[k].key = null; seen.add(id); } }
const S = (k) => (settings[k] ||= { ...FALLBACK });
const save = () => { try { localStorage.setItem("dadops-radio", JSON.stringify(settings)); } catch {} };
const keyLabel = (k) => {
  if (!k) return "None";
  if (k.button != null) return `MOUSE ${k.button + 1}`;
  const c = k.code || "";
  if (c.startsWith("Key")) return c.slice(3);
  if (c.startsWith("Digit")) return c.slice(5);
  return c.replace(/^Numpad/, "NUM ").replace(/(Left|Right)$/, " $1").toUpperCase();
};

// ---------- radio sound (v0.7): how voices coming in sound, kept in this browser ----------
// Only what you hear changes; your own mic goes out as it is.
//   preset  off | light | field | beat
//   hiss    static under the voice, 0-100
//   click   a small static pop as someone opens the channel
//   roger   a short tone when they let go
//   tail    the "kssht" burst after they let go
const SOUND_DEFAULTS = { preset: "field", hiss: 5, click: true, roger: true, tail: false };
const BANDS = {
  light: { hp: 220, lp: 4200, peak: 1700, gain: 2, drive: 0.12 },
  field: { hp: 350, lp: 3100, peak: 1600, gain: 4, drive: 0.35 },
  beat:  { hp: 520, lp: 2400, peak: 1400, gain: 6, drive: 0.75 },
};
let sound = { ...SOUND_DEFAULTS };
try { sound = { ...SOUND_DEFAULTS, ...JSON.parse(localStorage.getItem("dadops-radio-sound") || "{}") }; } catch {}
if (sound.preset !== "off" && !BANDS[sound.preset]) sound.preset = SOUND_DEFAULTS.preset;
const saveSound = () => { try { localStorage.setItem("dadops-radio-sound", JSON.stringify(sound)); } catch {} };

// dadops.gg rank codes -> names (same ladder as the website)
const RANKS = { recruit: "Recruit", pvt: "Private", pfc: "Private First Class", cpl: "Corporal", sgt: "Sergeant",
  sfc: "Sergeant First Class", "2lt": "Second Lieutenant", "1lt": "First Lieutenant", cpt: "Captain", maj: "Major",
  ltc: "Lieutenant Colonel", col: "Colonel" };

// ---------- state ----------
const R = {
  cfg: null, sb: null, token: null,
  ws: null, me: null, conn: null, nets: {}, games: [], roster: [], waiting: new Map(), seq: 0,
  ctx: null, pc: null, mic: null, micTrack: null, chain: Promise.resolve(),
  pipes: new Map(), // conn -> { gain, pan, el, analyser }
  midToConn: new Map(), pulled: new Set(),
  tx: null, capture: null, retry: 0, stopping: false, off: false,
  directPick: null, lastCaller: null, incoming: new Map(), // the direct line
};
window.__radio = R; // handy when testing from the browser console
// Set when this page is running inside the Dad Net desktop app.
const DESK = window.dadopsDesktop || null;

// ---------- sign in ----------
async function boot() {
  R.cfg = await fetch("/api/config").then((r) => r.json());
  R.sb = createClient(R.cfg.supabaseUrl, R.cfg.supabaseKey, { auth: { persistSession: true, detectSessionInUrl: true, flowType: "pkce" } });
  const { data } = await R.sb.auth.getSession();
  R.sb.auth.onAuthStateChange((_e, session) => { if (session) R.token = session.access_token; });
  if (!data.session) return show("v-signin");
  R.token = data.session.access_token;
  $("signout").hidden = false;
  show("v-ready");
  if (DESK) { desktopSetup(); connect().catch((e) => { $("ready-err").textContent = e.message || String(e); $("goonnet").disabled = false; }); }
}
$("signin").onclick = () => R.sb.auth.signInWithOAuth({ provider: "discord", options: { redirectTo: location.origin + "/" } });
$("signout").onclick = async () => { R.stopping = true; teardown(); await R.sb.auth.signOut(); location.reload(); };
$("goonnet").onclick = () => connect().catch((e) => { $("ready-err").textContent = e.message || String(e); });

// ---------- net control (WebSocket) ----------
function ask(msg) {
  const id = ++R.seq;
  return new Promise((ok, fail) => {
    R.waiting.set(id, { ok, fail });
    R.ws.send(JSON.stringify({ ...msg, id }));
    setTimeout(() => { if (R.waiting.delete(id)) fail(new Error("The net didn't answer in time.")); }, 15000);
  });
}
const tell = (msg) => { try { R.ws && R.ws.readyState === 1 && R.ws.send(JSON.stringify(msg)); } catch {} };

async function connect() {
  $("goonnet").disabled = true;
  $("ready-err").textContent = "";
  if (!R.ctx) R.ctx = new AudioContext();
  await R.ctx.resume();
  const { data } = await R.sb.auth.getSession();
  if (!data.session) return show("v-signin");
  R.token = data.session.access_token;

  R.ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/net`);
  R.ws.onmessage = (e) => onMessage(JSON.parse(e.data));
  R.ws.onclose = onClosed;
  await new Promise((ok, fail) => { R.ws.onopen = ok; R.ws.onerror = () => fail(new Error("Couldn't reach the radio. Try again.")); });
  const w = await ask({ t: "hello", token: R.token });
  if (w.t === "denied") {
    if (R.ws) R.ws.onclose = null; // the switchboard hangs up now: don't treat that as a lost net
    // An old or ended sign-in (signing out on dadops.gg ends this one too):
    // try a fresh one quietly, else sign in again right here, not in a browser.
    if (w.signIn || /sign in again/i.test(w.reason || "")) {
      if (!R.refreshed) {
        R.refreshed = true;
        const r = await R.sb.auth.refreshSession().catch(() => null);
        if (r && r.data && r.data.session) { R.token = r.data.session.access_token; return connect(); }
      }
      R.refreshed = false; R.stopping = true;
      await R.sb.auth.signOut({ scope: "local" }).catch(() => {});
      $("signout").hidden = true;
      $("signin-why").textContent = "Your sign-in ran out (signing out on dadops.gg signs you out here too). Sign in with Discord again.";
      $("signin-why").hidden = false;
      $("goonnet").disabled = false;
      return show("v-signin");
    }
    $("denied-why").textContent = w.reason; R.stopping = true; return show("v-denied");
  }
  R.refreshed = false;
  if (w.t !== "welcome") throw new Error(w.reason || "Couldn't get on net.");
  // R.nets: the radio channels ({ key: { name, short, desc, game, temp, by, closesAt } }).
  R.me = w.me; R.conn = w.conn; R.nets = w.channels || {}; R.games = w.games || []; R.roster = w.roster;
  show("v-net");
  setStatus("Connecting voice", "");
  await startVoice();
  setStatus("On net", "on");
  R.retry = 0; // only once voice works, so a broken connection backs off instead of retrying every 2 seconds
  render();
  $("goonnet").disabled = false;
}

function onMessage(m) {
  if (m.re && R.waiting.has(m.re)) { const w = R.waiting.get(m.re); R.waiting.delete(m.re); return w.ok(m); }
  if (m.t === "error" && !m.re) { R.lastTalkErr = m.reason; showLastKey(); if (R.tx) { R.tx = null; if (R.micTrack) R.micTrack.enabled = false; render(); } flash(m.reason); return; }
  if (m.t === "roster") { R.roster = m.members; render(); pullAll(); }
  else if (m.t === "channels") { // a channel made, closed or renamed
    R.nets = m.channels || {}; if (m.games) R.games = m.games;
    const me = myEntry();
    if (me && me.channel && !R.nets[me.channel]) me.channel = null;
    if (R.tx && R.tx !== "direct" && !canTalkHere(R.tx)) stopTalk(true);
    render(); netsScreen();
  }
  else if (m.t === "direct") { // someone's talking to you on the direct line (or stopped)
    if (m.on) { R.incoming.set(m.from, m.callsign); R.lastCaller = m.from; chirp(1750, 0.06); squelchOpen(); }
    else if (R.incoming.delete(m.from)) squelchClose();
    render();
  }
  else if (m.t === "talking") {
    const p = R.roster.find((x) => x.conn === m.conn);
    const was = p ? p.talking : null;
    if (p) p.talking = m.net;
    if (m.conn !== R.conn) {
      const mine = myChannel();
      if (m.net && m.net === mine) { chirp(1320); if (was !== m.net) squelchOpen(); }
      if (was && was !== m.net && was === mine) squelchClose(); // they let go
    }
    render();
  }
}

function onClosed() {
  for (const w of R.waiting.values()) w.fail(new Error("Lost the net."));
  R.waiting.clear();
  if (R.stopping) return;
  teardown();
  setStatus("Reconnecting", "bad");
  const wait = Math.min(15000, 2000 * 2 ** R.retry++);
  setTimeout(() => connect().catch(() => onClosed()), wait);
}

function teardown() {
  stopTalk(true);
  try { R.ws && R.ws.close(); } catch {}
  R.ws = null;
  try { R.pc && R.pc.close(); } catch {}
  R.pc = null;
  for (const p of R.pipes.values()) { try { p.el.srcObject = null; p.src.disconnect(); p.band.output.disconnect(); } catch {} }
  R.pipes.clear(); R.midToConn.clear(); R.pulled.clear();
  if (R.hiss) R.hiss.gain.gain.value = 0;
  if (R.rawMic) R.rawMic.getTracks().forEach((t) => t.stop());
  try { R.micSrc && R.micSrc.disconnect(); R.micGain && R.micGain.disconnect(); } catch {}
  R.mic = null; R.micTrack = null; R.rawMic = null; R.micSrc = null; R.micGain = null; R.checkDest = null;
}

// ---------- the microphone: picker, boost and radio check ----------
// Mic -> boost -> what goes out on the radio (switched off except while you talk)
//              -> a private copy, only for the radio check recording
let micPrefs = { deviceId: "", boost: 100 };
try { micPrefs = { ...micPrefs, ...JSON.parse(localStorage.getItem("dadops-radio-mic") || "{}") }; } catch {}
const saveMic = () => { try { localStorage.setItem("dadops-radio-mic", JSON.stringify(micPrefs)); } catch {} };
const MIC_OPTS = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

async function getRawMic(deviceId) {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: deviceId ? { ...MIC_OPTS, deviceId: { exact: deviceId } } : MIC_OPTS });
  } catch (e) {
    if (!deviceId) throw e;
    micPrefs.deviceId = ""; saveMic(); // that mic is gone: fall back to the default one
    return navigator.mediaDevices.getUserMedia({ audio: MIC_OPTS });
  }
}
async function openMic() {
  R.rawMic = await getRawMic(micPrefs.deviceId);
  R.micSrc = R.ctx.createMediaStreamSource(R.rawMic);
  R.micGain = R.ctx.createGain(); R.micGain.gain.value = micPrefs.boost / 100;
  const out = R.ctx.createMediaStreamDestination();
  R.checkDest = R.ctx.createMediaStreamDestination();
  R.micSrc.connect(R.micGain); R.micGain.connect(out); R.micGain.connect(R.checkDest);
  R.mic = out.stream; R.micTrack = out.stream.getAudioTracks()[0]; R.micTrack.enabled = false;
}
async function switchMic(deviceId) {
  const raw = await getRawMic(deviceId);
  try { R.micSrc.disconnect(); } catch {}
  if (R.rawMic) R.rawMic.getTracks().forEach((t) => t.stop());
  R.rawMic = raw;
  R.micSrc = R.ctx.createMediaStreamSource(raw); R.micSrc.connect(R.micGain);
  micPrefs.deviceId = deviceId; saveMic();
  micList();
}
async function micList() {
  const pick = $("mic-pick"); if (!pick) return;
  let devs = [];
  try { devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput" && d.deviceId !== "default" && d.deviceId !== "communications"); } catch {}
  const current = (R.rawMic && R.rawMic.getAudioTracks()[0] && R.rawMic.getAudioTracks()[0].getSettings().deviceId) || micPrefs.deviceId;
  pick.innerHTML = `<option value="">Windows default (usually the same as Discord)</option>` +
    devs.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || "Microphone " + (i + 1))}</option>`).join("");
  pick.value = micPrefs.deviceId && devs.some((d) => d.deviceId === micPrefs.deviceId) ? micPrefs.deviceId : "";
  pick.dataset.current = current || "";
}
function micSetup() {
  if (!R.micTrack) { $("micbox").hidden = true; return; }
  $("micbox").hidden = false;
  micList();
  const b = $("mic-boost");
  b.value = micPrefs.boost; $("mic-boost-val").textContent = `${micPrefs.boost}%`;
  b.oninput = () => { micPrefs.boost = +b.value; $("mic-boost-val").textContent = `${b.value}%`; if (R.micGain) R.micGain.gain.setTargetAtTime(micPrefs.boost / 100, R.ctx.currentTime, 0.02); saveMic(); };
  $("mic-pick").onchange = (e) => switchMic(e.target.value).catch(() => { $("mic-state").textContent = "Couldn't open that microphone."; });
  $("mic-check").onclick = radioCheck;
  if (!micSetup.watching) { micSetup.watching = true; try { navigator.mediaDevices.addEventListener("devicechange", micList); } catch {} }
}
async function radioCheck() {
  if (R.checking || !R.checkDest) return;
  const state = $("mic-state"), btn = $("mic-check");
  R.checking = true; btn.disabled = true;
  try {
    const rec = new MediaRecorder(R.checkDest.stream);
    const chunks = [];
    rec.ondataavailable = (e) => e.data && e.data.size && chunks.push(e.data);
    const stopped = new Promise((ok) => (rec.onstop = ok));
    rec.start();
    for (let i = 3; i > 0; i--) { state.textContent = `Recording... say "radio check, one two" (${i})`; await new Promise((r) => setTimeout(r, 1000)); }
    rec.stop(); await stopped;
    const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
    R.lastCheckSize = blob.size;
    state.textContent = "Playing back: this is how you sound on the radio...";
    const url = URL.createObjectURL(blob), au = new Audio(url);
    await au.play().catch(() => {});
    await new Promise((ok) => { au.onended = ok; au.onerror = ok; setTimeout(ok, 6000); });
    URL.revokeObjectURL(url);
    state.textContent = "Too quiet? Turn up Boost. Too loud or crackly? Turn it down.";
  } catch {
    state.textContent = "The radio check didn't work on this device.";
  }
  R.checking = false; btn.disabled = false;
}

// ---------- the Radio sound box ----------
function soundSetup() {
  const pick = $("snd-preset"), hiss = $("snd-hiss");
  if (!pick) return;
  pick.value = sound.preset;
  hiss.value = sound.hiss; $("snd-hiss-val").textContent = `${sound.hiss}%`;
  for (const k of ["click", "roger", "tail"]) $(`snd-${k}`).checked = !!sound[k];
  const lock = () => { hiss.disabled = sound.preset === "off"; };
  lock();
  pick.onchange = () => { sound.preset = pick.value; saveSound(); lock(); for (const p of R.pipes.values()) wirePipe(p); mix(); };
  hiss.oninput = () => { sound.hiss = +hiss.value; $("snd-hiss-val").textContent = `${hiss.value}%`; saveSound(); mix(); };
  for (const k of ["click", "roger", "tail"]) $(`snd-${k}`).onchange = (e) => { sound[k] = e.target.checked; saveSound(); };
  $("snd-test").onclick = () => {
    if (!R.ctx) return;
    R.ctx.resume();
    chirp(1320); squelchOpen();
    // A second of static at the slider's level stands in for a voice.
    if (sound.preset !== "off" && sound.hiss) staticBurst(1.0, Math.max(0.04, (sound.hiss / 100) * HISS_MAX * 4), 0.06);
    setTimeout(squelchClose, 1050);
  };
  $("snd-reset").onclick = () => { sound = { ...SOUND_DEFAULTS }; saveSound(); soundSetup(); for (const p of R.pipes.values()) wirePipe(p); mix(); };
}
soundSetup();

// ---------- voice (Cloudflare Realtime) ----------
// Every change to the connection runs one at a time.
const serial = (fn) => (R.chain = R.chain.then(fn, fn));

// The backup route: Cloudflare's TURN relay carries the voice for anyone whose
// network blocks the normal way (some work, hotel and phone networks).
// ?relay=1 forces it, to test that it works.
const RELAY_ONLY = /[?&]relay=1\b/.test(location.search);
async function iceServers() {
  const stun = [{ urls: "stun:stun.cloudflare.com:3478" }];
  try {
    const r = await Promise.race([ask({ t: "ice" }), new Promise((ok) => setTimeout(() => ok(null), 5000))]);
    return r && r.t === "ice" && Array.isArray(r.iceServers) && r.iceServers.length ? r.iceServers : stun;
  } catch { return stun; }
}
// Which way the voice is going: straight to Cloudflare, or through the relay.
async function showRoute() {
  const el = $("route"); if (!el || !R.pc) return;
  try {
    const stats = await R.pc.getStats();
    let pair = null;
    stats.forEach((s) => { if (s.type === "transport" && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId); });
    if (!pair) stats.forEach((s) => { if (!pair && s.type === "candidate-pair" && s.nominated && s.state === "succeeded") pair = s; });
    const local = pair && stats.get(pair.localCandidateId);
    if (!local) return;
    R.route = local.candidateType === "relay" ? "relay" : "direct";
    el.textContent = R.route === "relay" ? "Voice: backup route (relay)" : "Voice: direct";
    el.title = R.route === "relay" ? "Your network blocks the normal way, so your voice goes through Cloudflare's relay. Works the same." : "Your voice goes straight to Cloudflare.";
  } catch {}
}

async function startVoice() {
  const ice = await iceServers();
  R.pc = new RTCPeerConnection({ iceServers: ice, bundlePolicy: "max-bundle", iceTransportPolicy: RELAY_ONLY ? "relay" : "all" });
  R.pc.onconnectionstatechange = () => {
    const st = R.pc && R.pc.connectionState;
    if (st === "connected") setTimeout(showRoute, 300);
    // Voice gave out (network changed, Wi-Fi dropped): start over, the same as a lost net.
    if (st === "failed" && !R.stopping && R.ws) { flash("Lost the voice connection. Getting back on net..."); try { R.ws.close(); } catch {} }
  };
  R.pc.ontrack = (e) => {
    const conn = R.midToConn.get(e.transceiver.mid);
    if (conn) addPipe(conn, e.track);
  };
  const s = await ask({ t: "session" });
  if (s.t !== "session") throw new Error(s.reason || "No voice session.");

  {
    await openMic().catch(() => { throw new Error("The radio needs your microphone. Allow it in the address bar and try again."); });
    meter(R.micGain);
    micSetup();
    await serial(async () => {
      const tx = R.pc.addTransceiver(R.micTrack, { direction: "sendonly" });
      await R.pc.setLocalDescription(await R.pc.createOffer());
      const r = await ask({ t: "publish", sdp: R.pc.localDescription.sdp, mid: tx.mid });
      if (r.t !== "published") throw new Error(r.reason || "Couldn't connect your mic.");
      await R.pc.setRemoteDescription({ type: "answer", sdp: r.sdp });
    });
  }
  pullAll();
}

function pullAll() {
  if (!R.pc) return;
  for (const p of R.roster) {
    if (p.conn === R.conn || !p.published || R.pulled.has(p.conn)) continue;
    R.pulled.add(p.conn);
    serial(async () => {
      if (!R.pc) return;
      const r = await ask({ t: "pull", conn: p.conn });
      if (r.gone || !r.mid) { R.pulled.delete(p.conn); return; }
      R.midToConn.set(r.mid, p.conn);
      if (r.sdp) {
        await R.pc.setRemoteDescription({ type: "offer", sdp: r.sdp });
        await R.pc.setLocalDescription(await R.pc.createAnswer());
        if (r.renegotiate) await ask({ t: "renegotiate", sdp: R.pc.localDescription.sdp });
      }
      const t = R.pc.getTransceivers().find((x) => x.mid === r.mid);
      if (t && t.receiver.track && !R.pipes.has(p.conn)) addPipe(p.conn, t.receiver.track);
    }).catch(() => R.pulled.delete(p.conn));
  }
}

function addPipe(conn, track) {
  if (R.pipes.has(conn)) return;
  const stream = new MediaStream([track]);
  // Chrome only lets a call's audio into the mixer if an <audio> is also playing it.
  const el = new Audio(); el.muted = true; el.srcObject = stream; el.play().catch(() => {});
  const src = R.ctx.createMediaStreamSource(stream);
  const gain = R.ctx.createGain(); gain.gain.value = 0;
  const pan = R.ctx.createStereoPanner();
  const analyser = R.ctx.createAnalyser(); analyser.fftSize = 256;
  // voice -> radio band (or straight through, with the radio sound off) -> volume -> ear
  const band = radioBand(sound.preset);
  gain.connect(pan).connect(R.ctx.destination);
  gain.connect(analyser);
  const p = { el, src, band, gain, pan, analyser };
  wirePipe(p);
  R.pipes.set(conn, p);
  mix();
}

// ---------- the radio sound ----------
// The "radio band": cut the bass and the highs, lift the middle a little,
// add some grit, even the levels out. One per voice, on this computer only.
function radioBand(preset) {
  const c = R.ctx, b = BANDS[preset] || BANDS.field;
  const f = (type, freq, q = 0.707, g = 0) => { const n = c.createBiquadFilter(); n.type = type; n.frequency.value = freq; n.Q.value = q; n.gain.value = g; return n; };
  const hp1 = f("highpass", b.hp), hp2 = f("highpass", b.hp), pk = f("peaking", b.peak, 1, b.gain), lp1 = f("lowpass", b.lp), lp2 = f("lowpass", b.lp);
  const grit = c.createWaveShaper(); grit.curve = gritCurve(b.drive); grit.oversample = "2x";
  const comp = c.createDynamicsCompressor();
  comp.threshold.value = -26; comp.ratio.value = 6; comp.attack.value = 0.003; comp.release.value = 0.15; comp.knee.value = 6;
  const out = c.createGain(); out.gain.value = 1.5;
  hp1.connect(hp2).connect(pk).connect(lp1).connect(lp2).connect(grit).connect(comp).connect(out);
  return { input: hp1, output: out, preset };
}
function gritCurve(drive) {
  const k = drive * 40, n = 2048, curve = new Float32Array(n);
  for (let i = 0; i < n; i++) { const x = (i * 2) / n - 1; curve[i] = ((1 + k) * x) / (1 + k * Math.abs(x)); }
  return curve;
}
// Connect a voice the way the radio sound is set right now.
function wirePipe(p) {
  try { p.src.disconnect(); } catch {}
  try { p.band.output.disconnect(); } catch {}
  if (sound.preset === "off") { p.src.connect(p.gain); return; }
  if (p.band.preset !== sound.preset) p.band = radioBand(sound.preset);
  p.src.connect(p.band.input); p.band.output.connect(p.gain);
}
// A loop of static, shared by everyone, that only plays under a voice you can hear.
function noiseBuffer() {
  if (R.noiseBuf) return R.noiseBuf;
  const b = R.ctx.createBuffer(1, R.ctx.sampleRate * 2, R.ctx.sampleRate), d = b.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return (R.noiseBuf = b);
}
function hissOn() {
  if (R.hiss || !R.ctx) return;
  const src = R.ctx.createBufferSource(); src.buffer = noiseBuffer(); src.loop = true;
  const bp = R.ctx.createBiquadFilter(); bp.type = "bandpass"; bp.frequency.value = 1050; bp.Q.value = 0.5;
  const gain = R.ctx.createGain(); gain.gain.value = 0;
  src.connect(bp).connect(gain).connect(R.ctx.destination); src.start();
  R.hiss = { src, bp, gain };
}
const HISS_MAX = 0.05; // the slider's 100
// A short burst of static through the radio band: the open click and the squelch tail.
function staticBurst(len, level, at = 0) {
  if (!R.ctx) return;
  const c = R.ctx, t = c.currentTime + at;
  const src = c.createBufferSource(); src.buffer = noiseBuffer();
  const band = radioBand(sound.preset === "off" ? "field" : sound.preset);
  const g = c.createGain(); g.gain.setValueAtTime(0, t);
  if (len < 0.05) { g.gain.linearRampToValueAtTime(level, t + 0.003); g.gain.exponentialRampToValueAtTime(0.002, t + len); }
  else { g.gain.linearRampToValueAtTime(level, t + 0.006); g.gain.setValueAtTime(level * 0.95, t + len - 0.05); g.gain.exponentialRampToValueAtTime(0.002, t + len); }
  src.connect(g).connect(band.input); band.output.connect(c.destination);
  src.start(t, Math.random()); src.stop(t + len + 0.05);
  src.onended = () => { try { band.output.disconnect(); } catch {} };
}
function tone(freq, len, level, at = 0) {
  if (!R.ctx) return;
  const c = R.ctx, t = c.currentTime + at, o = c.createOscillator(), g = c.createGain();
  o.type = "sine"; o.frequency.value = freq;
  g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(level, t + 0.004);
  g.gain.setValueAtTime(level, t + len - 0.008); g.gain.linearRampToValueAtTime(0, t + len);
  o.connect(g).connect(c.destination); o.start(t); o.stop(t + len + 0.02);
}
// Someone you can hear opened up / let go.
function squelchOpen() { if (sound.click) staticBurst(0.03, 0.3, 0.02); }
function squelchClose() {
  // A moment's wait: their last word is still on its way.
  let at = 0.12;
  if (sound.roger) { tone(1050, 0.09, 0.12, at); at += 0.11; }
  if (sound.tail) staticBurst(0.22, 0.28, at);
}

// Who you hear: only people talking in your channel (and anyone calling you direct).
function mix() {
  const mine = myChannel();
  let heard = false;
  for (const [conn, p] of R.pipes) {
    const who = R.roster.find((x) => x.conn === conn);
    const t = R.ctx.currentTime;
    if (R.incoming.has(conn)) { // talking to you on the direct line
      p.gain.gain.setTargetAtTime(S("direct").vol / 100, t, 0.015);
      p.pan.pan.setTargetAtTime(S("direct").pan || 0, t, 0.01);
      heard = true;
      continue;
    }
    const on = !!(who && who.talking && who.talking === mine);
    p.gain.gain.setTargetAtTime(on ? S("talk").vol / 100 : 0, t, 0.015);
    if (on) { p.pan.pan.setTargetAtTime(S("talk").pan, t, 0.01); heard = true; }
  }
  // Static under the voice, only while there's a voice to hear.
  const hiss = heard && sound.preset !== "off" ? (sound.hiss / 100) * HISS_MAX : 0;
  if (hiss) hissOn();
  if (R.hiss) R.hiss.gain.gain.setTargetAtTime(hiss, R.ctx.currentTime, 0.02);
  duckDiscord();
}
// Turn Discord down (desktop app v0.6+): while someone's talking to you, or while anyone is (you too).
let ducked = false;
function duckDiscord() {
  if (!DESK || !DESK.duck) return;
  const mode = deskPrefs.duckMode || "others";
  const mine = myChannel();
  const others = R.incoming.size > 0 || R.roster.some((p) => p.conn !== R.conn && p.talking && p.talking === mine);
  const want = mode !== "off" && (others || (mode === "anyone" && !!R.tx));
  if (want !== ducked) { ducked = want; DESK.duck(want); }
}

function myEntry() { return R.roster.find((x) => x.conn === R.conn); }
function myChannel() { const me = myEntry(); return (me && me.channel && R.nets[me.channel]) ? me.channel : null; }
// Everyone on Dad Net is Private and up, so everyone can talk in their channel and use the direct line.
function canTalkNet(n) { return !!R.me && (n === "direct" || n === "cycle" || n === "talk" || !!R.nets[n]); }
const canTalkHere = (n) => !!n && n === myChannel();

// A short "who is this" label: the game they're on, or their Discord channel tag.
const gameName = (k) => ((R.games || []).find((g) => g.key === k) || {}).label || k;
function roleTag(p) { return p.voice ? p.voice.tag : p.game ? gameName(p.game) : ""; }
const withTag = (p) => p.callsign + (roleTag(p) ? ` · ${roleTag(p)}` : "");

// ---------- the direct line ----------
const onNet = (c) => !!c && c !== R.conn && R.roster.some((p) => p.conn === c);
// Who the direct key calls: the one you picked, or else whoever called you last.
function directTarget() { return onNet(R.directPick) ? R.directPick : onNet(R.lastCaller) ? R.lastCaller : null; }
const nameOf = (c) => (R.roster.find((p) => p.conn === c) || {}).callsign || "";
function startDirect() {
  if (R.tx || !R.micTrack || !canTalkNet("direct")) return;
  const to = directTarget();
  if (!to) { flash("Pick someone to call first: click their name, or press your cycle key."); return; }
  R.tx = "direct"; R.txTo = to;
  R.micTrack.enabled = true;
  tell({ t: "talk", direct: to });
  chirp(1800, 0.05);
  render();
}
// The cycle key: the next person, people in your channel first.
function cycleDirect() {
  const mine = myChannel();
  const list = R.roster.filter((p) => p.conn !== R.conn)
    .sort((a, b) => Number(!mine || a.channel !== mine) - Number(!mine || b.channel !== mine) || a.callsign.localeCompare(b.callsign));
  if (!list.length) { flash("Nobody else is on Dad Net."); return; }
  const i = list.findIndex((p) => p.conn === R.directPick);
  pickDirect(list[(i + 1) % list.length].conn, true);
}
function pickDirect(conn, quiet) {
  R.directPick = onNet(conn) ? conn : null;
  if (R.directPick && !quiet) flash(`Direct line: ${nameOf(conn)}. Hold ${keyLabel(S("direct").key)} to talk to just them.`);
  chirp(1200, 0.03);
  render();
}

// ---------- talking ----------
// "talk" = your channel, whichever you're in.
function startTalk(net) {
  if (net === "cycle") return cycleDirect();
  if (net === "direct") return startDirect();
  if (net === "talk") net = myChannel();
  if (!net) { flash("Join a channel first, then hold your talk key."); return; }
  if (R.tx || !R.micTrack || !canTalkHere(net)) return;
  R.tx = net;
  R.micTrack.enabled = true;
  tell({ t: "talk", net });
  chirp(1500, 0.05);
  render();
}
function stopTalk(now) {
  if (!R.tx) return;
  const net = R.tx;
  R.tx = null;
  const done = () => { if (!R.tx && R.micTrack) R.micTrack.enabled = false; tell({ t: "talk", net: null }); };
  now ? done() : setTimeout(done, 150); // a short tail so the last word isn't cut off
  chirp(net === "direct" ? 1300 : 1000, 0.05);
  render();
}
// Is this key release the end of what you're saying?
const releases = (n) => !!R.tx && (n === "talk" ? R.tx !== "direct" : R.tx === n);

function matches(k, e) { return k && ((k.code && e.code === k.code) || (k.button != null && e.button === k.button)); }
function netForInput(e) { return Object.keys(DEFAULTS).find((n) => matches(S(n).key, e)); }
const typing = () => /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) && document.activeElement.type !== "range";

window.addEventListener("keydown", (e) => {
  if (DESK) { // the app's key listener handles talk keys; this window's own keys count too (whichever comes first)
    if (R.capture) { e.preventDefault(); if (e.code === "Escape") endCapture(); else setKey(R.capture, { code: e.code }); return; }
    if (e.repeat || typing()) return;
    const n = netForInput(e);
    if (n && canTalkNet(n) && Date.now() - (R.capturedAt || 0) > 500) { e.preventDefault(); startTalk(n); }
    return;
  }
  if (R.capture) { e.preventDefault(); if (e.code !== "Escape") setKey(R.capture, { code: e.code }); else endCapture(); return; }
  if (e.repeat || typing()) return;
  const n = netForInput(e);
  if (n && canTalkNet(n)) { e.preventDefault(); startTalk(n); }
});
window.addEventListener("keyup", (e) => { const n = netForInput(e); if (n && releases(n)) stopTalk(); });
window.addEventListener("mousedown", (e) => {
  if (DESK) {
    if (e.button === 3 || e.button === 4) e.preventDefault();
    if (R.capture && e.button !== 0 && e.button !== 2) { e.preventDefault(); setKey(R.capture, { button: e.button }); return; }
    if (e.button === 0 || e.button === 2) return;
    const n = netForInput(e);
    if (n && canTalkNet(n) && Date.now() - (R.capturedAt || 0) > 500) startTalk(n);
    return;
  }
  if (R.capture && e.button > 0) { e.preventDefault(); return setKey(R.capture, { button: e.button }); }
  if (e.button === 0) return;
  const n = netForInput(e);
  if (n && canTalkNet(n)) { e.preventDefault(); startTalk(n); }
});
window.addEventListener("mouseup", (e) => { if (e.button === 3 || e.button === 4) e.preventDefault(); const n = netForInput(e); if (n && releases(n)) stopTalk(); });
window.addEventListener("contextmenu", (e) => { if (R.capture) e.preventDefault(); });
window.addEventListener("blur", () => { if (!DESK) stopTalk(); });
// In the app, if a key's release only came through this window and focus moved to the game,
// the app's key listener still sends the release, so nothing gets stuck. // in the app the game has focus while you talk

// ---------- desktop app ----------
// Keys and mouse buttons from anywhere in Windows, game included.
function onDesktopInput(ev) {
  if (!ev || (ev.type !== "down" && ev.type !== "up")) return;
  R.lastIn = { ev, at: Date.now() }; showLastKey();
  if (R.capture) {
    if (ev.type !== "down") return;
    if (ev.code === "Escape") return endCapture();
    if (ev.code) return setKey(R.capture, { code: ev.code });
    if (ev.button != null && ev.button !== 0 && ev.button !== 2) return setKey(R.capture, { button: ev.button });
    return;
  }
  const n = netForInput(ev);
  if (!n || !R.me) return;
  // The same press that just set a key also arrives here a moment later: don't talk on it.
  if (ev.type === "down" && Date.now() - (R.capturedAt || 0) < 500) return;
  if (ev.type === "down") { if (canTalkNet(n)) startTalk(n); }
  else if (releases(n)) stopTalk();
}
let deskPrefs = {};
function desktopSetup() {
  document.body.classList.add("desktop");
  if (DESK.kit) { document.body.classList.add("kit"); document.documentElement.classList.add("kit"); } // v0.4+ app: the field kit look
  if (DESK.kit && !DESK.overlayCmd) $("board-open").hidden = true; // older apps: use the fold-out tab
  $("notice-text").innerHTML = "<b>Desktop app.</b> Your talk keys work while the game is in front. Click the talk key box to change it (Mouse 4/5 work too).";
  DESK.onInput(onDesktopInput);
  const apply = (p) => {
    if (!p) return;
    deskPrefs = p;
    $("opt-overlay").checked = !!p.overlay;
    $("opt-startup").checked = !!p.startWithWindows;
    $("app-version").textContent = p.version ? `v${p.version}` : "";
    if (p.hookState !== undefined) {
      const heard = p.hookLast && Date.now() - p.hookLast < 10 * 60e3;
      $("hook-state").hidden = false;
      $("hook-state").textContent = /^failed/.test(p.hookState) ? `In-game keys: NOT WORKING (${p.hookState.replace(/^failed:\s*/, "")})`
        : heard ? "In-game keys: working" : p.hookState === "running" ? "In-game keys: listening (press any key to check)" : "In-game keys: starting...";
      $("hook-state").className = "muted " + (/^failed/.test(p.hookState) ? "bad" : heard ? "good" : "");
    }
    $("kit-ver").textContent = p.version ? `· v${p.version}` : "";
    $("update").hidden = !p.update;
    if (DESK.checkUpdates && p.canCheck !== undefined) {
      $("upd-line").hidden = !!p.update;
      $("upd-state").textContent = p.updState || "";
      $("upd-check").hidden = !p.canCheck;
    }
    if (DESK.pda && p.pdaKey !== undefined) {
      $("pda-row").hidden = false;
      $("pda-key").textContent = p.capturingPda ? "PRESS A KEY" : keyLabel(p.pdaKey);
      $("pda-key").classList.toggle("wait", !!p.capturingPda);
      // The PDA key can't also be a talk key: the app keeps it for the PDA.
      let cleared = false;
      for (const n of Object.keys(DEFAULTS)) if (p.pdaKey && JSON.stringify(settings[n].key) === JSON.stringify(p.pdaKey)) { settings[n].key = null; cleared = true; }
      if (cleared) { save(); render(); }
    }
    if (p.update) $("update-text").textContent = `Update ready (v${p.update}).`;
    if (DESK.duck && p.duckMode !== undefined) { // v0.6+: turn Discord down
      $("duck-row").hidden = false;
      $("duck-mode").value = p.duckMode;
      if (document.activeElement !== $("duck-level")) $("duck-level").value = p.duckLevel;
      $("duck-level-val").textContent = +$("duck-level").value === 0 ? "muted" : `${$("duck-level").value}%`;
      $("duck-level").disabled = $("duck-test").disabled = p.duckMode === "off" || !p.duckAvailable;
      $("duck-state").textContent = !p.duckAvailable ? "Only in the Windows app." : p.duckStatus || "";
      $("duck-state").className = "muted " + (/^Not working/.test(p.duckStatus || "") ? "bad" : /^Working/.test(p.duckStatus || "") ? "good" : "");
      if (p.duckMode === "off" && ducked) ducked = false;
    }
    if (DESK.overlayCmd && p.overlayCorner !== undefined) {
      $("ovl-row").hidden = false;
      $("ovl-corner").value = p.overlayCorner;
      $("ovl-custom").hidden = p.overlayCorner !== "custom";
      $("ovl-move").textContent = p.overlayMoving ? "Done moving" : "Move it";
      $("ovl-move").classList.toggle("wait", !!p.overlayMoving);
      $("ovl-move-help").hidden = !p.overlayMoving;
      if (document.activeElement !== $("ovl-size")) $("ovl-size").value = Math.round(p.overlayScale * 100);
      if (document.activeElement !== $("ovl-see")) $("ovl-see").value = Math.round((1 - p.overlayOpacity) * 100);
      $("ovl-size-val").textContent = `${$("ovl-size").value}%`;
      $("ovl-see-val").textContent = `${$("ovl-see").value}%`;
    }
  };
  DESK.getPrefs().then(apply).catch(() => {});
  DESK.onPrefs(apply);
  $("opt-overlay").onchange = (e) => DESK.setPrefs({ overlay: e.target.checked }).then(apply);
  $("opt-startup").onchange = (e) => DESK.setPrefs({ startWithWindows: e.target.checked }).then(apply);
  $("update-now").onclick = () => DESK.installUpdate();
  if (DESK.checkUpdates) $("upd-check").onclick = () => DESK.checkUpdates();
  if (DESK.pda) {
    $("pda-open").onclick = () => DESK.pda(true);
    $("pda-key").onclick = () => DESK.setPdaKey();
  }
  if (DESK.duck) {
    $("duck-mode").onchange = (e) => { DESK.setPrefs({ duckMode: e.target.value }).then(apply); ducked = false; duckDiscord(); };
    $("duck-level").oninput = (e) => { $("duck-level-val").textContent = +e.target.value === 0 ? "muted" : `${e.target.value}%`; };
    $("duck-level").onchange = (e) => DESK.setPrefs({ duckLevel: +e.target.value }).then(apply);
    $("duck-test").onclick = async () => { $("duck-test").disabled = true; $("duck-state").textContent = "Turning Discord down for 2 seconds..."; await DESK.duckTest().catch(() => {}); $("duck-test").disabled = false; };
  }
  if (DESK.overlayCmd) { // v0.5+: put the overlay where you want it
    $("ovl-corner").onchange = (e) => DESK.overlayCmd({ corner: e.target.value });
    $("ovl-move").onclick = () => DESK.overlayCmd({ move: !deskPrefs.overlayMoving });
    $("ovl-size").oninput = (e) => { $("ovl-size-val").textContent = `${e.target.value}%`; DESK.overlayCmd({ scale: e.target.value / 100 }); };
    $("ovl-see").oninput = (e) => { $("ovl-see-val").textContent = `${e.target.value}%`; DESK.overlayCmd({ opacity: 1 - e.target.value / 100 }); };
  }
  // Older apps fold out the dadops.gg PDA; v0.5+ folds out the Battle Board.
  if (DESK.overlayCmd) { $("pda-open").textContent = "Open Battle Board"; $("pda-key").title = "Change the Battle Board key"; }
  $("desk").hidden = false;
  $("last-key").hidden = false; showLastKey();
  $("desk").open = !DESK.kit;
}
function showLastKey() {
  const el = $("last-key"); if (!el) return;
  if (!R.lastIn) { el.textContent = "Last key from the in-game listener: none yet"; return; }
  const { ev } = R.lastIn, n = netForInput(ev);
  el.textContent = `Last key from the in-game listener: ${keyLabel(ev.code ? { code: ev.code } : { button: ev.button })} (${ev.type})` +
    (n ? ` → ${n === "talk" ? (myChannel() ? R.nets[myChannel()].name : "talk (no channel joined)") : n === "direct" ? "direct line" : "next person"}` : " → not a talk key") + (R.lastTalkErr ? ` · ${R.lastTalkErr}` : "");
}
function pushOverlay() {
  if (!DESK || !R.me) return;
  const ch = myChannel();
  const status = $("status-text").textContent;
  const t = ch && R.roster.find((p) => p.talking === ch && p.conn !== R.conn);
  DESK.overlay({
    on: true, status,
    nets: (ch ? [{ key: ch, short: R.nets[ch].short, name: R.nets[ch].name, talker: t ? withTag(t) : null, you: R.tx === ch, alert: false }] : []).concat(
      // The direct line: you talking to someone, and anyone talking to you.
      R.tx === "direct" ? [{ key: "direct", short: "DM", name: `Direct · ${nameOf(R.txTo)}`, talker: null, you: true, alert: false }] : [],
      [...R.incoming.values()].map((c) => ({ key: "direct", short: "DM", name: "Direct", talker: `${c} (direct)`, you: false, alert: false }))),
    pick: canTalkNet("direct") && directTarget() ? nameOf(directTarget()) : null,
  });
}

function setKey(net, key) {
  if (!R.capture || R.capture !== net) return; // already set by the other path
  for (const n of Object.keys(DEFAULTS)) if (n !== net && JSON.stringify(S(n).key) === JSON.stringify(key)) S(n).key = null;
  S(net).key = key; save(); endCapture();
}
function endCapture() { R.capture = null; R.capturedAt = Date.now(); render(); }

// A short message under the header (talk refused, etc.).
function flash(text) {
  let f = $("flash");
  if (!f) { f = document.createElement("div"); f.id = "flash"; f.setAttribute("role", "alert"); $("nets").before(f); }
  f.textContent = text; f.hidden = false;
  clearTimeout(flash.t); flash.t = setTimeout(() => (f.hidden = true), 6000);
}

// ---------- sounds ----------
function chirp(freq, len = 0.07) {
  if (!R.ctx) return;
  const o = R.ctx.createOscillator(), g = R.ctx.createGain(), t = R.ctx.currentTime;
  o.type = "square"; o.frequency.value = freq;
  g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.06, t + 0.005); g.gain.exponentialRampToValueAtTime(0.0001, t + len);
  o.connect(g).connect(R.ctx.destination); o.start(t); o.stop(t + len + 0.02);
}

// Mic level: the footer lights while you talk; the Mic check box shows it live.
function meter(node) {
  const box = $("meter"), box2 = $("mic-meter");
  box.innerHTML = "<span></span>".repeat(8);
  if (box2) box2.innerHTML = "<span></span>".repeat(16);
  if (!node) { $("foot-text").textContent = "Listen only"; return; }
  const a = R.ctx.createAnalyser(); a.fftSize = 512;
  node.connect(a);
  const buf = new Float32Array(a.fftSize), bars = [...box.children], bars2 = box2 ? [...box2.children] : [];
  const tick = () => {
    if (R.micGain !== node) return;
    a.getFloatTimeDomainData(buf);
    let peak = 0; for (const v of buf) peak = Math.max(peak, Math.abs(v));
    R.micPeak = peak;
    const lit = R.tx ? Math.min(8, Math.round(peak * 24)) : 0;
    bars.forEach((b, i) => b.classList.toggle("on", i < lit));
    const lit2 = Math.min(16, Math.round(peak * 40));
    bars2.forEach((b, i) => { b.classList.toggle("on", i < lit2); b.classList.toggle("hot", i >= 13 && i < lit2); });
    setTimeout(() => requestAnimationFrame(tick), 30);
  };
  tick();
}

// ---------- screen ----------
function setStatus(text, cls) {
  $("status-text").textContent = text; $("status").className = "pill " + (cls || "");
  $("kit-status").textContent = text.toUpperCase(); $("kit-status").className = cls || "";
  pushOverlay();
}

// ---------- your channel and the channel list ----------
// The "Your channel" card's controls are built once (index.html); render() fills them in.
document.querySelectorAll("#mychan [data-pan]").forEach((b) => (b.onclick = () => { S("talk").pan = +b.dataset.pan; save(); render(); mix(); }));
$("mc-vol").value = S("talk").vol;
$("mc-vol").oninput = (e) => { S("talk").vol = +e.target.value; save(); mix(); };
$("mc-key").onclick = (e) => { e.stopPropagation(); R.capture = R.capture === "talk" ? null : "talk"; render(); };
$("mc-leave").onclick = () => leaveChannel();
{
  const ptt = $("mc-ptt");
  ptt.onpointerdown = (e) => { e.preventDefault(); ptt.setPointerCapture(e.pointerId); startTalk("talk"); };
  ptt.onpointerup = ptt.onpointercancel = () => { if (releases("talk")) stopTalk(); };
  ptt.onkeydown = (e) => { if ((e.key === " " || e.key === "Enter") && !e.repeat) { e.preventDefault(); startTalk("talk"); } };
  ptt.onkeyup = (e) => { if (e.key === " " || e.key === "Enter") stopTalk(); };
}
// Use the answer straight away, so the talk key works the moment you join.
const setMine = (r) => { const me = myEntry(); if (me && r && r.t !== "error") { me.channel = r.channel || null; render(); } };
async function joinChannel(ch) {
  if (R.tx && R.tx !== "direct") stopTalk(true);
  try { const r = await ask({ t: "join", ch }); if (r.t === "error") flash(r.reason); else { setMine(r); chirp(1200, 0.04); } } catch (e) { flash(e.message); }
}
async function leaveChannel() {
  if (R.tx && R.tx !== "direct") stopTalk(true);
  try { setMine(await ask({ t: "leave" })); } catch {}
}
$("nets").addEventListener("click", (e) => { const b = e.target.closest("[data-join]"); if (b) joinChannel(b.dataset.join); });
$("mk").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = $("mk-name").value, game = $("mk-game").value;
  $("mk-err").textContent = "";
  if (R.tx && R.tx !== "direct") stopTalk(true);
  try {
    const r = await ask({ t: "chan:new", name, game });
    if (r.t === "error") { $("mk-err").textContent = r.reason; return; }
    $("mk-name").value = ""; setMine(r); chirp(1200, 0.04);
  } catch (err) { $("mk-err").textContent = err.message; }
});
// The games a channel is for: the one it was made for, else whatever its people are playing.
function chanGames(key) {
  const c = R.nets[key];
  if (c && c.game) return [c.game];
  return [...new Set(R.roster.filter((p) => p.channel === key && p.game).map((p) => p.game))];
}
const mmss = (ms) => { const t = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
function renderChannels() {
  const box = $("nets"), mine = myChannel();
  box.innerHTML = Object.entries(R.nets).map(([k, c]) => {
    const ppl = R.roster.filter((p) => p.channel === k);
    const talker = ppl.find((p) => p.talking === k);
    const games = chanGames(k).map((g) => `<span class="gtag">${esc(gameName(g))}</span>`).join("");
    const made = c.temp ? `<span class="gtag made">${ppl.length || !c.closesAt ? `made by ${esc(c.by || "someone")}` : `closes in ${mmss(c.closesAt - Date.now())}`}</span>` : "";
    const who = ppl.length ? ppl.map((p) => (p.talking === k ? `<b>${esc(p.callsign)}</b>` : esc(p.callsign))).join(", ") : esc(c.desc || "Nobody here yet.");
    return `<div class="chan${k === mine ? " here" : ""}${talker ? " live" : ""}"><span class="ctag">${esc(c.short)}</span>` +
      `<div class="grow"><div><span class="cname">${esc(c.name)}</span>${games}${made}</div><div class="cwho">${ppl.length ? `${ppl.length} · ` : ""}${who}</div></div>` +
      (k === mine ? '<span class="tag">YOU\'RE HERE</span>' : `<button class="join" data-join="${esc(k)}">Join</button>`) + "</div>";
  }).join("") || '<p class="muted">No channels yet.</p>';
  // The game list for "Make a channel" (kept as picked).
  const sel = $("mk-game"), want = sel.value;
  const opts = `<option value="">Any game</option>` + (R.games || []).map((g) => `<option value="${esc(g.key)}">${esc(g.label)}</option>`).join("");
  if (sel.dataset.opts !== opts) { sel.innerHTML = opts; sel.dataset.opts = opts; sel.value = want; }
}
// Made channels count down to closing while they're empty.
setInterval(() => { if (R.me && !R.off && Object.values(R.nets).some((c) => c.temp && c.closesAt)) renderChannels(); }, 1000);

function render() {
  if (!R.me || R.off) return;
  const me = R.me;
  $("tonight").textContent = me.tonight ? `${me.tonight.gameLabel ? me.tonight.gameLabel + ": " : ""}${me.tonight.title}` : "No op on right now";
  const rank = RANKS[me.rank] || "Private +";
  const lead = (me.ops || []).find((o) => o.mine);
  const role = [rank, me.staff ? "S3" : null, lead ? `leading ${lead.gameLabel || "tonight"}'s op` : null].filter(Boolean).join(" · ");
  const mine0 = myEntry();
  const myVoice = mine0 && mine0.voice;
  $("whoami").textContent = `Signed in as ${me.callsign} (${role})` + (myVoice ? ` · Discord: ${myVoice.name}` : "");
  $("nets-open").hidden = !me.netsBoss;
  $("kit-discord").textContent = myVoice ? `Discord: ${myVoice.name}` : "";

  // Your channel
  const ch = myChannel(), c = ch && R.nets[ch];
  const ppl = ch ? R.roster.filter((p) => p.channel === ch) : [];
  const talker = ch && ppl.find((p) => p.talking === ch);
  $("mychan").classList.toggle("live", !!talker);
  $("mychan").classList.toggle("idle", !ch);
  $("mc-name").textContent = c ? c.name.toUpperCase() : "NOT IN A CHANNEL";
  $("mc-count").textContent = c ? `${ppl.length} here` : "";
  $("mc-desc").innerHTML = c ? `${chanGames(ch).map((g) => `<span class="gtag">${esc(gameName(g))}</span>`).join("")} ${esc(c.desc || "")}`.trim()
    : "Pick a channel below to join it. Your squad stays in Discord; the radio is the second set of comms.";
  const waiting = R.capture === "talk";
  $("mc-key").textContent = waiting ? "PRESS A KEY" : keyLabel(S("talk").key);
  $("mc-key").classList.toggle("wait", waiting);
  const sp = $("mc-speaking");
  if (talker) { sp.hidden = false; sp.innerHTML = talker.conn === R.conn ? "<b>You</b> are talking" : `<b>${esc(withTag(talker))}</b> is talking`; }
  else sp.hidden = true;
  $("mc-people").innerHTML = ppl.map((p) => { const self = p.conn === R.conn, pick = !self;
    return `<span class="chip ${p.talking === ch ? "on" : ""} ${R.directPick === p.conn ? "picked" : ""}" ${pick ? `data-pick="${esc(p.conn)}" role="button" tabindex="0" title="Click to pick ${esc(p.callsign)} for your direct line"` : ""}>${R.directPick === p.conn ? "📞 " : ""}${esc(withTag(p))}${self ? " (you)" : ""}</span>`; }).join("");
  document.querySelectorAll("#mychan [data-pan]").forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.pan === S("talk").pan)));
  $("mc-leave").hidden = !ch;
  const ptt = $("mc-ptt");
  ptt.hidden = !ch || !R.micTrack;
  ptt.classList.toggle("tx", !!R.tx && R.tx === ch);
  ptt.textContent = c ? (R.tx === ch ? `Talking on ${c.name}` : `Hold to talk on ${c.name}  ·  ${keyLabel(S("talk").key)}`) : "";
  renderChannels();

  const foot = document.querySelector(".foot");
  foot.classList.toggle("tx", !!R.tx);
  $("foot-text").textContent = !R.micTrack ? "No microphone" : R.tx === "direct" ? `Talking to ${nameOf(R.txTo)} (direct)` : R.tx ? `Talking on ${(R.nets[R.tx] || { name: R.tx }).name}` :
    c ? `Hold ${keyLabel(S("talk").key)} to talk on ${c.name}` : "Join a channel to talk";
  renderDirect();
  mix();
  pushOverlay();
  feedBoard();
}

// ---------- the direct line card ----------
function renderDirect() {
  const box = $("direct"); if (!box) return;
  box.hidden = false;
  const can = canTalkNet("direct");
  const incoming = [...R.incoming.values()];
  const others = R.roster.filter((p) => p.conn !== R.conn).sort((a, b) => a.callsign.localeCompare(b.callsign));
  const to = directTarget();
  const keyBtn = (k, title) => { const waiting = R.capture === k; return `<button class="key ${waiting ? "wait" : ""}" data-dkey="${k}" title="${title}">${waiting ? "PRESS A KEY" : esc(keyLabel(S(k).key))}</button>`; };
  // Don't rebuild under an open dropdown.
  if (box.contains(document.activeElement) && document.activeElement.tagName === "SELECT") return;
  box.classList.toggle("live", incoming.length > 0 || R.tx === "direct");
  box.innerHTML = `<div class="net-top"><span class="net-name">DIRECT LINE</span><span class="count">${others.length} on Dad Net</span><span class="grow"></span>
      ${can ? `<span class="klbl dk">Talk</span>${keyBtn("direct", "Your direct line talk key")}<span class="klbl dk">Next</span>${keyBtn("cycle", "Step to the next person")}` : ""}</div>
    ${incoming.length ? `<div class="speaking">📞 <b>${esc(incoming.join(", "))}</b> ${incoming.length === 1 ? "is" : "are"} talking to you</div>` : ""}
    ${R.tx === "direct" ? `<div class="speaking you">📞 You're talking to <b>${esc(nameOf(R.txTo))}</b> only</div>` : ""}
    ${can ? `<label class="dl-pick"><span class="muted">Calling</span>
      <select id="dl-pick" aria-label="Who your direct line calls">
        <option value="">${onNet(R.lastCaller) ? `Whoever called last (${esc(nameOf(R.lastCaller))})` : "Nobody picked: replies to whoever calls you"}</option>
        ${others.map((p) => `<option value="${esc(p.conn)}"${R.directPick === p.conn ? " selected" : ""}>${esc(withTag(p))}</option>`).join("")}
      </select></label>
      <p class="desc">Talk to one person, wherever they are on Dad Net. Pick them here, click their name in your channel, or press your Next key to step through people. Others can't hear it on their radio.</p>
      <button class="ptt" id="dl-ptt" ${to ? "" : "disabled"}>${R.tx === "direct" ? `Talking to ${esc(nameOf(R.txTo))}` : to ? `Hold to talk to ${esc(nameOf(to))}  ·  ${esc(keyLabel(S("direct").key))}` : "Pick someone to call"}</button>`
      : `<p class="desc">The direct line opens at Private. You'll still hear anyone who calls you.</p>`}
    <div class="controls dl-controls"><label class="vol">Vol <input type="range" min="0" max="100" value="${S("direct").vol}" id="dl-vol" aria-label="Direct line volume"></label></div>`;
}
$("direct").addEventListener("click", (e) => {
  const k = e.target.closest("[data-dkey]");
  if (k) { e.stopPropagation(); R.capture = R.capture === k.dataset.dkey ? null : k.dataset.dkey; render(); }
});
$("direct").addEventListener("change", (e) => { if (e.target.id === "dl-pick") { pickDirect(e.target.value || null, true); e.target.blur(); } });
$("direct").addEventListener("input", (e) => { if (e.target.id === "dl-vol") { S("direct").vol = +e.target.value; save(); mix(); } });
$("direct").addEventListener("pointerdown", (e) => { const b = e.target.closest("#dl-ptt"); if (b && !b.disabled) { e.preventDefault(); b.setPointerCapture(e.pointerId); startDirect(); } });
$("direct").addEventListener("pointerup", (e) => { if (e.target.closest("#dl-ptt") && R.tx === "direct") stopTalk(); });
$("direct").addEventListener("pointercancel", () => { if (R.tx === "direct") stopTalk(); });
// Clicking someone's name in your channel picks them for the direct line.
$("mychan").addEventListener("click", (e) => { const c = e.target.closest("[data-pick]"); if (c) pickDirect(c.dataset.pick); });
$("mychan").addEventListener("keydown", (e) => { const c = e.target.closest("[data-pick]"); if (c && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); pickDirect(c.dataset.pick); } });

// ---------- the Channels screen (BeardedVeX and S3 - Core) ----------
// Rename, reorder, add or remove the standing channels, and close any channel straight away.
let netEdit = null, netSure = null;
function netsScreen() {
  const box = $("nets-screen"); if (!box || $("v-nets").hidden || !R.me) return;
  const keys = Object.keys(R.nets), standing = keys.filter((k) => !R.nets[k].temp), made = keys.filter((k) => R.nets[k].temp);
  const f = netEdit;
  const gameOpts = (v) => `<option value="">Any game</option>` + (R.games || []).map((g) => `<option value="${esc(g.key)}"${v === g.key ? " selected" : ""}>${esc(g.label)}</option>`).join("");
  const row = (k, i, list) => { const c = R.nets[k], n = R.roster.filter((p) => p.channel === k).length; return `<div class="nrow" data-k="${esc(k)}">
      <span class="tag">${esc(c.short)}</span>
      <div class="grow"><b>${esc(c.name)}</b>${c.game ? ` <span class="gtag">${esc(gameName(c.game))}</span>` : ""}${c.temp ? ` <span class="gtag made">made by ${esc(c.by || "someone")}</span>` : ""}
        <div class="muted">${n} in it${c.desc ? " · " + esc(c.desc) : ""}</div></div>
      ${c.temp ? "" : `<button class="ghost small" data-nm="-1" ${i ? "" : "disabled"} aria-label="Move ${esc(c.name)} up">↑</button>
      <button class="ghost small" data-nm="1" ${i < list.length - 1 ? "" : "disabled"} aria-label="Move ${esc(c.name)} down">↓</button>
      <button class="ghost small" data-ne>Edit</button>`}
      <button class="ghost small ${netSure === k ? "sure" : ""}" data-nd>${netSure === k ? "Sure? Tap again" : c.temp ? "Close now" : "Remove"}</button>
    </div>`; };
  box.innerHTML = `
    <p class="muted">The standing channels are always there. Changes go live for everyone straight away.</p>
    <div class="label">STANDING CHANNELS</div>
    <div class="nl">${standing.map((k, i) => row(k, i, standing)).join("")}</div>
    ${made.length ? `<div class="label">CHANNELS PEOPLE MADE</div><div class="nl">${made.map((k, i) => row(k, i, made)).join("")}</div>` : ""}
    ${f ? `<form class="box nform" id="net-form">
      <div class="label">${f.key ? `EDIT ${esc((R.nets[f.key] || {}).name || "").toUpperCase()}` : "NEW STANDING CHANNEL"}</div>
      <label>Name <input name="name" maxlength="30" required value="${esc(f.name || "")}" placeholder="Like Leads or Delta"></label>
      <label>Short tag (1 to 5) <input name="short" maxlength="5" value="${esc(f.short || "")}" placeholder="Left blank: made from the name"></label>
      <label>What it's for <input name="desc" maxlength="140" value="${esc(f.desc || "")}" placeholder="One line people see under the name"></label>
      <label>Game <select name="game">${gameOpts(f.game || "")}</select></label>
      <p class="muted" id="net-err" role="alert"></p>
      <div class="update-line"><button class="join" type="submit">Save</button><button class="ghost small" type="button" id="net-cancel">Cancel</button></div>
    </form>` : `<div class="update-line"><button class="join" id="net-add">Add a standing channel</button>
      <button class="ghost small ${netSure === "__reset" ? "sure" : ""}" id="net-reset">${netSure === "__reset" ? "Sure? Tap again" : "Put back the standard channels"}</button></div>`}`;
}
async function netsAsk(msg) {
  try { const r = await ask(msg); if (r.t === "error") { flash(r.reason); const e = $("net-err"); if (e) e.textContent = r.reason; return false; } return true; }
  catch (e) { flash(e.message); return false; }
}
$("nets-screen").addEventListener("click", async (e) => {
  const row = e.target.closest(".nrow"), k = row && row.dataset.k;
  if (e.target.closest("[data-nm]")) { netSure = null; await netsAsk({ t: "chan:move", key: k, dir: +e.target.closest("[data-nm]").dataset.nm }); return; }
  if (e.target.closest("[data-ne]")) { netSure = null; netEdit = { key: k, ...R.nets[k] }; netsScreen(); return; }
  if (e.target.closest("[data-nd]")) {
    if (netSure !== k) { netSure = k; netsScreen(); return; }
    netSure = null; await netsAsk({ t: "chan:close", key: k }); netsScreen(); return;
  }
  if (e.target.id === "net-add") { netSure = null; netEdit = {}; netsScreen(); $("net-form")?.querySelector("input")?.focus(); return; }
  if (e.target.id === "net-cancel") { netEdit = null; netsScreen(); return; }
  if (e.target.id === "net-reset") {
    if (netSure !== "__reset") { netSure = "__reset"; netsScreen(); return; }
    netSure = null; await netsAsk({ t: "chan:reset" }); netsScreen();
  }
});
$("nets-screen").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const ch = { key: netEdit && netEdit.key, name: fd.get("name"), short: fd.get("short"), desc: fd.get("desc"), game: fd.get("game") };
  if (await netsAsk({ t: "chan:save", ch })) { netEdit = null; netsScreen(); }
});
$("nets-open").onclick = () => { netEdit = null; netSure = null; show("v-nets"); netsScreen(); };
$("nets-back").onclick = () => { netEdit = null; show(R.off ? "v-off" : "v-net"); };

// ---------- going off net (the app and the Battle Board stay open) ----------
function goOff() {
  if (R.off) return;
  R.off = true; R.stopping = true;
  if (R.ws) R.ws.onclose = null;
  for (const w of R.waiting.values()) w.fail(new Error("Off net."));
  R.waiting.clear();
  teardown();
  R.roster = [];
  show("v-off");
  if (DESK) DESK.overlay({ on: false, status: "Off net", nets: [] });
  feedBoard();
}
function backOn() {
  if (!R.off) return;
  R.off = false; R.stopping = false;
  $("backon").disabled = true;
  connect().catch((e) => { show("v-ready"); $("ready-err").textContent = e.message || String(e); })
    .finally(() => { $("backon").disabled = false; });
}
$("offnet").onclick = goOff;
$("backon").onclick = backOn;

// ---------- the Battle Board ----------
// The board (board.html) is its own page: in the app it folds out beside the radio,
// in a browser it opens in its own window. This page tells it what's going on.
let boardChan = null;
try {
  boardChan = new BroadcastChannel("dad-net");
  boardChan.onmessage = (e) => {
    if (e.data && e.data.t === "hello") feedBoard();
    if (e.data && e.data.t === "pick" && typeof e.data.conn === "string") pickDirect(e.data.conn, true); // a name clicked on the Battle Board
  };
} catch {}
function feedBoard() {
  if (!boardChan) return;
  const st = R.off || !R.me ? { off: R.off, signedIn: !!R.me, callsign: R.me && R.me.callsign } : {
    off: false, signedIn: true, status: $("status-text").textContent,
    me: { id: R.me.id, callsign: R.me.callsign, rank: R.me.rank, staff: R.me.staff },
    tonight: R.me.tonight, ops: R.me.ops || [], conn: R.conn, tx: R.tx, channel: myChannel(),
    talkKey: S("talk").key ? keyLabel(S("talk").key) : "no key",
    channels: Object.fromEntries(Object.entries(R.nets).map(([k, c]) => [k, { name: c.name, short: c.short, temp: !!c.temp, games: chanGames(k).map(gameName) }])),
    roster: R.roster.map((p) => ({ id: p.id, conn: p.conn, callsign: p.callsign, rank: p.rank, staff: p.staff, lead: p.lead,
      game: p.game ? gameName(p.game) : null, voice: p.voice, channel: p.channel, talking: p.talking })),
    direct: { can: canTalkNet("direct"), pick: R.directPick, to: directTarget(), incoming: [...R.incoming.values()], tx: R.tx === "direct" ? R.txTo : null, key: keyLabel(S("direct").key) },
  };
  try { boardChan.postMessage({ t: "state", state: st }); } catch {}
}
$("board-open").onclick = () => {
  if (DESK && DESK.pda) return DESK.pda(true);
  window.open("/board", "dadnet-board", "popup,width=1000,height=820");
};
if (DESK && DESK.onNetCmd) DESK.onNetCmd((c) => (c === "off" ? goOff() : backOn()));

boot().catch((e) => { show("v-ready"); $("ready-err").textContent = "Couldn't load the radio: " + (e.message || e); });
