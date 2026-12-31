// Gives the local website a public HTTPS address with a free Cloudflare
// quick tunnel (no account): https://<random-words>.trycloudflare.com. Only
// the host PC runs it (the one whose discord-bot\.env has a token), started
// hidden by scripts\start-hidden.vbs (scripts\run-tunnel.bat), logging to
// logs\tunnel.log.
//
// The tunnel's address changes whenever it restarts, so each new one is
// sent to the fixed address https://nc-sovereign.pages.dev (cloudflare/),
// which forwards every visit to it. It's saved with the bot token as proof
// (POST /__sovereign/tunnel) -- no Cloudflare login needed on this PC.
//   logs\public-url.txt      the tunnel's own link
//   logs\public-address.txt  the address to tell people
//
// Once a minute the fixed address is checked from outside; if it shows
// "offline" while this PC's website is on, the link is sent again, and if
// the link itself is dead the tunnel is restarted (tunnel-watch.js).
//
// PUBLIC_TUNNEL=off in .env turns it off on a PC.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { parseEnv, readEnvFile, BOT_ENV_FILE } = require('./env-secret');
const { createWatch } = require('./tunnel-watch');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'tools', 'cloudflared.exe');
const URL_FILE = path.join(ROOT, 'logs', 'public-url.txt');
const SHOW_FILE = path.join(ROOT, 'logs', 'public-address.txt');
const DOWNLOAD = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';
const LOCAL = `http://localhost:${process.env.PORT || 3001}`;
const FIXED_ADDRESS = 'https://nc-sovereign.pages.dev';
const CHECK_EVERY_MS = Number(process.env.TUNNEL_CHECK_MS) || 60 * 1000;
const NO_LINK_MS = 3 * 60 * 1000; // cloudflared running this long without a link: start over
const log = (msg) => console.log(`[${new Date().toLocaleString()}] ${msg}`);

async function ensureCloudflared() {
  if (fs.existsSync(EXE)) return;
  log('Downloading cloudflared (Cloudflare\'s tunnel program, ~55 MB)...');
  fs.mkdirSync(path.dirname(EXE), { recursive: true });
  const res = await fetch(DOWNLOAD);
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  fs.writeFileSync(`${EXE}.part`, Buffer.from(await res.arrayBuffer()));
  fs.renameSync(`${EXE}.part`, EXE);
}

// Sends the new tunnel link to nc-sovereign.pages.dev, proven with the bot
// token (cloudflare/functions/[[path]].js checks it with Discord). Retries
// for a few minutes (the network can take a moment after a restart); after
// that the once-a-minute check sends it again.
async function publishToFixedAddress(url, tries = 10) {
  const token = parseEnv(readEnvFile(BOT_ENV_FILE)).DISCORD_TOKEN;
  if (!token) return log(`No bot token on this PC -- ${FIXED_ADDRESS} not updated.`);
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(`${FIXED_ADDRESS}/__sovereign/tunnel`, {
        method: 'POST',
        headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
        signal: AbortSignal.timeout(20000),
      });
      if (res.ok) return log(`${FIXED_ADDRESS} now points here.`);
      const why = await res.text();
      // Only a token Discord really refuses is final: a Discord hiccup comes
      // back as 401 too, with its own status in the text ("(429)", "(503)").
      if (res.status === 403 || (res.status === 401 && !/\((?:429|5\d\d)\)/.test(why))) return log(`Could not update ${FIXED_ADDRESS}: ${why}`);
      log(`Could not update ${FIXED_ADDRESS} yet (${res.status}: ${why}) -- retrying.`);
    } catch (err) {
      log(`Could not update ${FIXED_ADDRESS} yet (${err.message}) -- retrying.`);
    }
    if (attempt < tries) await new Promise((r) => setTimeout(r, 30000));
  }
}

// The website's login page through one address: 'ok', 'down' (something
// answered, but not our website) or 'unreachable' (no answer at all). That
// page needs no database, so database trouble doesn't look like a dead link.
async function probe(base) {
  try {
    const res = await fetch(`${base}/login`, { signal: AbortSignal.timeout(20000), headers: { 'cache-control': 'no-cache' } });
    const text = await res.text();
    return res.ok && !text.includes('Sovereign is offline') ? 'ok' : 'down';
  } catch {
    return 'unreachable';
  }
}

(async () => {
  if (process.env.PUBLIC_TUNNEL === 'off') {
    log('Public link is off (PUBLIC_TUNNEL=off).');
    return setInterval(() => {}, 1 << 30); // stay idle; the loop would just restart it
  }
  await ensureCloudflared();
  fs.mkdirSync(path.dirname(URL_FILE), { recursive: true });
  log(`Starting the tunnel to ${LOCAL}...`);
  const child = spawn(EXE, ['tunnel', '--no-autoupdate', '--url', LOCAL], { cwd: ROOT, windowsHide: true });
  let found = false;
  let link = null;
  let publishing = false;
  const publish = async (tries) => {
    if (publishing) return;
    publishing = true;
    try { await publishToFixedAddress(link, tries); } finally { publishing = false; }
  };
  const check = createWatch({
    fixed: () => probe(FIXED_ADDRESS),
    local: async () => (await probe(LOCAL)) === 'ok',
    direct: async () => (await probe(link)) === 'ok',
    publish: () => publish(1),
    restart: () => child.kill(), // its 'exit' below ends this; run-tunnel.bat starts it again
    log,
  });
  const started = Date.now();
  const watch = async () => {
    try {
      if (link) await check();
      else if (Date.now() - started > NO_LINK_MS) {
        log('No tunnel link after 3 minutes -- starting over.');
        child.kill();
      }
    } catch (err) {
      log(`Public address check failed: ${err.message}`);
    }
    setTimeout(watch, CHECK_EVERY_MS);
  };
  setTimeout(watch, CHECK_EVERY_MS);
  const onOutput = (chunk) => {
    const text = chunk.toString();
    process.stdout.write(text.replace(/^/gm, '  '));
    const m = !found && /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text);
    if (m) {
      found = true;
      fs.writeFileSync(URL_FILE, `${m[0]}\n`);
      fs.writeFileSync(SHOW_FILE, `${FIXED_ADDRESS}\n`);
      log(`PUBLIC LINK: ${m[0]}`);
      link = m[0];
      publish();
    }
  };
  child.stdout.on('data', onOutput);
  child.stderr.on('data', onOutput);
  child.on('error', (err) => {
    log(`cloudflared could not start: ${err.message}`);
    process.exit(1);
  });
  child.on('exit', (code) => {
    log(`The tunnel stopped (code ${code}).`);
    try { fs.unlinkSync(URL_FILE); } catch { /* already gone */ }
    // The fixed address stays valid (it shows an "offline" page meanwhile).
    process.exit(1); // run-tunnel.bat starts it again
  });
  const stop = () => { child.kill(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
})().catch((err) => {
  log(`Tunnel failed: ${err.message}`);
  process.exit(1);
});
