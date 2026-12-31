# Sovereign Growth Rate bot

Handles the `/uniongr` slash command (`ign`, `class`, `guild`, `lamp`,
`screenshot`), posts a confirmation embed into the growth-rate channel, and
saves the submission in the Sovereign app (visible on its **Growth Rate**
page). There's no free-text posting path anymore -- `/uniongr` is the only
way to submit.

## 1. Create the Discord bot application

1. Go to https://discord.com/developers/applications → **New Application**.
2. **Bot** tab → **Reset Token** → copy it (this is `DISCORD_TOKEN`).
3. **OAuth2 → URL Generator**: check scopes `bot` and
   `applications.commands`, then permissions **View Channel**,
   **Send Messages**, **Read Message History**. Open the generated URL and
   invite it to your server.
4. In the growth-rate channel's own Permissions, make sure **Use
   Application Commands** is allowed for whichever role your members have
   -- if it's denied there, members can see the channel but `/uniongr`
   won't show up for them at all.

## 2. Configure

```
cd discord-bot
cp .env.example .env
```

Fill in `.env`:
- `DISCORD_TOKEN` — from step 1.
- `DISCORD_CHANNEL_ID` — already defaults to the growth-rate channel
  (`1547642467728236706`); only change it if you move channels.
- `SOVEREIGN_API_BASE` — your deployed Sovereign app's URL, e.g.
  `https://sovereign-nightcrows.vercel.app`.
- `GROWTH_BOT_SECRET` — make up a long random string, then set the **same**
  value as an environment variable named `GROWTH_BOT_SECRET` on the Sovereign
  app itself (Vercel project → Settings → Environment Variables). This is
  the shared secret the bot uses to authenticate its API calls — anyone who
  has it could post fake submissions, so treat it like a password.

## 3. Register the /uniongr slash command

```
npm install
node register-commands.js
```

