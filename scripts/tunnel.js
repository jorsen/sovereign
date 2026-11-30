// Gives the local website a public HTTPS address with a free Cloudflare
// quick tunnel (no account): https://<random-words>.trycloudflare.com. Only
// the bot PC runs it (the one whose discord-bot\.env has a token), started
// hidden by scripts\start-hidden.vbs (scripts\run-tunnel.bat), logging to
// logs\tunnel.log.
//
// The tunnel's address changes whenever it restarts, so each new one is
// saved for the fixed address https://nc-sovereign.pages.dev (cloudflare/,
// set up by scripts/setup-domain.js), which forwards every visit to it.
//   logs\public-url.txt      the tunnel's own link
//   logs\public-address.txt  the address to tell people
//
// PUBLIC_TUNNEL=off in .env turns it off on a PC.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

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

// The KV store id in cloudflare/wrangler.toml; null until setup-domain.js ran.
function fixedAddressId() {
  try {
    return /id = "([0-9a-f]{32})"/.exec(fs.readFileSync(path.join(ROOT, 'cloudflare', 'wrangler.toml'), 'utf8'))?.[1] || null;
  } catch {
    return null;
  }
}

// Saves the new tunnel link where nc-sovereign.pages.dev looks for it, with
// the Cloudflare login wrangler keeps on this PC.
function publishToFixedAddress(url) {
  const id = fixedAddressId();
  if (!id) return;
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `npx -y wrangler@4 kv key put url ${url} --namespace-id ${id} --remote`], {
    cwd: path.join(ROOT, 'cloudflare'), windowsHide: true,
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child.on('exit', (code) => {
    log(code === 0 ? `${FIXED_ADDRESS} now points here.` : `Could not update ${FIXED_ADDRESS} (run node scripts/setup-domain.js on this PC): ${out.trim().split('\n').slice(-2).join(' ')}`);
  });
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
      log(`PUBLIC LINK: ${m[0]}`);
      publishToFixedAddress(m[0]);
      fs.writeFileSync(SHOW_FILE, `${fixedAddressId() ? FIXED_ADDRESS : m[0]}\n`);
    }
  };
  child.stdout.on('data', onOutput);
  child.stderr.on('data', onOutput);
  child.on('exit', (code) => {
    log(`The tunnel stopped (code ${code}).`);
    try { fs.unlinkSync(URL_FILE); } catch { /* already gone */ }
    // The fixed address stays valid (it shows an "offline" page meanwhile);
    // a bare tunnel link is gone for good.
    if (!fixedAddressId()) try { fs.unlinkSync(SHOW_FILE); } catch { /* already gone */ }
    process.exit(1); // run-tunnel.bat starts it again
  });
  const stop = () => { child.kill(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
})().catch((err) => {
  log(`Tunnel failed: ${err.message}`);
  process.exit(1);
});
