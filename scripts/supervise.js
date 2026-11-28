// Keeps the website or the bot running and up to date:
//   node scripts/supervise.js website     (scripts\run-website.bat)
//   node scripts/supervise.js bot         (scripts\run-bot.bat, discord-bot\start-bot.bat)
// Updates from GitHub before starting (scripts/update.js), restarts it if it
// stops, and every few minutes restarts it to take an update: one pushed to
// GitHub, or one already on disk (the other one updated it, or -- on a Git
// copy -- a new local commit). When this file or update.js itself changed,
// it exits so the .bat loop starts the new version of it.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { runUpdate, updateAvailable, currentVersion } = require('./update');

const ROOT = path.join(__dirname, '..');
const WHAT = process.argv[2];
const CHECK_EVERY_MS = Number(process.env.SUPERVISE_CHECK_MS) || 10 * 60 * 1000;
const RESTART_DELAY_MS = 10 * 1000;
const TARGETS = {
  website: { cwd: ROOT, args: ['--env-file-if-exists=.env', 'server.js'] },
  bot: { cwd: path.join(ROOT, 'discord-bot'), args: ['index.js'] },
};
if (!TARGETS[WHAT]) {
  console.error('usage: node scripts/supervise.js website|bot');
  process.exit(1);
}

const stamp = () => new Date().toLocaleString();
const log = (msg) => console.log(`[${stamp()}] ${msg}`);
const SELF_FILES = [__filename, path.join(__dirname, 'update.js')];
const readSelf = () => SELF_FILES.map((f) => fs.readFileSync(f, 'utf8')).join('\0');
const selfAtStart = readSelf();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(version) {
  return new Promise((resolve) => {
    log(`starting the ${WHAT} (${(version || 'unknown').slice(0, 7)})`);
    const child = spawn(process.execPath, TARGETS[WHAT].args, { cwd: TARGETS[WHAT].cwd, stdio: 'inherit' });
    let stopping = false;
    const timer = setInterval(async () => {
      try {
        const reason = currentVersion() !== version ? 'new code on disk' : (await updateAvailable()) ? 'update on GitHub' : null;
        if (!reason || stopping) return;
        stopping = true;
        log(`${reason} -- restarting the ${WHAT} to update`);
        child.kill();
      } catch (err) {
        log(`update check failed: ${err.message}`);
      }
    }, CHECK_EVERY_MS);
    child.on('exit', (code) => {
      clearInterval(timer);
      resolve(stopping ? 'update' : code);
    });
  });
}

(async () => {
  for (;;) {
    await runUpdate();
    if (readSelf() !== selfAtStart) {
      log('the updater itself changed -- restarting it');
      process.exit(0); // the .bat loop starts the new one
    }
    const why = await run(currentVersion());
    if (why !== 'update') {
      log(`the ${WHAT} stopped (code ${why}) -- restarting in ${RESTART_DELAY_MS / 1000} seconds`);
      await sleep(RESTART_DELAY_MS);
    }
  }
})();
