// Runs inside the bot's supervisor (scripts/supervise.js bot), so only on the
// host PC: once a minute it checks the public address and brings back what's
// dead -- the website's loop, or the tunnel's. Nothing watched those loops
// themselves: the bot could be up for days with the site showing "offline"
// until someone went to the PC. The tunnel repairs itself first
// (tunnel-watch.js); this waits long enough for that, except when the tunnel
// still runs code older than what's on disk (it can't update by itself).
//
// Off with PUBLIC_TUNNEL=off in .env. stop-all.bat stops this too.
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const FIXED_ADDRESS = 'https://nc-sovereign.pages.dev';
const CHECK_EVERY_MS = Number(process.env.GUARD_CHECK_MS) || 60 * 1000;
const WEBSITE_AFTER = 3; // failed checks in a row before a website that doesn't answer is restarted
const TUNNEL_AFTER = 8; // ...before the tunnel is
const OLD_TUNNEL_AFTER = 2; // ...when it runs old code
const REST_CHECKS = 10; // after a restart, this many checks before the next one

const powershell = (...args) => new Promise((resolve) => {
  execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'local-procs.ps1'), ...args],
    { windowsHide: true, timeout: 60000 }, (err, stdout) => resolve({ ok: !err, out: String(stdout || '').trim() }));
});

async function answers(base) {
  try {
    const res = await fetch(`${base}/login`, { signal: AbortSignal.timeout(20000) });
    const text = await res.text();
    return res.ok && !text.includes('Sovereign is offline') ? 'ok' : 'down';
  } catch {
    return 'unreachable';
  }
}

// When the tunnel's loop code last changed on disk, in ms.
const tunnelCodeTime = () => Math.max(...['tunnel.js', 'tunnel-watch.js'].map((f) => fs.statSync(path.join(__dirname, f)).mtimeMs));

function setting(name) {
  try {
    return new RegExp(`^${name}=["']?([^"'\\r\\n]*)`, 'm').exec(fs.readFileSync(path.join(ROOT, '.env'), 'utf8'))?.[1].trim();
  } catch {
    return undefined;
  }
}

function startHostGuard(log) {
  if (process.platform !== 'win32' || setting('PUBLIC_TUNNEL') === 'off') return;
  const local = `http://localhost:${setting('PORT') || 3001}`;
  let failed = 0, rest = 0;
  // Stops one part (its loop too), then start-hidden.vbs starts what's missing.
  const restart = async (part) => {
    const stopped = await powershell('-Stop', '-Only', part);
    log(`host guard: ${stopped.out || `could not stop the ${part}`} -- starting it again`);
    spawn('wscript', [path.join(__dirname, 'start-hidden.vbs')], { cwd: ROOT, detached: true, stdio: 'ignore' })
      .on('error', (err) => log(`host guard: could not start it: ${err.message}`)).unref();
    failed = 0;
    rest = REST_CHECKS;
  };
  const check = async () => {
    const site = await answers(FIXED_ADDRESS);
    // No answer at all from Cloudflare: this PC has no internet.
    if (site !== 'down') {
      failed = 0;
      if (site === 'ok') rest = 0;
      return;
    }
    if (rest > 0) return void rest--;
    failed++;
    const website = await answers(local);
    log(`host guard: ${FIXED_ADDRESS} shows offline (check ${failed}); the website here ${website === 'ok' ? 'works' : 'does not answer'}`);
    if (website !== 'ok') {
      if (failed >= WEBSITE_AFTER) await restart('website');
      return;
    }
    const since = Number((await powershell('-Started', 'tunnel')).out) || 0; // 0 = not running
    if (failed >= (since < tunnelCodeTime() ? OLD_TUNNEL_AFTER : TUNNEL_AFTER)) await restart('tunnel');
  };
  const loop = async () => {
    await check().catch((err) => log(`host guard: ${err.message}`));
    setTimeout(loop, CHECK_EVERY_MS);
  };
  setTimeout(loop, CHECK_EVERY_MS);
}

module.exports = { startHostGuard };
