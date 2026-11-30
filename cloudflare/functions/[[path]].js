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
  <p>The PC that hosts the site is turned off or restarting.</p>
  <p>This page checks again every 30 seconds.</p>
</div><div class="badge">host offline</div></body></html>`;

function offline() {
  return new Response(OFFLINE_PAGE, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

export async function onRequest({ request, env }) {
  const target = (await env.LINKS.get('url', { cacheTtl: 30 }))?.trim();
  if (!target) return offline();

  const incoming = new URL(request.url);
  const dest = new URL(incoming.pathname + incoming.search, target);
  const headers = new Headers(request.headers);
  headers.set('x-forwarded-host', incoming.host);
  headers.set('x-forwarded-proto', 'https');

  let res;
  try {
    res = await fetch(dest, {
      method: request.method,
      headers,
      body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
      redirect: 'manual',
    });
  } catch {
    return offline();
  }
  // The tunnel is down (host off / restarting): Cloudflare answers 530 / 502.
  if (res.status === 530 || res.status === 502 || res.status === 1033) return offline();

  // Redirects pointing at the tunnel's own address -> this address.
  const out = new Headers(res.headers);
  const location = out.get('location');
  if (location) {
    const tunnelOrigin = new URL(target).origin;
    if (location.startsWith(tunnelOrigin)) out.set('location', incoming.origin + location.slice(tunnelOrigin.length));
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
}
