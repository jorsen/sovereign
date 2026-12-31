# Sovereign

Standalone crusade roster / diamond-payout tracker, split out of `capital-records` so it
can run on its own Vercel project with its own database.

**Sovereign runs locally now -- Vercel is no longer used.** The website runs
on each PC that installs it (http://localhost:3001), and the Discord bot on
one PC answers everything: boss posts, Review buttons and `/uniongr`
(`discord-bot/interactions-endpoint.js pc`). Links in Discord open
`http://localhost:3001`, i.e. the reader's own copy; guide pictures load from
GitHub. While the bot's PC is off, posts wait and are read when it's back;
`stop-all.bat` marks the attendance channel 🔴. The Vercel-only parts
(`/api/discord-interactions`, the cron-job.org watch) are still in the code
in case it's ever hosted again.

## Run it on a Windows PC (live database)

1. Download **SovereignSetup.exe** from
   https://github.com/jorsen/sovereign/raw/main/SovereignSetup.exe (or
   https://sovereign-nightcrows.vercel.app/download/SovereignSetup.exe) and
   double-click it. Nothing else needs installing: it downloads its own copy
   of Node.js and the app's code into `%LOCALAPPDATA%\Sovereign`. (Windows
   may warn "Windows protected your PC" -- click **More info -> Run anyway**.)
   Running it again later updates the app and keeps the settings.
2. It's a normal setup window (no terminal). It asks what this PC is:
   - **Member PC** -- just the website on this PC. Pick this everywhere
     except the host.
   - **Host PC** -- also the Discord bot and the public address
     https://nc-sovereign.pages.dev. **One PC at a time.** To move hosting,
     run the setup on the old host first and choose Member PC there (that
     removes its bot token, so its bot and public address stop).
3. Then the settings:
   - **the passphrase** for the shared settings (ask the admin; it's shared
     privately, never in this repo). It unlocks the live database URL kept
     in git encrypted (AES-256). Or click "I have the database URL instead".
   - Host PC only: **the Discord bot token** (Developer Portal -> Bot ->
     Reset Token). The bot's other secret is made automatically.
4. It installs everything with a step list and progress bar ("Show
   details" shows the full output), checks the database and the bot token,
   then starts Sovereign **in the background, with no windows**, and opens
   it. The host's public address needs no Cloudflare account or login. From then on it starts by itself whenever you
   sign in to Windows, and restarts by itself if it crashes.

   The settings are saved in `.env` and `discord-bot.env`, which git
   ignores. Keep them private.

The terminal way still works: `install.bat` in the folder asks the same
questions in the console (`node scripts/setup-env.js --reset` to change them).

Afterwards:

| | |
|---|---|
| **Sovereign** shortcut (desktop) | Opens the website, starting it first if needed |
| `logs\website.log`, `logs\bot.log` | What they're doing (there are no windows to watch) |
| `stop-all.bat` | Stops both until the next sign-in, or until the shortcut / `start-all.bat` is used |
| `uninstall.bat` | Stops both and removes the startup and desktop shortcuts |

Port **3001**, because Capital Records uses 3000 on the same PC.
`stop-all.bat` only stops this folder's copies, never Capital's.

**The local site uses the live database:** anything you change locally
changes the real data. Run the bot on **one PC only**, or every Discord post
gets answered twice.

**Updates are automatic.** Every installed copy checks GitHub every 10
minutes and, when something new was pushed to `main`, downloads it (keeping
its `.env` files), reinstalls packages if they changed, and restarts the
website and the bot by itself (`scripts/supervise.js`, `scripts/update.js`;
logged in `logs\`). A Git copy updates with `git pull`, and also restarts
after a new local commit. Push = every PC updated within ~10 minutes.

To change the settings later, run `node scripts/setup-env.js --reset`.

**Sharing the settings with another PC:** run
`node scripts/env-secret.js encrypt` (it asks for a new passphrase; add
`--with-bot` to include the bot's settings too) and commit `.env.enc`. Share
the passphrase privately. **Never commit `.env` itself.**

Rebuild the installer and its icon: `node scripts/make-icon.js`, then
`installer\build.bat`.

## Public address: https://nc-sovereign.pages.dev

Anyone can open the site at **https://nc-sovereign.pages.dev** from any
phone or network while the bot PC (the one whose `discord-bot\.env` has a
token) is on. It's the same site as `http://localhost:3001`, with the same
logins. While that PC is off, the address shows a "Sovereign is offline"
page that checks again every 30 seconds. Free: no domain or paid plan.

How it works:

- The bot PC runs a free Cloudflare quick tunnel (`scripts/tunnel.js`,
  started hidden by `scripts\start-hidden.vbs`, logged in `logs\tunnel.log`).
  It gets a random `*.trycloudflare.com` link that changes on every restart.
  `cloudflared.exe` is downloaded into `tools\` the first time (not in git).
- `nc-sovereign.pages.dev` is a Cloudflare Pages project
  (`cloudflare/functions/[[path]].js`) that forwards every visit to the
  current link, saved in a Cloudflare KV store. The tunnel sends each new
  link to `POST /__sovereign/tunnel` with the bot token as proof: the
  function asks Discord whose token it is and only accepts the Sovereign
  bot (`BOT_ID` in `cloudflare/wrangler.toml`) and `*.trycloudflare.com`
  links. So the address never changes, and **a new host PC needs no
  Cloudflare account, login or setup** -- just the bot token.
- Once a minute the host checks the public address. If it shows "offline" while
  the website is on, the link is sent again, and after 5 failed checks a dead
  tunnel is restarted (`scripts/tunnel-watch.js`; see `logs\tunnel.log`).
- `PUBLIC_TUNNEL=off` in a PC's `.env` turns it off there.

**Admin only:** after changing `cloudflare/`, redeploy it with
`node scripts/setup-domain.js` from a PC logged in to the Cloudflare account
that owns the project. If the bot is ever replaced by a different Discord
application, update `BOT_ID` and redeploy.

## Deploying as its own Vercel project

1. Create a new empty GitHub repo and push this folder to it:
   ```
   git remote add origin <your-new-repo-url>
   git push -u origin master
   ```
2. Create a new Postgres database (e.g. a new Neon project) — this app has its own
   schema and does not share data with capital-records.
3. In Vercel, "Add New Project" → import that new GitHub repo.
4. Set these Environment Variables on the Vercel project:
   - `DATABASE_URL` — your new Postgres connection string
   - `SITE_PASSWORD` — password for the bootstrap `admin` account (optional, defaults to `sovereign`)
   - `SESSION_SECRET` — any random string (optional but recommended — without it, sessions reset on every cold start)
5. Deploy. `/` serves the crusade page directly; `/login` signs in.

## What's included

Everything under the original app's "Sovereign / Crusade" section: crusade guilds,
crusades/teams/items/fees, the party roster, guild salary + area-capture bonus shares,
the master member list, and the standalone raffle — plus enough auth (login/logout/
session, roles) to gate editing.

## Not carried over (yet)

The original app's Users-management and Activity-Log *pages* live in its shared SPA
shell and weren't ported — this app has the underlying `/api/users` and
`/api/activity-log` endpoints (admin-only) but no UI for them yet. For now, manage
users by calling those endpoints directly (e.g. via `curl` while logged in as admin),
or ask for the pages to be added.

## Existing data

This is a fresh schema — none of capital-records' existing crusades/members/raffle
history is copied over. That's a separate one-time export/import step if you want to
carry history forward instead of starting clean.
