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
// PUBLIC_TUNNEL=off in .env turns it off on a PC.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { parseEnv, readEnvFile, BOT_ENV_FILE } = require('./env-secret');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'tools', 'cloudflared.exe');
const URL_FILE = path.join(ROOT, 'logs', 'public-url.txt');
const SHOW_FILE = path.join(ROOT, 'logs', 'public-address.txt');
const DOWNLOAD = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';
const LOCAL = `http://localhost:${process.env.PORT || 3001}`;
const FIXED_ADDRESS = 'https://nc-sovereign.pages.dev';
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
// for a few minutes (the network can take a moment after a restart).
async function publishToFixedAddress(url) {
  const token = parseEnv(readEnvFile(BOT_ENV_FILE)).DISCORD_TOKEN;
  if (!token) return log(`No bot token on this PC -- ${FIXED_ADDRESS} not updated.`);
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      const res = await fetch(`${FIXED_ADDRESS}/__sovereign/tunnel`, {
        method: 'POST',
        headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
        signal: AbortSignal.timeout(20000),
      });
      if (res.ok) return log(`${FIXED_ADDRESS} now points here.`);
      const why = await res.text();
      if (res.status === 401 || res.status === 403) return log(`Could not update ${FIXED_ADDRESS}: ${why}`);
      log(`Could not update ${FIXED_ADDRESS} yet (${res.status}: ${why}) -- retrying.`);
    } catch (err) {
      log(`Could not update ${FIXED_ADDRESS} yet (${err.message}) -- retrying.`);
    }
    await new Promise((r) => setTimeout(r, 30000));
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
  const onOutput = (chunk) => {
    const text = chunk.toString();
    process.stdout.write(text.replace(/^/gm, '  '));
    const m = !found && /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text);
    if (m) {
      found = true;
      fs.writeFileSync(URL_FILE, `${m[0]}\n`);
      fs.writeFileSync(SHOW_FILE, `${FIXED_ADDRESS}\n`);
      log(`PUBLIC LINK: ${m[0]}`);
      publishToFixedAddress(m[0]);
    }
  };
  child.stdout.on('data', onOutput);
  child.stderr.on('data', onOutput);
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
