// Version badge, bottom-right of every page. Polls /api/version; when a
// new deploy goes live the badge says so and a click reloads the page.
(function () {
  const POLL_MS = 60 * 1000;
  const badge = document.createElement('a');
  badge.id = 'appVersionBadge';
  badge.href = '#';
  badge.style.cssText = [
    'position:fixed', 'right:8px', 'bottom:6px', 'z-index:9999',
    'font:11px/1.4 system-ui,sans-serif', 'padding:2px 8px', 'border-radius:999px',
    'background:rgba(0,0,0,.45)', 'color:rgba(255,255,255,.75)', 'text-decoration:none',
    'pointer-events:auto', 'user-select:none',
  ].join(';');
  badge.textContent = '…';

  let loadedHash = null;

  function formatDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  async function check() {
    try {
      const res = await fetch('/api/version', { cache: 'no-store' });
      if (!res.ok) return;
      const v = await res.json();
      if (!loadedHash) loadedHash = v.hash;
      if (v.hash !== loadedHash) {
        badge.textContent = `New version ${v.label} — click to reload`;
        badge.style.background = '#16a34a';
        badge.style.color = '#fff';
        badge.title = 'A new version is live. Click to load it.';
        badge.dataset.stale = '1';
      } else {
        badge.textContent = v.label;
        badge.title = `Version ${v.label} (${v.hash})${v.deployedAt ? ` · deployed ${formatDate(v.deployedAt)}` : ''}`;
      }
    } catch (_) {
      // offline or server restarting: try again next poll
    }
  }

  badge.addEventListener('click', (e) => {
    e.preventDefault();
    if (badge.dataset.stale) location.reload();
    else check();
  });

  function start() {
    document.body.appendChild(badge);
    check();
    setInterval(check, POLL_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') check();
    });
  }
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start);
})();
