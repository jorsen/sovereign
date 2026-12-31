// Brings this copy of Sovereign up to date with GitHub (main), so every PC
// gets what's pushed without anyone doing anything there. Run before the
// website and the bot start (scripts\run-website.bat, discord-bot\start-bot.bat);
// they also check every few minutes and restart themselves to update
// (updateAvailable below).
//
//  - A Git copy (the admin's PC): git pull --ff-only.
//  - A SovereignSetup.exe copy (no Git): downloads the new code from GitHub
//    and copies it in, keeping this PC's settings (.env files), packages,
//    logs and Node. The version installed is kept in .version.
// Packages are reinstalled only when package.json / package-lock.json change.
// Never fails the start: on any problem it says so and the current code runs.
//   node scripts/update.js
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const REPO = 'jorsen/sovereign';
const VERSION_FILE = path.join(ROOT, '.version');
const LOCK_FILE = path.join(ROOT, '.update-lock');
// Never touched by an update (relative paths, forward slashes).
const KEEP = new Set(['.env', 'discord-bot/.env', 'node_modules', 'discord-bot/node_modules', 'logs', 'node', '.git', '.version', '.update-lock']);
const PACKAGE_DIRS = ['', 'discord-bot'];

const isGitCopy = () => fs.existsSync(path.join(ROOT, '.git'));
const log = (msg) => console.log(`[update] ${msg}`);

async function latestSha() {
  const res = await fetch(`https://api.github.com/repos/${REPO}/commits/main`, {
    headers: { Accept: 'application/vnd.github.sha', 'User-Agent': 'sovereign-updater' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return (await res.text()).trim();
}

const installedSha = () => (fs.existsSync(VERSION_FILE) ? fs.readFileSync(VERSION_FILE, 'utf8').trim() : '');
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** The code version this copy has on disk right now. */
function currentVersion() {
  if (!isGitCopy()) return installedSha();
  try {
    return git('rev-parse', 'HEAD');
  } catch {
    return '';
  }
}

/** True when GitHub has code this copy doesn't have yet. */
async function updateAvailable() {
  if (isGitCopy()) {
    // Only commits this copy lacks -- not local commits that aren't pushed yet.
    git('fetch', '-q', 'origin', 'main');
    return Number(git('rev-list', '--count', 'HEAD..origin/main')) > 0;
  }
  return (await latestSha()) !== installedSha();
}

function hashFiles(dir) {
  const h = crypto.createHash('sha256');
  for (const f of ['package.json', 'package-lock.json']) {
    const p = path.join(ROOT, dir, f);
    if (fs.existsSync(p)) h.update(fs.readFileSync(p));
  }
  return h.digest('hex');
}

function npmInstall(dir) {
  log(`installing packages${dir ? ` in ${dir}` : ''}...`);
  execSync('npm install --omit=dev --no-audit --no-fund', { cwd: path.join(ROOT, dir), stdio: 'inherit' });
}

// Copies src over dst, writing only files whose bytes differ (a running .bat
// file must not be rewritten needlessly). Returns how many files changed.
function copyTree(src, dst, rel = '') {
  let changed = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const r = rel ? `${rel}/${entry.name}` : entry.name;
    if (KEEP.has(r)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(d, { recursive: true });
      changed += copyTree(s, d, r);
    } else {
      const data = fs.readFileSync(s);
      if (fs.existsSync(d) && fs.readFileSync(d).equals(data)) continue;
      fs.writeFileSync(d, data);
      changed++;
    }
  }
  return changed;
}

async function updateFromZip(beforeInstall) {
  const latest = await latestSha();
  if (latest === installedSha()) return log(`up to date (${latest.slice(0, 7)}).`);
  log(`downloading ${latest.slice(0, 7)}...`);
  const res = await fetch(`https://codeload.github.com/${REPO}/zip/${latest}`, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-update-'));
  try {
    const zip = path.join(tmp, 'code.zip');
    fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
    const out = path.join(tmp, 'x');
    fs.mkdirSync(out);
    // Windows 10+ has its own tar, which reads .zip (named exactly: Git's tar can't).
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    execFileSync(tar, ['-xf', zip, '-C', out]);
    const [top] = fs.readdirSync(out);
    const before = PACKAGE_DIRS.map(hashFiles);
    const changed = copyTree(path.join(out, top), ROOT);
    await installChanged(before, beforeInstall);
    fs.writeFileSync(VERSION_FILE, `${latest}\n`);
    log(`updated to ${latest.slice(0, 7)} (${changed} file(s) changed).`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Reinstalls the packages of each folder whose package files changed.
// beforeInstall: called first, when there's anything to install (supervise.js
// stops the website or bot: Windows locks packages in use).
async function installChanged(before, beforeInstall) {
  const dirs = PACKAGE_DIRS.filter((dir, i) => hashFiles(dir) !== before[i] || !fs.existsSync(path.join(ROOT, dir, 'node_modules')));
  if (dirs.length) await beforeInstall?.();
  dirs.forEach(npmInstall);
}

async function updateFromGit(beforeInstall) {
  const before = PACKAGE_DIRS.map(hashFiles);
  try {
    execFileSync('git', ['pull', '--ff-only'], { cwd: ROOT, stdio: 'inherit' });
  } catch {
    return log('git pull failed (no internet, or local changes) -- running the code already here.');
  }
  await installChanged(before, beforeInstall);
}

// The website and the bot can start at the same moment: one updates at a time.
async function withLock(fn) {
  for (let tries = 0; ; tries++) {
    try {
      fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: 'wx' });
      break;
    } catch {
      const age = Date.now() - fs.statSync(LOCK_FILE, { throwIfNoEntry: false })?.mtimeMs;
      if (age > 10 * 60 * 1000) fs.rmSync(LOCK_FILE, { force: true }); // left by a crash
      else if (tries > 120) return log('another update is still running -- skipping.');
      else await new Promise((r) => setTimeout(r, 2000));
    }
  }
  try {
    await fn();
  } finally {
    fs.rmSync(LOCK_FILE, { force: true });
  }
}

/** Updates now; never throws (the current code keeps running on failure). */
const runUpdate = ({ beforeInstall } = {}) => withLock(() => (isGitCopy() ? updateFromGit(beforeInstall) : updateFromZip(beforeInstall)))
  .catch((err) => log(`could not update (${err.message}) -- running the code already here.`));

module.exports = { runUpdate, updateAvailable, currentVersion };

if (require.main === module) runUpdate();
