// The bot's settings (DISCORD_TOKEN) live in discord-bot/.env, but the
// website posts to Discord too: the "IGN change approved" message and the
// /uniongr guild choices after a guild rename. Loaded before lib/ reads
// them; never overrides what the root .env already set.
try {
  process.loadEnvFile(require('path').join(__dirname, 'discord-bot', '.env'));
} catch (_) {
  // no bot on this PC: the website runs without Discord posts
}
const app = require('./lib/app');
const { ensureSchema } = require('./lib/db');

// 3001 locally: Capital Records uses 3000 on the same PC.
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Sovereign running at http://localhost:${PORT}`);
  // The database setup is many queries the first time (the database is in
  // US East): run it now instead of making the first visitor wait for it.
  const started = Date.now();
  ensureSchema()
    .then(() => console.log(`Database ready (${((Date.now() - started) / 1000).toFixed(1)}s).`))
    .catch((err) => console.error('Database setup failed:', err.message));
  // IGN change messages Discord never got (admin DMs for pending requests,
  // approved / not approved posts): sent now, and again every few minutes
  // in case Discord or the token was down.
  const announce = async () => {
    await app.notifyMissedIgnRequests()
      .then((n) => n && console.log(`DMed the admins about ${n} IGN change request(s).`))
      .catch((err) => console.error('IGN change admin DMs failed:', err.message));
    await app.announceMissedIgnDecisions()
      .then((n) => n && console.log(`Announced ${n} IGN change decision(s) in Discord.`))
      .catch((err) => console.error('IGN change announcements failed:', err.message));
    await app.refreshQueuedPosts()
      .then((n) => n && console.log(`Updated the loot on ${n} Discord post(s).`))
      .catch((err) => console.error('Discord post updates failed:', err.message));
    // Growth Rate thumbnails not made yet (lib/thumbs.js).
    await app.warmGrowthThumbs()
      .then((n) => n && console.log(`Made ${n} Growth Rate thumbnail(s).`))
      .catch((err) => console.error('Growth Rate thumbnails failed:', err.message));
  };
  announce();
  setInterval(announce, 5 * 60 * 1000);
});
