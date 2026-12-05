// Version badge, bottom-right of every page: green dot, version in gold,
// short commit in grey. Polls /api/version; when the PC has updated to a
// newer commit the badge says so and a click reloads the page.
(function () {
  const POLL_MS = 60 * 1000;

  const style = document.createElement('style');
  style.textContent = `
    #appVersionBadge {
      position: fixed; right: 10px; bottom: 8px; z-index: 9999;
      display: inline-flex; align-items: center; gap: 8px;
      padding: 5px 12px 5px 10px; border-radius: 999px;
      background: #15161a; border: 1px solid #b8860b;
      font: 600 13px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
      text-decoration: none; cursor: pointer; user-select: none;
      box-shadow: 0 2px 8px rgba(0, 0, 0, .35);
    }
    #appVersionBadge .v-dot {
      width: 8px; height: 8px; border-radius: 50%;
      background: #22c55e; box-shadow: 0 0 6px #22c55e;
    }
    #appVersionBadge .v-label { color: #e0a526; font-weight: 700; }
    #appVersionBadge .v-hash { color: #8a8f98; font-weight: 500; }
    #appVersionBadge.stale { border-color: #22c55e; }
    #appVersionBadge.stale .v-dot { animation: appVersionPulse 1.2s ease-in-out infinite; }
    #appVersionBadge.stale .v-label { color: #22c55e; }
    @keyframes appVersionPulse { 50% { transform: scale(1.6); opacity: .5; } }
  `;
  document.head.appendChild(style);

  const badge = document.createElement('a');
  badge.id = 'appVersionBadge';
  badge.href = '#';
  badge.innerHTML = '<span class="v-dot"></span><span class="v-label">…</span><span class="v-hash"></span>';
  const label = badge.querySelector('.v-label');
  const hashEl = badge.querySelector('.v-hash');

  let loadedHash = null;

  function formatDate(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  async function check() {
    try {
      const res = await fetch('/api/version', { cache: 'no-store' });
      if (!res.ok) return;
      const v = await res.json();
      if (!loadedHash) loadedHash = v.hash;
      if (v.hash !== loadedHash) {
        badge.classList.add('stale');
        label.textContent = `${v.label} available`;
        hashEl.textContent = 'click to reload';
        badge.title = 'A new version is live. Click to load it.';
      } else {
        label.textContent = v.label;
        hashEl.textContent = v.hash;
        badge.title = `Version ${v.label} (${v.hash})${v.deployedAt ? ` · updated ${formatDate(v.deployedAt)}` : ''}`;
      }
    } catch (_) {
      // offline or the PC is restarting: try again next poll
    }
  }

  badge.addEventListener('click', (e) => {
    e.preventDefault();
    if (badge.classList.contains('stale')) location.reload();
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
