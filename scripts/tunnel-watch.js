// Decides, once a minute, whether the public address needs repairing while
// this PC and its website are on (scripts/tunnel.js runs it). cloudflared can
// keep running with its link dead, and the fixed address can point at an old
// link -- or at another host PC that was switched off -- and the visitors saw
// "Sovereign is offline" until someone restarted the host.
//
// What visitors see is what counts: the fixed address is checked first, and
// while it answers nothing is touched.
const REPUBLISH_AFTER = 2; // failed checks in a row before the link is sent again
const RESTART_AFTER = 5; // ...before the tunnel is restarted, if its own link is dead too
const REPUBLISH_EVERY = 3; // then again every this many checks

/**
 * @param {{ fixed: () => Promise<'ok'|'down'|'unreachable'>, local: () => Promise<boolean>,
 *   direct: () => Promise<boolean>, publish: () => Promise<void>, restart: () => void, log: (msg: string) => void }} deps
 *   fixed: 'unreachable' = no answer at all (this PC has no internet)
 * @returns {() => Promise<string>} one check; says what it did
 */
function createWatch({ fixed, local, direct, publish, restart, log }) {
  let failed = 0;
  return async function check() {
    const state = await fixed();
    if (state === 'ok') {
      if (failed) log(`The public address works again (after ${failed} failed check(s)).`);
      failed = 0;
      return 'ok';
    }
    // No internet, or the website itself is down or restarting: a new tunnel
    // wouldn't help, and the count starts over once they're back.
    if (state === 'unreachable') {
      failed = 0;
      return 'no internet';
    }
    if (!(await local())) {
      failed = 0;
      return 'website down';
    }
    failed++;
    log(`The public address shows offline while the website is on (check ${failed}).`);
    if (failed >= RESTART_AFTER && !(await direct())) {
      log('The tunnel link is dead -- restarting the tunnel.');
      restart();
      return 'restart';
    }
    if (failed >= REPUBLISH_AFTER && (failed - REPUBLISH_AFTER) % REPUBLISH_EVERY === 0) {
      log('Sending the tunnel link to the public address again.');
      await publish();
      return 'publish';
    }
    return 'waiting';
  };
}

module.exports = { createWatch };
