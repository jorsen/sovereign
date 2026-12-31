require('dotenv').config();
const { Client, GatewayIntentBits, Partials, ActivityType } = require('discord.js');
const { GROWTH_GUIDE, GROWTH_GUIDE_TITLE } = require('./growthGuide');

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const CHANNEL_ID = process.env.DISCORD_CHANNEL_ID || '1547642467728236706';
const API_BASE = (process.env.SOVEREIGN_API_BASE || '').replace(/\/+$/, '');
const BOT_SECRET = process.env.GROWTH_BOT_SECRET;

if (!DISCORD_TOKEN || !API_BASE || !BOT_SECRET) {
  console.error('DISCORD_TOKEN, SOVEREIGN_API_BASE, and GROWTH_BOT_SECRET are all required (see .env.example).');
  process.exit(1);
}

// Boss-attendance channel: members post their screenshots there with the
// boss name ("Kafka", "ducas 88/96") and the app reads the names and starts
// an attendee thread on that post.
// Several channels (e.g. a test channel) can be listed, comma-separated. Set
// the same ATTENDANCE_CHANNEL_ID on the website (Vercel) so Sync reads them too.
const ATTENDANCE_CHANNEL_IDS = (process.env.ATTENDANCE_CHANNEL_ID || '1573000319837806622').split(',').map((id) => id.trim()).filter(Boolean);

// MessageContent (privileged -- enable "Message Content Intent" under Bot in
// the Developer Portal) is needed to see the text and screenshots of the
// attendance posts; /uniongr itself doesn't need it.
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  partials: [Partials.Message, Partials.Channel],
});

// Boss-name posts in the attendance channel ("Ducas" + screenshots) are
// read right here on this PC, with the app's own reading code (../lib) and
// database (DATABASE_URL from the app's root .env): the bot replies with a
// Review, and Save / Cancel on it are answered by the website. Posts made
// while this PC was off are caught up when the bot starts (and by the
// website's "Sync from Discord" button). If the app's code can't be loaded
// here, the post is handed to the website to read instead.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') }); // DATABASE_URL; doesn't override this folder's .env
let attendance = null;
try {
  if (!process.env.DATABASE_URL && !process.env.POSTGRES_URL) throw new Error('DATABASE_URL is not set (put it in the root .env)');
  attendance = require('../lib/discordInteractions');
} catch (err) {
  console.error('Attendance posts will be read by the website, not this PC:', err.message);
}
// One post at a time: reading is heavy, and posts arrive in bursts.
let attendanceQueue = Promise.resolve();
let attendanceWaiting = 0; // posts queued behind the one being read
const queueAttendance = (job) => {
  attendanceWaiting++;
  showStatus();
  return (attendanceQueue = attendanceQueue
    .then(() => { attendanceWaiting--; return job(); })
    .catch((err) => console.error('Attendance reading failed:', err))
    .finally(() => { if (!attendanceWaiting) showStatus(null); }));
};

// Status line: what the bot is doing, as its own status under its name in
// Discord's member list ("⏳ Reading Ducas · screenshot 2 of 4 · 50%" /
// "🟢 Ready -- waiting for boss posts") and as a line in this window per
// step. Discord takes a status change every few seconds at most, so it's
// sent at most every 4 s (the latest one always lands).
let statusTimer = null, statusPending = null, statusLast = 0;
function statusText(step) {
  const queue = attendanceWaiting ? ` · ${attendanceWaiting} waiting` : '';
  if (!step) return attendanceWaiting ? `⏳ ${attendanceWaiting} boss post${attendanceWaiting === 1 ? '' : 's'} to read` : '🟢 Ready -- waiting for boss posts';
  return `⏳ Reading ${step.boss} · ${step.label} · ${Math.round(step.fraction * 100)}%${queue}`;
}
function showStatus(step = statusPending?.step ?? null) {
  statusPending = { step };
  const send = () => {
    statusTimer = null;
    statusLast = Date.now();
    const text = statusText(statusPending.step);
    client.user?.setPresence({ activities: [{ name: 'status', type: ActivityType.Custom, state: text.slice(0, 128) }], status: statusPending.step || attendanceWaiting ? 'dnd' : 'online' });
  };
  if (!statusTimer) statusTimer = setTimeout(send, Math.max(0, 4000 - (Date.now() - statusLast)));
}
// Progress from the reading code: one line in this window per step, and
// the status above.
function onReadingStatus(boss, label, fraction) {
  if (label) console.log(`   ⏳ ${boss.boss} · ${label} (${Math.round(fraction * 100)}%)`);
  showStatus(label ? { boss: boss.boss, label, fraction } : null);
}

