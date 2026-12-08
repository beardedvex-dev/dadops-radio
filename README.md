# Dad Net

DAD Ops' own radio (it used to be called DAD Ops Radio; the repo keeps its old name).

A second set of comms next to Discord, for **any game the crew plays**
(WARDOGS, Gray Zone, studio playtests, whatever's next). Squads keep talking
in their Discord channels as normal. Dad Net has its own channels that members
join and talk on with push-to-talk, usually each squad's lead, so the leads can
reach each other without anyone swapping Discord channels.

**Channels (v0.8):**

| Channel | What it is |
|---|---|
| **Alpha, Bravo, Charlie** | The standing channels. Always there |
| **Made by a member** | Anyone can make one ("Gray Zone Leads"), optionally for a game. It closes 5 minutes after the last person leaves (`TEMP_CLOSE_MS`) |

- **Private and up only.** Recruits can't get on until their Battle Buddies vouch them in.
- **One channel at a time.** Joining one leaves the other. One talk key, one volume, one ear.
- **Push-to-talk only.** No open mic.
- **No FTL seats, Command or All-call** (removed in v0.8): the crew sorts out who leads.
- **Any game, at the same time.** Dad Net reads the dadops.gg **Games list**
  (`fronts`) every 5 minutes. Each channel shows the game it was made for, or
  the games its people are on (from their Discord voice channel's category, or
  the op they're leading tonight). Tonight's op can be from any game; the
  Battle Board shows its game, its muster channel and any other op that night.
- **Standing channels** are renamed, added (up to 6), reordered or removed on
  the **Channels** screen (BeardedVeX and S3 - Core, checked with dadops.gg's
  `desk_can('health')`). They can close a made channel early there too.
  `CHANNELS` in `src/worker.js` is the set **Put back the standard channels** restores.

**Battle Board:** Dad Net's own tactical screen (`public/board.html`):
tonight's op (any game) with a muster/step-off countdown, who's in which radio
channel (with their Discord channel), your channel and keys, a stopwatch and
countdown, and a notepad saved on that computer. In the app it folds out of
the field kit (F9); in a browser, the **Battle Board** button opens it in its
own window. The Field PDA stays on dadops.gg.

**Status:** the browser version is live. The **desktop app** (talk keys that
work while the game has focus, Mouse 4/5, the overlay, tray, start with
Windows, auto-update) is in `desktop/`. Build and install steps: [DESKTOP.md](DESKTOP.md).

Plan: `claude/Radio-Plan.md` in the DAD Ops project. Setup: [SETUP.md](SETUP.md).
Test night: [TEST-NIGHT.md](TEST-NIGHT.md).

## How it works

```
 Browser (public/)              Cloudflare Worker (src/worker.js)         Cloudflare Realtime
 ─────────────────              ─────────────────────────────────         ───────────────────
 sign in (dadops.gg login) ───▶ checks your rank with dadops.gg
  channels, who talks ◀──────▶ "Radio" switchboard (Durable Object) ───▶ voice sessions/tracks
 your mic + everyone else ◀══════════════ voice (WebRTC) ═══════════════▶ the voice relay
```

- **Sign-in:** the same Supabase Discord login as dadops.gg. The Worker
  checks it with `member_pages_me()` (the Private-only pages check), reads
  the callsign and S3 badge from `profiles`, and tonight's ops (any game) from
  `ops.lead_id`. Read-only: no new tables or functions on dadops.gg.
- **Switchboard:** one Durable Object keeps the channels, who's in which and who's
  talking, and is the only thing holding the Realtime App Secret.
- **Voice:** each person who can talk sends one mic stream, switched off
  except while a talk key is held. Everyone gets everyone's stream, and the
  page only lets through people talking in your channel (or calling you on
  the direct line), in your ear and volume.

## Files

| File | What |
|---|---|
| `wrangler.jsonc` | Cloudflare settings (public values only) |
| `src/worker.js` | The Worker and the switchboard |
| `public/index.html`, `radio.js`, `radio.css`, `patch.png` | The radio page |
| `public/board.html`, `board.js`, `board.css` | The Battle Board (gets its info from the radio page through the browser, never connects by itself) |
| `SETUP.md` | One-time setup steps |
| `TEST-NIGHT.md` | Checklist for the first test with the crew |
| `desktop/` | The Windows app (Electron): `main.js` window/tray/keys/overlay/updates, `shell.html`/`shell.js` the field kit chassis, `keys.js`, `preload.js`, `overlay.html`/`overlay.js`, `config.json` (the radio address) |
| `.github/workflows/desktop.yml` | Builds the installer on GitHub (Actions → Build desktop app → Run workflow). A copy to paste in is `desktop/build-workflow.yml` |
| `DESKTOP.md` | Building, installing and using the desktop app |
| `site/` | radio.dadops.gg, Dad Net's home page (own Vercel project). Steps: `HOME-PAGE.md` |

**Direct line (v0.6):** talk to one person. Pick them (click their name in
your channel or the Battle Board, the Calling list, or the Next key in-game), then hold
the Direct key. With nobody picked, the Direct key replies to whoever called you
last. Private and up can start a call; anyone on Dad Net can be called. Only
the person called hears it on their radio. (Everyone's app receives everyone's
voice and plays only what's meant for it, so it isn't encrypted end to end.)

**Radio sound (v0.7):** voices coming in go through a "radio band" on each
listener's own computer (bass and highs cut, a little grit, levels evened
out), with optional static under the voice and squelch sounds: an open click,
a roger beep and a squelch tail. The **Radio sound** box on the radio picks
Off, Light, Field radio (the default) or Beat-up handset. It's all in
`public/radio.js` (`radioBand`, `squelchOpen`, `squelchClose`), so it ships
with the next Cloudflare deploy: the desktop app doesn't need rebuilding.

**Net log and Dad Net hours:** the report to dadops.gg (see `DADNET_KEY`
below) lists who's in which radio channel, whether they're in Dad Ops Discord
voice (not Kids Woke Up), and direct calls (only that one happened, once per
pair every 5 minutes). Since v0.8 it fills the website's old "who's on
Command" list with everyone in a channel, with the channel's name as their
role, so Horton's lineup card reads "Bob (Alpha), Jim (Gray Zone Leads)"
without a website change; the full picture is in `channels`. dadops.gg turns
the report into the S3 Desk's **Dad Net log** (kept 90 days) and **Dad Net
hours**. Nothing anyone says is ever sent.

**Turn Discord down (app v0.6, Windows):** lowers Discord's slider in the
Windows Volume Mixer while the radio talks to you (or while anyone talks,
you too), to a level you pick or muted, then puts it back. `desktop/duck.ps1`
does it (a small PowerShell helper the app starts once); `desktop/duck.js`
drives it.

Secrets (in Cloudflare only, never in this repo): `REALTIME_APP_ID`,
`REALTIME_APP_SECRET`, and optionally `DISCORD_BOT_TOKEN` + `DISCORD_RALLY_POINT_ID`
(shows each person's Discord voice channel; see SETUP.md) and `TURN_KEY_ID` +
`TURN_KEY_API_TOKEN` (the backup route through Cloudflare's TURN relay for
networks that block voice; `?relay=1` on the radio's address forces it to test),
and `DADNET_KEY` (the same key as in dadops.gg's Vercel: Dad Net tells the website
who's in which radio channel, for Horton's lineup card; see DAD-NET.md in the website repo).
