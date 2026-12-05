// The app's version, shown in the corner of every page: the GitHub commit
// this copy runs (git HEAD, or .version on a SovereignSetup.exe copy, the
// same one scripts/update.js updates to), numbered "v12" in the order each
// commit first ran. Every PC shares one database, so they all show the same
// number for the same code. Pages poll /api/version and offer a reload when
// the PC auto-updates to a newer commit.
const { sql } = require('./db');
const { currentVersion } = require('../scripts/update');
// "v1.0.12": major.minor from package.json, then the deploy number.
const [MAJOR = 1, MINOR = 0] = String(require('../package.json').version || '1.0').split('.');

let cached = null;

async function getVersion() {
  if (cached) return cached;
  const sha = currentVersion();
  if (!sha) return { label: 'dev', hash: 'dev', number: null, deployedAt: null };
  const hash = sha.slice(0, 7);
  try {
    await sql`INSERT INTO app_versions (hash) VALUES (${hash}) ON CONFLICT (hash) DO NOTHING`;
    const { rows } = await sql`SELECT number, first_seen FROM app_versions WHERE hash = ${hash}`;
    cached = { label: `v${MAJOR}.${MINOR}.${rows[0].number}`, hash, number: rows[0].number, deployedAt: rows[0].first_seen };
  } catch (err) {
    console.error('Version lookup failed:', err);
    return { label: hash, hash, number: null, deployedAt: null }; // not cached: retry next time
  }
  return cached;
}

module.exports = { getVersion };
