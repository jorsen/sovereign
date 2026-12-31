// Keeps the website or the bot running and up to date:
//   node scripts/supervise.js website     (scripts\run-website.bat)
//   node scripts/supervise.js bot         (scripts\run-bot.bat, discord-bot\start-bot.bat)
// Updates from GitHub before starting (scripts/update.js), restarts it if it
// stops, and every few minutes takes an update: one pushed to GitHub, or one
// already on disk (the other one updated it, or -- on a Git copy -- a new
// local commit). It keeps running while the update downloads and restarts
// only once the new code is really here: it used to stop first, and an
// update that kept failing took the website down every 10 minutes. When this file or update.js itself changed,
// it exits so the .bat loop starts the new version of it.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { runUpdate, updateAvailable, currentVersion } = require('./update');
const { startHostGuard } = require('./host-guard');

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
const SELF_FILES = [__filename, path.join(__dirname, 'update.js'), path.join(__dirname, 'host-guard.js')];
const readSelf = () => SELF_FILES.map((f) => fs.readFileSync(f, 'utf8')).join('\0');
const selfAtStart = readSelf();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(version) {
  return new Promise((resolve) => {
    log(`starting the ${WHAT} (${(version || 'unknown').slice(0, 7)})`);
    const child = spawn(process.execPath, TARGETS[WHAT].args, { cwd: TARGETS[WHAT].cwd, stdio: 'inherit' });
    let stopping = false, checking = false, finished = false;
    const gone = new Promise((r) => child.once('exit', r));
    const stop = () => {
      stopping = true;
      child.kill();
      return gone;
    };
    const finish = (why) => {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      resolve(why);
    };
    const timer = setInterval(async () => {
      try {
        if (checking || stopping) return;
        checking = true;
        if (currentVersion() === version) {
          if (!(await updateAvailable())) return;
          log('update on GitHub -- downloading it');
          // Packages can't be replaced while they're in use: stop first then.
          await runUpdate({ beforeInstall: stop });
          if (currentVersion() === version && !stopping) return log(`the update did not go in -- the ${WHAT} keeps running, trying again later`);
        }
        log(`new code -- restarting the ${WHAT}`);
        await stop();
      } catch (err) {
        log(`update check failed: ${err.message}`);
      } finally {
        checking = false;
        if (stopping) finish('update');
      }
    }, CHECK_EVERY_MS);
    // (Stopped for an update: the check above goes on when it's all in.)
    child.on('exit', (code) => { if (!stopping) finish(code); });
  });
}

// The bot runs on the host PC only: there it also keeps the site reachable.
if (WHAT === 'bot') startHostGuard(log);

(async () => {
  for (let updated = false; ;) {
    if (!updated) await runUpdate();
    if (readSelf() !== selfAtStart) {
      log('the updater itself changed -- restarting it');
      process.exit(0); // the .bat loop starts the new one
    }
    const why = await run(currentVersion());
    updated = why === 'update';
    if (!updated) {
      log(`the ${WHAT} stopped (code ${why}) -- restarting in ${RESTART_DELAY_MS / 1000} seconds`);
      await sleep(RESTART_DELAY_MS);
    }
  }
})();
