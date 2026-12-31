// https://nc-sovereign.pages.dev -- the fixed public address of Sovereign
// Every request is passed through to the host PC's website, via the
// Cloudflare quick tunnel it's running right now. The tunnel's address
// changes whenever the host restarts; scripts/tunnel.js on the host saves the
// current one in the LINKS KV store (key "url"), so this address never
// changes for visitors. When the host is off, visitors get an "offline" page.
//
// Deployed with: node scripts/setup-domain.js (see README).

const OFFLINE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sovereign</title>
<meta http-equiv="refresh" content="30">
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0a0f1a; color: #cbd5e1;
         font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; padding: 16px; box-sizing: border-box; }
  .card { max-width: 420px; text-align: center; }
  .logo { display: inline-grid; place-items: center; width: 64px; height: 64px; border-radius: 14px; background: #111827;
          border: 2px solid rgba(242,169,60,.35); color: #f2a93c; font: 700 28px Georgia, serif; }
  h1 { color: #f2a93c; font: 600 22px Georgia, serif; margin: 16px 0 8px; }
  p { margin: 0 0 8px; color: #94a3b8; }
  .badge { position: fixed; right: 14px; bottom: 14px; display: inline-flex; align-items: center; gap: 7px;
           padding: 6px 12px 6px 10px; border-radius: 999px; background: rgba(10,15,26,.94);
           border: 1px solid rgba(242,169,60,.55); box-shadow: 0 4px 14px rgba(0,0,0,.45);
           color: #f2a93c; font-size: 12.5px; font-weight: 600; }
  .badge::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: #ef4444;
                   box-shadow: 0 0 0 3px rgba(239,68,68,.18); }
</style></head>
<body><div class="card">
  <div class="logo">S</div>
  <h1>Sovereign is offline</h1>
  <p>The PC that hosts the site is off, restarting, or reconnecting.</p>
  <p>This page checks again every 30 seconds.</p>
</div><div class="badge">host offline</div></body></html>`;

function offline() {
  return new Response(OFFLINE_PAGE, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

// POST /__sovereign/tunnel {"url": "https://<words>.trycloudflare.com"} with
// "Authorization: Bot <token>": the host PC saving its new tunnel link. The
// proof is the Discord bot token itself -- Discord must say it belongs to the
// Sovereign bot (BOT_ID in wrangler.toml) -- so any PC that runs the bot can
// host, with no Cloudflare login or extra secret on it.
const TUNNEL_PATH = '/__sovereign/tunnel';
const TUNNEL_URL = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/;

async function saveTunnel(request, env) {
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (request.method !== 'POST') return json(405, { error: 'POST only' });
  const auth = request.headers.get('authorization') || '';
  if (!/^Bot [\w.-]{50,}$/.test(auth)) return json(401, { error: 'missing bot token' });
  let url;
  try {
    url = String((await request.json()).url || '').trim().replace(/\/+$/, '');
  } catch {
    return json(400, { error: 'bad body' });
  }
  if (!TUNNEL_URL.test(url)) return json(400, { error: 'not a trycloudflare.com link' });
  const me = await fetch('https://discord.com/api/v10/users/@me', { headers: { authorization: auth } });
  if (!me.ok) return json(401, { error: `Discord rejected the token (${me.status})` });
  if ((await me.json()).id !== env.BOT_ID) return json(403, { error: 'not the Sovereign bot' });
  await env.LINKS.put('url', url);
  return json(200, { ok: true, url });
}

export async function onRequest({ request, env }) {
  if (new URL(request.url).pathname === TUNNEL_PATH) return saveTunnel(request, env);
  const target = (await env.LINKS.get('url', { cacheTtl: 30 }))?.trim();
  if (!target) return offline();

  const incoming = new URL(request.url);
  const dest = new URL(incoming.pathname + incoming.search, target);
  const headers = new Headers(request.headers);
  headers.set('x-forwarded-host', incoming.host);
  headers.set('x-forwarded-proto', 'https');

  // The tunnel is down (host off / restarting): Cloudflare answers 530 / 502.
  // A page load is tried again after 1 and 3 seconds first, so a blink of the
  // connection doesn't show "offline". A save (POST ...) is never sent twice.
  const isRead = ['GET', 'HEAD'].includes(request.method);
  let res = null;
  for (const wait of isRead ? [0, 1000, 3000] : [0]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    try {
      res = await fetch(dest, { method: request.method, headers, body: isRead ? undefined : request.body, redirect: 'manual' });
    } catch {
      res = null;
    }
    if (res && ![530, 502].includes(res.status)) break;
    res = null;
  }
  if (!res) return offline();

  // Redirects pointing at the tunnel's own address -> this address.
  const out = new Headers(res.headers);
  const location = out.get('location');
  if (location) {
    const tunnelOrigin = new URL(target).origin;
    if (location.startsWith(tunnelOrigin)) out.set('location', incoming.origin + location.slice(tunnelOrigin.length));
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
}
