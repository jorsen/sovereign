// ADMIN ONLY -- host PCs never need this: scripts/tunnel.js saves each new
// link with the bot token, no Cloudflare login. Run it on a PC logged in to
// the Cloudflare account only to (re)deploy cloudflare/ after changing it:
//
//   node scripts/setup-domain.js
//
// 1. logs in to Cloudflare (opens the browser once; wrangler remembers it),
// 2. creates the LINKS KV store for the current tunnel link (id saved in
//    cloudflare/wrangler.toml),
// 3. creates the Pages project "nc-sovereign" and deploys cloudflare/,
// 4. saves the current tunnel link (logs/public-url.txt), so the address
//    works right away. From then on scripts/tunnel.js updates it by itself.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CF_DIR = path.join(ROOT, 'cloudflare');
const TOML = path.join(CF_DIR, 'wrangler.toml');
const PROJECT = 'nc-sovereign';

// wrangler through npx (no install needed); npx is a .cmd on Windows.
function wrangler(args, { inherit = false, cwd = CF_DIR } = {}) {
  const r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `npx -y wrangler@4 ${args}`], {
    cwd, encoding: 'utf8', stdio: inherit ? 'inherit' : 'pipe', timeout: 600000,
  });
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}` };
}

function step(msg) {
  console.log(`\n== ${msg}`);
}

(async () => {
  step('Cloudflare login');
  if (!/You are logged in|associated with the email/i.test(wrangler('whoami').out)) {
    console.log('A browser window opens: log in to (or sign up for) Cloudflare and press Allow.');
    if (!wrangler('login', { inherit: true }).ok) throw new Error('Cloudflare login did not finish');
  }
  console.log('Logged in.');

  step('Link store (KV)');
  let toml = fs.readFileSync(TOML, 'utf8');
  let id = /id = "([0-9a-f]{32})"/.exec(toml)?.[1];
  if (!id) {
    const list = wrangler('kv namespace list');
    const existing = /\[[\s\S]*\]/.exec(list.out) ? JSON.parse(/\[[\s\S]*\]/.exec(list.out)[0]).find((n) => n.title === `${PROJECT}-links`) : null;
    if (existing) {
      id = existing.id;
    } else {
      const made = wrangler(`kv namespace create ${PROJECT}-links`);
      id = /([0-9a-f]{32})/.exec(made.out)?.[1];
      if (!id) throw new Error(`could not create the KV store:\n${made.out}`);
    }
    toml = toml.replace(/id = "[^"]*"/, `id = "${id}"`);
    fs.writeFileSync(TOML, toml);
  }
  console.log(`KV store: ${id}`);

  step(`Pages project "${PROJECT}"`);
  const projects = wrangler('pages project list');
  if (!projects.out.includes(PROJECT)) {
    const made = wrangler(`pages project create ${PROJECT} --production-branch main`);
    if (!made.ok && !/already exists/i.test(made.out)) throw new Error(`could not create the Pages project:\n${made.out}`);
  }
  console.log('Project ready.');

  step('Deploying');
  const deployed = wrangler(`pages deploy --project-name ${PROJECT} --branch main --commit-dirty=true`, { inherit: true });
  if (!deployed.ok) throw new Error('deploy failed (see above)');

  step('Current tunnel link');
  const urlFile = path.join(ROOT, 'logs', 'public-url.txt');
  const link = fs.existsSync(urlFile) ? fs.readFileSync(urlFile, 'utf8').trim() : '';
  if (link) {
    const put = wrangler(`kv key put url ${link} --namespace-id ${id} --remote`);
    console.log(put.ok ? `Saved: ${link}` : `Could not save it:\n${put.out}`);
  } else {
    console.log('No tunnel running yet -- the host saves it when the tunnel starts.');
  }

  console.log(`\nDone: https://${PROJECT}.pages.dev`);
})().catch((err) => {
  console.error(`\nSetup failed: ${err.message}`);
  process.exitCode = 1;
});