async function forwardAttendancePost(message) {
  // A forwarded message carries the original inside it (its text and
  // screenshots); the forward itself is usually empty. Both count.
  const parts = [message, ...(message.messageSnapshots?.values() || [])];
  const imageUrls = parts.flatMap((m) => [...(m.attachments?.values() || [])]).filter((a) => (a.contentType || '').startsWith('image/')).map((a) => a.url);
  const content = parts.map((m) => m.content || '').filter(Boolean).join('\n');
  // Screenshots attached, or linked in the text (Discord image or message links).
  const linksShots = /discord(?:app)?\.(?:com|net)\/(?:attachments|channels)\//.test(content);
  if ((!imageUrls.length && !linksShots) || message.hasThread) return;
  const post = {
    channelId: message.channelId,
    messageId: message.id,
    content,
    imageUrls: imageUrls.slice(0, 10),
    authorId: message.author.id,
    authorName: message.member?.displayName || message.author.globalName || message.author.username,
  };
  if (attendance) {
    console.log(`attendance post ${message.id} from ${post.authorName}${parts.length > 1 ? ' (forwarded)' : ''}: "${content.replace(/\s+/g, ' ')}", ${post.imageUrls.length} screenshot(s) -- reading…`);
    return queueAttendance(async () => {
      const started = Date.now();
      const outcome = await attendance.reviewAttendancePost({ ...post, onStatus: onReadingStatus });
      console.log(`attendance post ${message.id}: ${outcome} (${Math.round((Date.now() - started) / 1000)}s)`);
    });
  }
  const res = await fetch(`${API_BASE}/api/attendance/bot/scan-message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-bot-secret': BOT_SECRET },
    body: JSON.stringify(post),
  });
  if (!res.ok) console.error('Attendance scan request failed:', res.status, await res.text().catch(() => ''));
}

// On start: read this month's boss posts that came in while the PC was off
// (and last month's, in the first days of a month).
function catchUpAttendance() {
  if (!attendance) return;
  const now = new Date();
  const ym = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  const months = [ym(now)];
  if (now.getDate() <= 3) months.unshift(ym(new Date(now.getFullYear(), now.getMonth() - 1, 1)));
  for (const month of months) {
    queueAttendance(async () => {
      const r = await attendance.syncAttendanceFromDiscord({ month, budgetMs: Infinity, onStatus: onReadingStatus });
      console.log(`Attendance catch-up ${month}: ${r.read} post(s) read`);
    });
  }
}

// Buttons, forms and /uniongr: answered right here with the website's own
// code (lib/discordInteractions.js, answerInteraction), so Vercel isn't
// needed. Discord sends interactions over this gateway connection only while
// the app has NO "Interactions Endpoint URL" -- switch with
// `node interactions-endpoint.js pc` (this PC answers) or `... vercel`.
// /uniongr saves through the website running on this PC (install.bat).
// Links in Discord use the public address; saving goes to LOCAL_SITE.
const SITE_URL = (process.env.SITE_URL || 'https://nc-sovereign.pages.dev').replace(/\/+$/, '');
const LOCAL_SITE = `http://localhost:${process.env.PORT || 3001}`;
client.on('raw', async (packet) => {
  if (packet.t !== 'INTERACTION_CREATE' || !attendance) return;
  const interaction = packet.d;
  const what = interaction.data?.custom_id || interaction.data?.name || `interaction type ${interaction.type}`;
  let answered = false;
  const send = async (body) => {
    if (answered) return;
    answered = true;
    const res = await fetch(`https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) console.error(`interaction reply refused (${res.status}): ${await res.text()}`);
    else console.log(`[${new Date().toLocaleString()}] answered ${what}`);
  };
  // Stands in for the website's Express response.
  const res = {
    json: (body) => { send(body).catch((err) => console.error('interaction reply failed:', err)); return res; },
    status: () => res,
    end: () => res,
  };
  try {
    await attendance.answerInteraction(interaction, res, { siteBaseUrl: SITE_URL, apiBase: LOCAL_SITE });
  } catch (err) {
    console.error(`interaction ${what} failed:`, err);
    await send({ type: 4, data: { flags: 64, content: 'Something went wrong -- please try again.' } }).catch(() => {});
  }
});

// The growth-rate channel only takes submissions through the /uniongr slash
// command -- interactions never fire messageCreate, so any message we see
// here is someone typing plain chat (or typing "/uniongr" as text instead of
// picking the command). Reply with the full guide so they know what to do,
// remove that reply after a couple of minutes, and keep the guide as the
// newest message in the channel. Their own message is left alone.
const GUIDE_REPLY_TTL_MS = 2 * 60 * 1000;
let restickTimer = null;

// Same as restickGrowthGuide in lib/discordInteractions.js: drop the bot's
// previous bottom copy of the guide (never the pinned one) and post it again.
// Debounced so a burst of chat only re-posts it once.
function scheduleRestick(channel) {
  clearTimeout(restickTimer);
  restickTimer = setTimeout(async () => {
    try {
      const recent = await channel.messages.fetch({ limit: 50 });
      const oldCopies = recent.filter((m) => m.author.id === client.user.id && !m.pinned && !m.reference && m.embeds[0]?.title === GROWTH_GUIDE_TITLE);
      for (const m of oldCopies.values()) await m.delete().catch(() => {});
      await channel.send(GROWTH_GUIDE);
    } catch (err) {
      console.error('Failed to re-post the growth guide:', err);
    }
  }, 10 * 1000);
}

// 🔄 Rescan is answered by the website, which hands the
// reading to this PC (lib/pcJobs.js) -- free here, billed CPU time there.
// The bot hears of a job through Discord: a Rescan post whose button just
// turned "Rescanning…". It claims the job; one not claimed within a
// few seconds (PC off) is read by the website instead.
const pcJobs = attendance ? require('../lib/pcJobs') : null;
const jobsInHand = new Set(); // being claimed or read here: don't claim again
function takePcJob(id) {
  if (jobsInHand.has(id)) return;
  jobsInHand.add(id);
  pcJobs.claimForPc(id)
    .then((job) => {
      if (!job) return jobsInHand.delete(id);
      const what = { boss: 'Rescan' };
      console.log(`${what.boss} ${id}: handed over by the website -- reading…`);
      return queueAttendance(async () => {
        const started = Date.now();
        onReadingStatus(what, 'reading the screenshots', 0.1);
        try {
          await attendance.runPcJob(job.kind, job.payload);
          console.log(`${what.boss} ${id}: done (${Math.round((Date.now() - started) / 1000)}s)`);
        } finally {
          await pcJobs.finishJob(id);
          jobsInHand.delete(id);
          onReadingStatus(what, null, 0);
        }
      });
    })
    .catch((err) => {
      jobsInHand.delete(id);
      console.error(`Could not take job ${id} (the website will read it):`, err.message);
    });
}
client.on('raw', (packet) => {
  const d = packet.d;
  if (!pcJobs || !client.user || d?.author?.id !== client.user.id) return;
  if (packet.t === 'MESSAGE_UPDATE') {
    const rescan = (d.components || []).flatMap((row) => row.components || []).find((c) => c.custom_id === attendance.RESCAN_BUTTON_ID);
    if (rescan?.disabled) takePcJob(pcJobs.rescanJobId(d.id));
  }
});

client.on('messageCreate', async (message) => {
  if (message.author.bot) return;
  if (ATTENDANCE_CHANNEL_IDS.includes(message.channelId)) {
    await forwardAttendancePost(message).catch((err) => console.error('Failed to forward an attendance post:', err));
    return;
  }
  if (message.channelId !== CHANNEL_ID) return;
  const reply = await message
    .reply({ content: `${message.author} please use the **/uniongr** command here — type \`/uniongr\` and pick it from the list. How it works:`, ...GROWTH_GUIDE })
    .catch((err) => {
      console.error('Failed to reply with the guide:', err);
      return null;
    });
  if (reply) setTimeout(() => reply.delete().catch(() => {}), GUIDE_REPLY_TTL_MS);
  scheduleRestick(message.channel);
});

// Deleting the bot's own /uniongr confirmation post removes the growth-rate
// entry too, rather than leaving an orphaned submission with no way to
// trace it back.
client.on('messageDelete', async (message) => {
  if (message.channelId !== CHANNEL_ID) return;
  if (!attendance) return;
  try {
    const { sql } = require('../lib/db');
    await sql`DELETE FROM growth_submissions WHERE discord_message_id = ${message.id}`;
  } catch (err) {
    console.error('Failed to remove a deleted submission:', err);
  }
});

// Tells the website this PC is reading the attendance posts, so its
// every-minute watch (lib/discordInteractions.js, watchAttendanceChannel)
// leaves them alone. Stops when the PC does -- then the website takes over.
function startHeartbeat() {
  if (!attendance) return;
  const beat = () => attendance.pcHeartbeat().catch((err) => console.error('heartbeat failed:', err.message));
  beat();
  setInterval(beat, 60 * 1000);
}

client.once('clientReady', () => {
  startHeartbeat();
  console.log(`Logged in as ${client.user.tag} — watching channels ${CHANNEL_ID} (growth rate) and ${ATTENDANCE_CHANNEL_IDS.join(', ')} (attendance)`);
  console.log(attendance ? 'Attendance posts are read on this PC.' : 'Attendance posts are handed to the website.');
  showStatus(null);
  catchUpAttendance();
  // Reviews still waiting for Save, posted before this update: read again.
  if (attendance) queueAttendance(async () => {
    const r = await attendance.refreshOpenReviews({ onStatus: onReadingStatus });
    console.log(`Open Reviews: ${r.open} checked, ${r.corrected} corrected`);
  });
});

client.login(DISCORD_TOKEN);