This needs `DISCORD_CLIENT_ID` (Developer Portal → General Information →
Application ID) in `.env`. Also set `DISCORD_GUILD_ID` (your server's ID)
if you want the command to show up instantly instead of waiting up to an
hour for a global command to propagate.

## 4. Run it

```
npm start
```

You should see `Logged in as <BotName> — watching channel ...` in the
console. Members submit with:

```
/uniongr same-ign ign:<name> class:<pick from dropdown> guild:<pick from dropdown> lamp:<1-25> growthrate:<the Growth Rate number> screenshot:<attach the Artifacts-tab image>
/uniongr switched-ign oldign:<pick your old IGN> ign:<new name> class:... (same fields as above)
```

The bot posts a confirmation embed into the channel and replies privately
(✅ or an error) to whoever ran the command. It shows up on the Sovereign
app's Growth Rate page right away. Deleting that confirmation embed later
removes the entry from the page too.

Someone who changed their IGN uses `/uniongr switched-ign`, which also asks for
the old IGN (it suggests every name on our lists as they type). That post is
not saved straight away: it waits under **IGN change requests** on the Growth
Rate page until an admin approves it, and approving renames the old IGN
everywhere. From then on, a boss screenshot taken before the change (still
showing the old name) is saved under the new name too -- the same for an
admin renaming an entry on the site (`member_renames`).

### Pinned how-to guide

`node post-guide.js` posts the "How to Submit Your Growth Rate" guide in the
channel and pins it. To change the wording later, edit `post-guide.js` and
run `node post-guide.js <messageId>` to update that same message in place
(current one: `1564743508433043527`).

## 5. Keep it running (hosting)

This bot needs a persistent process (it holds a live connection to Discord),
so it can't run on Vercel's serverless functions the way the main app does.

### On a Windows PC (any PC can host it)

The bot keeps no data on the PC -- everything is saved through the Sovereign
app -- so moving it to another PC only needs the code and the `.env` file.

Run **`SovereignSetup.exe`** (or `install.bat` in a Git copy) -- see
the main [README](../README.md). It sets up the website and this bot to run
hidden in the background, start with Windows and restart themselves; the
bot's output goes to `logs\bot.log`. Give it the bot token only on the one
PC that should run the bot.

To run the bot in a visible window instead, double-click **`start-bot.bat`**
(it pulls the latest code, installs packages, and restarts the bot if it
crashes). Stop the hidden copy first with `stop-all.bat`.

**Only one PC at a time.** Two copies of the bot running at once both answer
every post (duplicate replies / double saves). On the old PC, run
`uninstall.bat` before installing the bot on the new one.

### Who answers buttons and /uniongr: the PC or Vercel

Review buttons, forms and `/uniongr` can be answered by this bot instead of
the website, with the same code (`answerInteraction` in
`lib/discordInteractions.js`), so they keep working when Vercel is down.
`/uniongr` then saves through the website running on this PC, which is why
the root `.env` holds `GROWTH_BOT_SECRET` too (`install.bat` copies it).

    node interactions-endpoint.js pc       # this PC answers
    node interactions-endpoint.js vercel   # the website answers (Vercel must be up)
    node interactions-endpoint.js          # show which one

With `pc`, nothing answers while the PC is off: buttons show "This
interaction failed" until it's back.

### Always-on hosting

Cheapest options for a small guild bot:

- **Railway** (https://railway.app) — connect this GitHub repo, set the
  service's root directory to `discord-bot/`, add the four env vars above,
  deploy. Free tier covers a bot this size comfortably.
- **Render** (https://render.com) — create a **Background Worker** (not a
  Web Service, since this isn't an HTTP server), same root directory and
  env vars.
- Any small always-on VPS (e.g. a $4-6/mo box) works too — just
  `git clone`, `npm install`, and run it under `pm2` or a systemd service so
  it restarts if it crashes or the machine reboots.

Deleting the bot's confirmation embed removes that entry from the Growth
Rate page automatically. To fix a typo on an existing submission, use the
Growth Rate page's own Edit button (admin-only) instead of touching Discord.

## Boss posts: screenshots + boss name → Review → Save

Post screenshots in the attendance channel with the boss's name in the
message ("Ducas", "dergio 88/96"). The bot reads them and replies with a
**Review** -- nothing is saved yet:

- the names it is sure of are ticked; "not sure" guesses are listed
  unticked (with what the screenshot read); untick anyone who wasn't there,
- **➕ Add a missed member** searches the Growth Rate list (type part of a
  name, tick the match),
- **several bosses in one post**: name them all ("Ducas. 115", "ducas and
  115", "88/96/115") and attach each one's loot list. The bot posts one
  Review per boss, with the same attendees and that boss's own loot and Time
  of Death; each is saved separately, to that boss's own page. A named boss
  with no loot list in the post gets no Review (the others' footer says so),
- **required: at least 1 battle screenshot + 1 loot list screenshot** (of
  the named boss). A single image is refused at once (❌ + a reply, nothing
  read); a post with no battle shot, no loot list, or another boss's loot
  list is refused after reading. The loot list gives the loot and the exact
  Time of Death. (**🎁 Add loot** on a Review still takes a loot
  screenshot's link and adds its loot and kill time.)
- screenshots can be attached or pasted as Discord image/message links,
- if that kill is already on the site, the Review says so, lists its saved
  names ticked, and **Update** replaces the record's names with the ticked
  ones and its loot with the post's loot list (loot with prices/sales kept),
- **Save** logs the ticked names (and loot) to that kill's record and turns
  the Review into the record, with ➕ Add member / ➖ Remove for later
  fixes; **Cancel** drops it. Only the poster or an admin can press them.
- **after a bot update**, Reviews from the last 48 hours still waiting for
  Save are read again when the bot starts, and corrected in place if the
  reading changed (the footer says so). Ticks, unticks and members added by
  hand stay; saved and cancelled ones, **Update** Reviews and ones with 🎁
  added loot are left alone.
- **🎁 Loot** on a saved post opens a private loot editor for that kill:
  pick an item to change how many dropped (0 removes it), or **➕ Add item**
  -- type the name or part of it ("golden cape") and how many; if several
  items fit you pick one, and a name the site doesn't know can be saved as
  typed (🆕). Each change saves at once and rewrites the post's Loots list.
  Items with a price or sale on the website are 🔒 and only change there.
  Older saved posts get the button the next time any of their buttons is used.

The post itself is marked 🔍 reading, 📝 review posted, ✅ saved,
❌ cancelled/unreadable.

After every post it reads, the bot re-posts the **⚔️ How to Log a Boss Kill**
guide (`lib/attendanceGuide.js`, 5 languages) as the newest message in the
channel, deleting its previous copy -- not right away, so it doesn't land
under the Review while names are being ticked: 15 seconds after Save, or 3
minutes after the Review if nobody saves (30 seconds after a "boss name
missing" reply). Screenshots posted without a boss name get a short reply
asking for it.

**Where it's read:** on the PC running this bot (`npm start`), with the
app's own reading code (`../lib`). It needs the app's `DATABASE_URL` in the
root `.env` (next to `package.json`, not this folder) and the root
`npm install`. On start, the bot also reads this month's boss posts that
came in while it was off. If it can't load the app's code, it hands posts
to the website to read instead.

**PC off?** On the website's World Boss page, **⟳ Sync from Discord**
(admins) reads the posts of the month the calendar shows that have no
📝/✅/❌ yet and posts their Reviews. Save / Cancel on a Review always work,
PC on or off (the website answers the buttons).

**PC off -- automatic:** an outside timer (cron-job.org, free) calls
`https://sovereign-nightcrows.vercel.app/api/attendance/bot/watch` every
minute with the header `x-bot-secret: <GROWTH_BOT_SECRET>`. While this PC's
bot is running it writes a heartbeat every minute (table `bot_heartbeat`)
and the website does nothing. Once the heartbeat is 3+ minutes old, the
website handles posts from the last 24 h that have no bot mark and are 2+
minutes old: a single screenshot or a missing boss name is refused at once
(nothing read). Full posts are NOT read on Vercel (it would eat the free
plan's ~4 h of CPU a month); they wait, and this bot reads them when it
starts (catch-up). `WATCH_FULL_READS=on` in Vercel's env brings back reading
one full post per call.

## Boss attendance scanning

(The old `/attendance` slash command was removed -- screenshots posted in
the attendance channel are scanned automatically, see above.) The scan
reads every **blue** (party), **green** (guild) and **light green**
(alliance) nameplate off the screenshots, saves the attendees on the site's
World Boss (or Balthazard, Aegis, 115 Boss) page, and posts the result in the
attendance channel (`1573000319837806622`, override with `ATTENDANCE_CHANNEL_ID`).
115 Boss is three Unique bosses logged as one -- **Turga**, **Gillaot** and
**Frezam** (typed, or on the loot list), or `115`, `115 boss`, `Lv115`; its Salary pool pays
only members with Volcano Lamp +13 or higher (their Growth Rate entry).

- **Time of Death comes from the loot list** ("11.20.2026 00:55", already
  Philippines time, the clock the site's records use), so a loot list
  screenshot is required: without one, or with a loot list for a different
  boss than the one named, the bot refuses and saves nothing.
- **Saved** (`lib/attendanceRecords.js`): only names matched to the Growth
  Rate list with confidence. Guesses are listed under "Not sure, not saved"
  with a ➕ button each; ❓ names (not on the list) are not saved.
  New records start as result "pending" -- set Win/Lose on the site. A
  second scan for the same boss within 30 minutes is treated as
  another screenshot of the same kill and adds its names to that record.
  Each save shows on the site's Activity Log as "<name> (Discord)".
- **Loot**: a screenshot of the in-game loot distribution list can be
  attached too (any screenshot slot, with or without battle screenshots).
  `lib/lootOcr.js` recognizes it by its "11.20.2026 00:55" rows and reads
  each row's item, boss, guild, kill time and the quantity badge on the
  icon; `lib/lootMatch.js` completes cut-off names ("al of Advancement" →
  Higher Seal of Advancement) from the item names already on the site,
  using which items that boss has dropped before to break ties. Totals go
  on that kill's record (found by boss + kill time, within 30 minutes; a
  new pending record if there's none yet). If no time was typed, the
  attendance uses the loot list's kill time, so both land on one record.
  Loot rows of one boss within 30 minutes are one kill (Ducas at 11:00 and
  Dergio at 11:01). Items the record doesn't have yet are added; items it
  already has (by name) are skipped, so posting the same loot list twice
  never counts it twice. Item names are compared ignoring spaces, and cut-off
  names the trainer confirmed before (`attendance_ocr_loot`, judged like the
  name trainer: still on the record = right) are reused. Items not in the
  site's list are shown with ❓ and not saved (to teach the bot a new item
  before it's on any record, add its full name to `lib/extraItems.js`); a long row garbled all
  through ("EaeencelniEurses") still counts as the item it is far closest to
  (55%+ alike and 15+ points ahead of any other item). Scraps under 5 letters are
  dropped. Overlapping screenshots of one scrolled list (attached in the same
  post) are merged without double-counting.
- **Loot icons**: a cut-off name can fit several items ("Enhancement Scroll":
  Brilliant Armor, Pitch Black Accessory, ...). Each row's icon is kept as a
  tiny 6x6 color picture (`attendance_ocr_icons`), learned from rows whose
  name was read in full, and from admins' fixes: when the bot had to guess
  (by what that boss dropped before) and an admin changed the item on the
  site, the icon is learned as the corrected item. A guess nobody changed
  teaches nothing. Once an item's icon is known, the icon decides.
  `lib/itemIcons.json` also holds reference icons from in-game pictures (the
  8 Brilliant / Pitch Black Weapon, Armor, Accessory, Artifact Enhancement
  Scrolls): color tells the family apart, a 12x12 shape fingerprint the
  symbol, so a cut-off "Enhancement Scroll" is named from its icon. The
  Arcane Scrolls share one picture and differ in the seal's color (Discipline
  red, Escalation gold, Wisdom blue, Prosperity purple), so a cut-off
  "Higher Arcane Scroll o..." is named by that color.
- **Speed**: names are read first; a screenshot with 2+ nameplates skips the
  loot-list check (a whole-screen OCR). A nameplate read clearly at once
  isn't read again with more settings, sizes or zooms -- those are only for
  unclear ones. All screenshots are shown on the post and the footer says how
  many were read.

**No re-uploading**: instead of attaching, paste the link of the Discord
message(s) that already have the screenshots in `link:` (right-click the
message > Copy Message Link; several links separated by spaces). The bot
opens each message and reads its images (attachments and image links);
direct image links (cdn.discordapp.com/attachments/...) work too. Links and
attachments can be mixed, 10 images in all. The bot must be able to see
that channel.

**Duplicates**: the same screenshot twice (uploaded/linked again, or re-saved
as another format or size) is read, posted and counted once; the footer
says how many were skipped, and a Rescan removes extra copies from an
older post. A loot list scrolled in two overlapping screenshots (either
direction) is merged without counting the shared rows twice -- also when a
shared row's name came out as junk on one screenshot (its icon matches,
and it takes the clean name from the other).

**Big fights**: attach up to 10 screenshots of the same kill from different
angles; every one is read and all names merge into one list.

**Trainer** (gets better with use): every name saved from a misread
nameplate is remembered in `attendance_ocr_matches` -- what was read
("RADiRIP") and who it was saved as (BÁDtRiP). Whether it was right is
judged from the record as it is now: still in the attendees = confirmed,
removed by an admin or a rescan = wrong. A misreading counts as confirmed
only once it held up on 2+ different kills (one kill isn't proof: an
unfixed wrong guess is "on the record" too, and rescanning that kill must
not confirm the mistake with itself). Confirmed misreadings (4+
characters) are then matched instantly and very close ones more easily;
wrong ones are never matched to that member again. So fixing records on
the site is what trains it. It also weighs attendance history (last 30
days of World Boss / Balthazard kills): regulars need a slightly less
clear reading to be guessed, members with no recent attendance a clearer
one. Exact reads are never affected. A reading is only blocked for a
member after it was wrong on 2+ different kills too (a rescan of blurry
copies once dropped a real attendee and would otherwise block her name).
Decorated names (คnNikaツ, 자본丶Suszane) are also matched on their Latin
part ("Nika"), and a dash-framed number inside junk ("ee一41一") still
finds the number name.

**Correcting a wrong scan**: press the **🔄 Rescan** button under the post.
It reads the post's own screenshots again -- nothing to re-upload -- with
the deep scan (every nameplate gets every reading setting, size and zoom,
not just the unclear ones), replaces the saved record the same way
`rescan: True` does, and edits the post in place ("rescanned by <name>" in
the footer). The button shows "Rescanning…" and can't be pressed again
while it runs; if the rescan fails, only the presser sees the error and the
post stays as it was. Posts made before the button existed don't have it.

Only names read off the screenshots are listed: whoever posts the screenshots is
not added automatically (`ADD_SUBMITTER` in `lib/discordInteractions.js`,
off for now).

A rescan replaces the saved attendees with the new scan (bonus points, if the kill
has any, are recomputed for the new names) and replaces the loot -- unless
some of it already has a price or sale entered on the site, in which case
the loot is kept and the post says to fix it there. Without rescan, a
second scan only adds names (a second screenshot of the same fight).
Single wrong names can also just be edited on the site.

The result is one post: **Boss**, **Time of Death** (Discord shows it in
each member's own language and timezone), **Attendees List** (numbered) and
**Loots**, with all the screenshots (up to 10) shown as galleries of 4 +
4 + 2. Names are
listed plainly -- guesses (closest Growth Rate name to a blurry reading)
included, without marks -- and readings that match no member aren't listed.
Only loot items missing from the site's item list get a ❓ (not saved). The
footer notes anything not saved. The bot reacts ✅ when done (⚠️ if saving to the site failed, ❌ if
it stopped with an error).

Reading is free and local: `lib/attendanceOcr.js` keeps only pixels in
those three exact name colors, cuts out each nameplate, and reads it with
Tesseract OCR (`tesseract.js`). The English/Korean/Traditional Chinese/Japanese
language data lives in `ocr-data/` so nothing is downloaded at runtime.
In-game chat uses the same green as guild names, so chat is skipped: lines
that start at the left screen edge, and stacks of 3+ name-colored rows in
the left 12% of the screen that line up on the left (chat lines indented by
a rank icon or channel tag, "🏆 STORM: eto? 22:33"). Fighting nameplates are
scattered, not a column like that. Previously only lines starting at the
left screen edge are skipped. A faded guild green (a soft capture, a short
green name inside a green skill effect) is caught by its hue too.

**Thai and Chinese games (loot lists).** A loot list from a game set to
Thai (`ocr-data/tha`, read with English) or Traditional Chinese
(`ocr-data/chi_tra`, read alone -- with English added, the item names came
back empty) is read too: when the English reader finds kill times but no
row it understands, `lib/lootOcr.js` reads the page again in that language
(Chinese first if the dates are year first). Dates: Thai is day first
(`03.11.2026` = 3 November), Chinese year first (`2026.11.03`). Item names
are saved under their English names, three ways: the names in
`lib/itemNamesThai.js` / `lib/itemNamesChinese.js`; the item's icon (the
same in every language, known from the English lists); and the trainer,
which remembers a Thai or Chinese name once a row with it is saved under an
English item. Boss names are in `FOREIGN_BOSS_NAMES` (`lib/bosses.js`) and
count wherever a boss name is read, including typed posts. Add both as they
turn up, spelled as the game shows them (Thai tone marks don't matter).
Player names aren't translated.

Japanese names (とらふ) get a fourth, Japanese-only reader (`ocr-data/jpn`);
voicing marks (゛゜, a pixel or two on small text) are ignored when matching
(とらぶ = とらふ). A name drawn in a darker party blue than the rest
(자본丶Sammyyy) is caught by a dim-blue fallback, which only accepts clear
matches and doesn't count toward the measured text size.

Chinese names (殺豬小隊ฅ金元寶ฅ, 鬱金香都沒妳的浴巾香) get a third, Chinese-only
reader on unclear nameplates -- paired with English, the Chinese reader
turns small Han text into Latin junk. Each reading of a small Han name gets
a few characters wrong, but different ones, so a member whose Han
characters are 75%+ covered by 2+ readings (and clearly more than anyone
else) is matched. Han/Hangul characters count double for the short-name
rules. Nameplates at the very top of a cropped screenshot, at the left
screen edge (a lone row, not stacked chat rows), number names whose digits
touch (一41一), and the duller name colors of small screenshots are found too.

Each reading is then matched against the IGNs on the Growth Rate page
(`lib/rosterMatch.js`), so small misreads are posted with the exact spelling
the site has (IicyFraith -> JuicyFruit). Guesses that aren't a clear match
are marked ⚠️ with what OCR actually read, and names not on the Growth Rate
list at all are marked ❓.

Each nameplate is read several ways (plain and thickened strokes, line and
word mode, Korean and Chinese readers), and the matching uses whichever
reading fits a Growth Rate name. Extra readings only count for close
matches, so they can't pull in a member who wasn't there. Text size is
measured from the screenshot itself, so cropped, phone and 4K screenshots
all work; JPEGs get a wider color tolerance.

OCR is not perfect: names partly covered by spell effects or another
nameplate, and some Korean/Chinese characters, can come out wrong. Those
are marked ⚠️ in the post so someone can check the spelling.

The screenshot reading itself (for 🔄 Rescan) is done on
this PC when the bot is running: the website hands the job over
(`lib/pcJobs.js`) and only reads it itself if the bot hasn't taken it within
~8 seconds (PC off). Vercel bills that reading as CPU time; here it's free.
On Rescan the website re-reads only names that aren't already a member's
exact name; the PC re-reads everything.
Readings are remembered per screenshot (`lib/ocrCache.js`, table
`ocr_cache`), so the same image is never read twice. `PC_OCR=off` on Vercel
turns the hand-over off; `OCR_CACHE=off` turns the cache off.

To test the reader on local screenshots without Discord:

```
npm run read-names -- path/to/screenshot.png
```

Set `ATTENDANCE_OCR_DEBUG=1` to also print every text line it found and how
each OCR reader read it.
