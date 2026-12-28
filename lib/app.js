const express = require('express');
const cookie = require('cookie');
const path = require('path');
const crypto = require('crypto');
const { sql, sqlTransaction, ensureSchema, hashPassword, verifyPassword } = require('./db');
const { handleDiscordInteraction, postChannelMessage, announceIgnDecision, notifyAdminsOfIgnRequest, refreshKillPostLoot, restickGrowthGuide, reviewAttendancePost, syncAttendanceFromDiscord, watchAttendanceChannel } = require('./discordInteractions');
const { waitUntil } = require('@vercel/functions');
const { WORLD_BOSS_SCHEDULES } = require('./bosses');
const { getGrowthGuilds, renameGuildEverywhere, syncDiscordGuildChoices } = require('./guilds');
const { getVersion } = require('./version');
const { getThumb, hasThumb, sendThumb } = require('./thumbs');

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

const AUTH_COOKIE = 'sovAuth';
const AUTH_COOKIE_MAX_AGE = 30 * 24 * 60 * 60; // seconds

// Cookie payload is "<userId>.<hmac(userId)>" — the signature just proves
// the userId wasn't tampered with client-side; the actual role/username
// always comes fresh from the users table so a role change or deletion
// takes effect on the user's very next request.
function signUserId(userId) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(userId).digest('hex');
}

function setAuthCookie(res, userId) {
  const token = `${userId}.${signUserId(userId)}`;
  res.setHeader(
    'Set-Cookie',
    cookie.serialize(AUTH_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: !!process.env.VERCEL,
      maxAge: AUTH_COOKIE_MAX_AGE,
      path: '/',
    })
  );
}

function clearAuthCookie(res) {
  res.setHeader(
    'Set-Cookie',
    cookie.serialize(AUTH_COOKIE, '', {
      httpOnly: true,
      sameSite: 'lax',
      secure: !!process.env.VERCEL,
      maxAge: 0,
      path: '/',
    })
  );
}

// Resolves the signed cookie to a live user row ({id, username, role}) or
// null. Fails closed (treated as logged-out) on a bad/missing/tampered
// cookie, an unknown user, or a database error.
async function getCurrentUser(req) {
  const cookies = cookie.parse(req.headers.cookie || '');
  const token = cookies[AUTH_COOKIE] || '';
  const dotIndex = token.indexOf('.');
  if (dotIndex === -1) return null;
  const userId = token.slice(0, dotIndex);
  const signature = token.slice(dotIndex + 1);

  const expectedBuf = Buffer.from(signUserId(userId));
  const providedBuf = Buffer.from(signature);
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  try {
    await ensureSchema();
    const { rows } = await sql`SELECT id, username, role FROM users WHERE id = ${userId}`;
    return rows[0] || null;
  } catch (err) {
    return null;
  }
}

function canEdit(user) {
  return !!user && (user.role === 'admin' || user.role === 'editor');
}

// The 'crusade' role can change crusades only (crusades, their teams,
// rosters, items, fees, plus the crusade guild list and default fees) --
// everything else is view-only for it.
const CRUSADE_ROLE_PATH_PREFIX = '/api/crusade';
function canEditPath(user, path) {
  if (canEdit(user)) return true;
  return !!user && user.role === 'crusade' && path.startsWith(CRUSADE_ROLE_PATH_PREFIX);
}

function isAdminUser(user) {
  return !!user && user.role === 'admin';
}

// Records one row per mutating action for the Activity Log page. `before`/
// `after` are optional plain-object snapshots of the affected record — omit
// either when there's nothing meaningful to show. Never throws — a logging
// failure should not take down the action it's describing.
async function logActivity(req, { action, entityType, entityId, description, user: explicitUser, before, after }) {
  const user = explicitUser || req.currentUser;
  if (!user) return;
  try {
    await sql`
      INSERT INTO activity_log (id, user_id, username, role, action, entity_type, entity_id, description, before_data, after_data)
      VALUES (
        ${crypto.randomUUID()}, ${user.id}, ${user.username}, ${user.role}, ${action}, ${entityType}, ${entityId ?? null}, ${description},
        ${before !== undefined ? JSON.stringify(before) : null},
        ${after !== undefined ? JSON.stringify(after) : null}
      )
    `;
  } catch (err) {
    console.error('logActivity failed', err);
  }
}

async function withSchema(req, res, next) {
  try {
    await ensureSchema();
    next();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'database unavailable' });
  }
}

const app = express();

// Express 4 doesn't catch a promise rejected by an async route handler --
// left alone, a bug like an unexpected DB type error (e.g. a decimal value
// hitting a BIGINT column) throws inside a request with no response ever
// sent back, reading to the client as "just doesn't save" with no error
// shown. Wrapping every handler here once (instead of adding try/catch to
// each of this file's ~80 routes individually) forwards any such error to
// the JSON error handler registered at the bottom of this file instead.
['get', 'post', 'put', 'delete', 'patch'].forEach((method) => {
  const original = app[method].bind(app);
  app[method] = (path, ...handlers) =>
    original(
      path,
      ...handlers.map((h) => (typeof h === 'function' ? (req, res, next) => Promise.resolve(h(req, res, next)).catch(next) : h))
    );
});

// Default 100kb is too small for a base64-encoded growth-rate screenshot
// coming from the Discord bot. The `verify` callback stashes the exact raw
// bytes on req.rawBody -- Discord's Ed25519 interaction-signature check
// needs those exact bytes, since re-serializing req.body to JSON can differ
// byte-for-byte from what Discord actually signed.
app.use(
  express.json({
    limit: '8mb',
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);

// Discord POSTs interaction webhooks here (no cookie session -- verified via
// Ed25519 signature inside the handler itself instead). Placed before the
// auth-gate/schema middleware below since neither applies to it.
app.post('/api/discord-interactions', handleDiscordInteraction);

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'login.html'));
});
app.get('/login.html', (req, res) => res.redirect('/login'));

// Sovereign's crusade roster/distribution tool is the whole app here — '/'
// serves it directly rather than living behind a separate '/sovereign' path.
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'sovereign', 'crusade', 'index.html'));
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'username and password are required' });
  try {
    await ensureSchema();
    const { rows } = await sql`SELECT id, username, password_hash, role FROM users WHERE LOWER(username) = LOWER(${username})`;
    const user = rows[0];
    if (!user || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'incorrect username or password' });
    }
    setAuthCookie(res, user.id);
    await logActivity(req, { action: 'login', entityType: 'user', entityId: user.id, description: `Logged in as "${user.username}"`, user });
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'database unavailable' });
  }
});

app.post('/api/logout', (req, res) => {
  clearAuthCookie(res);
  res.status(204).end();
});

// Viewing the site — every page and every GET /api/* — requires no login at
// all; anyone without a session is just a "viewer" by default. User
// management and the Activity Log are admin-only regardless of method.
const ADMIN_ONLY_PATH_PREFIXES = ['/api/users', '/api/activity-log'];

// The Discord bot posts (and edits) growth-rate submissions from an external
// process with no browser session/cookie -- it authenticates with its own
// shared secret instead (checked inside the route handler itself), so it's
// exempted from the cookie-session check below rather than needing a fake
// logged-in user.
const BOT_AUTH_PATH_PREFIXES = ['/api/growth-submissions/bot', '/api/attendance/bot'];

// Enforced here in one place rather than per-route, so a new mutating
// endpoint is safe-by-default instead of accidentally open to viewers.
// Stashes the resolved user on req.currentUser so route handlers can log
// activity without a second lookup.
app.use(async (req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  if (BOT_AUTH_PATH_PREFIXES.some((p) => req.path.startsWith(p))) return next();
  const needsAdmin = ADMIN_ONLY_PATH_PREFIXES.some((p) => req.path.startsWith(p));
  const needsAuth = req.method !== 'GET' || needsAdmin;
  if (!needsAuth) return next();

  const user = await getCurrentUser(req);
  req.currentUser = user;
  if (needsAdmin && !isAdminUser(user)) {
    return res.status(403).json({ error: 'admin access required' });
  }
  if (needsAuth && !canEditPath(user, req.path)) {
    if (user && user.role === 'crusade') return res.status(403).json({ error: 'crusade-only access — this account can only change crusades' });
    return res.status(403).json({ error: 'view-only access — log in to make changes' });
  }
  next();
});

app.use(express.static(path.join(__dirname, '..', 'public')));

app.use('/api', withSchema);

// The version shown in the corner of every page; pages poll it to notice
// a new deploy.
app.get('/api/version', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await getVersion());
});

app.get('/api/session', async (req, res) => {
  const user = await getCurrentUser(req);
  res.json({ role: user?.role || 'viewer', username: user?.username || null });
});

const USER_ROLES = new Set(['admin', 'editor', 'crusade', 'viewer']);

app.get('/api/users', async (req, res) => {
  const { rows } = await sql`SELECT id, username, role, created_at FROM users ORDER BY created_at ASC`;
  res.json(rows.map((r) => ({ id: r.id, username: r.username, role: r.role, createdAt: r.created_at })));
});

app.post('/api/users', async (req, res) => {
  const { username, password, role } = req.body || {};
  if (!username || !username.trim()) return res.status(400).json({ error: 'username is required' });
  if (!password || password.length < 8) return res.status(400).json({ error: 'password must be at least 8 characters' });
  if (!USER_ROLES.has(role)) return res.status(400).json({ error: 'role must be admin, editor, crusade, or viewer' });

  const trimmedUsername = username.trim();
  const { rows: existing } = await sql`SELECT id FROM users WHERE LOWER(username) = LOWER(${trimmedUsername})`;
  if (existing[0]) return res.status(400).json({ error: 'that username is already taken' });

  const id = crypto.randomUUID();
  const { rows } = await sql`
    INSERT INTO users (id, username, password_hash, role)
    VALUES (${id}, ${trimmedUsername}, ${hashPassword(password)}, ${role})
    RETURNING id, username, role, created_at
  `;
  const row = rows[0];
  await logActivity(req, {
    action: 'create',
    entityType: 'user',
    entityId: row.id,
    description: `Created user "${row.username}" with role ${row.role}`,
    after: { username: row.username, role: row.role },
  });
  res.status(201).json({ id: row.id, username: row.username, role: row.role, createdAt: row.created_at });
});

app.put('/api/users/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM users WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'user not found' });

  const { username, password, role } = req.body || {};
  let nextUsername = existing.username;
  let nextPasswordHash = existing.password_hash;
  let nextRole = existing.role;

  if (username !== undefined) {
    if (!username.trim()) return res.status(400).json({ error: 'username cannot be empty' });
    const { rows: dupe } = await sql`SELECT id FROM users WHERE LOWER(username) = LOWER(${username.trim()}) AND id != ${existing.id}`;
    if (dupe[0]) return res.status(400).json({ error: 'that username is already taken' });
    nextUsername = username.trim();
  }
  if (password !== undefined && password !== '') {
    if (password.length < 8) return res.status(400).json({ error: 'password must be at least 8 characters' });
    nextPasswordHash = hashPassword(password);
  }
  if (role !== undefined) {
    if (!USER_ROLES.has(role)) return res.status(400).json({ error: 'role must be admin, editor, crusade, or viewer' });
    if (existing.role === 'admin' && role !== 'admin') {
      const { rows: adminCountRows } = await sql`SELECT COUNT(*)::int AS count FROM users WHERE role = 'admin'`;
      if (adminCountRows[0].count <= 1) {
        return res.status(400).json({ error: 'cannot demote the last remaining admin' });
      }
    }
    nextRole = role;
  }

  const { rows } = await sql`
    UPDATE users SET username = ${nextUsername}, password_hash = ${nextPasswordHash}, role = ${nextRole}
    WHERE id = ${req.params.id}
    RETURNING id, username, role, created_at
  `;
  const row = rows[0];
  await logActivity(req, {
    action: 'update',
    entityType: 'user',
    entityId: row.id,
    description: `Updated user "${row.username}" (role: ${row.role})`,
    before: { username: existing.username, role: existing.role },
    after: { username: row.username, role: row.role },
  });
  res.json({ id: row.id, username: row.username, role: row.role, createdAt: row.created_at });
});

app.delete('/api/users/:id', async (req, res) => {
  if (req.params.id === req.currentUser.id) {
    return res.status(400).json({ error: "you can't delete your own account" });
  }
  const { rows: existingRows } = await sql`SELECT username, role FROM users WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'user not found' });

  if (existing.role === 'admin') {
    const { rows: adminCountRows } = await sql`SELECT COUNT(*)::int AS count FROM users WHERE role = 'admin'`;
    if (adminCountRows[0].count <= 1) {
      return res.status(400).json({ error: 'cannot delete the last remaining admin' });
    }
  }

  await sql`DELETE FROM users WHERE id = ${req.params.id}`;
  await logActivity(req, { action: 'delete', entityType: 'user', entityId: req.params.id, description: `Deleted user "${existing.username}"`, before: { username: existing.username, role: existing.role } });
  res.status(204).end();
});

app.get('/api/activity-log', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 200, 1000);
  const entityType = req.query.entityType || null;
  const { rows } = entityType
    ? await sql`
        SELECT id, username, role, action, entity_type, entity_id, description, before_data, after_data, created_at
        FROM activity_log
        WHERE entity_type = ${entityType}
        ORDER BY created_at DESC
        LIMIT ${limit}
      `
    : await sql`
        SELECT id, username, role, action, entity_type, entity_id, description, before_data, after_data, created_at
        FROM activity_log
        ORDER BY created_at DESC
        LIMIT ${limit}
      `;
  res.json(
    rows.map((r) => ({
      id: r.id,
      username: r.username,
      role: r.role,
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      description: r.description,
      before: r.before_data,
      after: r.after_data,
      createdAt: r.created_at,
    }))
  );
});

// Scoped clear -- requires entityType so a stray call can't wipe the whole
// site's audit trail.
app.delete('/api/activity-log', async (req, res) => {
  const entityType = req.query.entityType;
  if (!entityType) return res.status(400).json({ error: 'entityType query param is required' });

  await sql`DELETE FROM activity_log WHERE entity_type = ${entityType}`;
  res.status(204).end();
});

// ---------- Sovereign / Crusade ----------

function serializeCrusadeGuild(row) {
  return { id: row.id, name: row.name, color: row.color, growth: row.growth !== false };
}

// A crusade is just the shared date/event container now -- name, event
// date. Everything that drives a payout lives on crusade_teams instead (see
// serializeCrusadeTeam), one row per team, so two teams on the same
// crusade can have entirely different rewards/outcomes.
function serializeCrusade(row) {
  return {
    id: row.id,
    name: row.name,
    eventDate: row.event_date,
    createdAt: row.created_at,
  };
}

function serializeCrusadeTeam(row) {
  return {
    id: row.id,
    crusadeId: row.crusade_id,
    teamNumber: row.team_number,
    warType: row.war_type,
    stance: row.stance,
    area: row.area,
    areaNumber: row.area_number ?? null,
    leader: row.leader,
    result: row.result,
    diamondReward: Number(row.diamond_reward),
    attendancePct: Number(row.attendance_pct),
    notes: row.notes,
  };
}

function serializeCrusadeItem(row) {
  return { id: row.id, teamId: row.team_id, name: row.name, quantity: Number(row.quantity) };
}

function serializeCrusadeFee(row) {
  return { id: row.id, teamId: row.team_id, name: row.name, guildName: row.guild_name, percent: Number(row.percent) };
}

function serializeCrusadeParticipant(row) {
  return {
    id: row.id,
    crusadeId: row.crusade_id,
    partyNumber: row.party_number,
    partySlot: row.party_slot,
    name: row.name,
    guildName: row.guild_name,
    position: row.position,
    goldBid: Number(row.gold_bid),
    attended: row.attended,
    paid: row.paid,
    manualDiamonds: Number(row.manual_diamonds),
  };
}

const CRUSADE_PARTY_MAX_MEMBERS = 5;

// Valid crusade_teams.result values. lose_bid = lost the bidding (war never
// happened, everyone present); no_bid_required / no_bid_lose (no bidding
// required, but lost the fight) / lose_fight = everyone on the
// team gets Max Bid (same amount as the roster's Max Bid checkbox).
const CRUSADE_TEAM_RESULTS = ['pending', 'win', 'easy_win', 'lose', 'lose_bid', 'lose_fight', 'no_bid_required', 'no_bid_lose', 'no_fight', 'draw'];
// easy_win counts as a Win everywhere (payout, Defense bonus, area capture)
const CRUSADE_WIN_RESULTS = ['win', 'easy_win'];
// everyone on the team is marked present (lose_bid / no_fight: no war
// actually happened; easy_win: everyone counts as having fought)
const CRUSADE_ALL_PRESENT_RESULTS = ['lose_bid', 'no_fight', 'easy_win'];
const CRUSADE_MAX_BID_RESULTS = ['no_bid_required', 'no_bid_lose', 'lose_fight', 'easy_win', 'no_fight'];
const CRUSADE_MAX_BID = 30000000;

// A team's roster is split into parties of at most 5 — counts every OTHER
// participant already in that crusade/team/party slot (excludeId lets an
// update check its new slot without counting itself against the cap).
async function countCrusadePartySlot(crusadeId, partyNumber, partySlot, excludeId) {
  const { rows } = await sql`
    SELECT COUNT(*)::int AS count FROM crusade_participants
    WHERE crusade_id = ${crusadeId} AND party_number = ${partyNumber} AND party_slot = ${partySlot}
      AND id != ${excludeId ?? '00000000-0000-0000-0000-000000000000'}
  `;
  return rows[0].count;
}

// Crusade lineup rules, from the crusades before this one (by date, then
// creation time) in this crusade's calendar month only -- everything resets
// on the 1st. Attendance only counts once a team's war is decided (Result
// isn't Pending) -- before that, Enter just hasn't been ticked yet.
//  - No bid twice: on an Attack team in each of their last 2 attack
//    crusades with a 0 gold bid -> can't join an Attack team (Defense is
//    fine). One bid clears it.
//  - Absent 2/2: lined up but not marked Attended in their last 2 decided
//    crusades this month in a row (Attack or Defense) -> banned from every
//    team for the rest of the month. A single absence is never a ban.
// Also returns everyone's absence record for the month (decided wars only)
// so the roster picker can show it. Keyed by LOWER(TRIM(name)), same as the
// one-team-per-crusade check.
async function computeCrusadeMemberStanding(crusadeId) {
  const { rows: cur } = await sql`SELECT id, COALESCE(event_date, created_at::date) AS d, created_at FROM crusades WHERE id = ${crusadeId}`;
  if (!cur.length) return new Map();
  const curDate = new Date(cur[0].d);
  const curMonth = `${curDate.getUTCFullYear()}-${String(curDate.getUTCMonth() + 1).padStart(2, '0')}`;
  const { rows } = await sql`
    SELECT LOWER(TRIM(p.name)) AS k, p.name, p.gold_bid, p.attended, t.stance, COALESCE(t.result, 'pending') AS result,
           c.id AS crusade_id, c.name AS crusade_name, COALESCE(c.event_date, c.created_at::date) AS d
    FROM crusade_participants p
    JOIN crusades c ON c.id = p.crusade_id
    LEFT JOIN crusade_teams t ON t.crusade_id = p.crusade_id AND t.team_number = p.party_number
    WHERE c.id <> ${crusadeId}
      AND (COALESCE(c.event_date, c.created_at::date), c.created_at) < (${cur[0].d}::date, ${cur[0].created_at}::timestamptz)
    ORDER BY COALESCE(c.event_date, c.created_at::date) DESC, c.created_at DESC
  `;
  const monthOf = (d) => { const x = new Date(d); return `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, '0')}`; };
  // every rule only looks at this crusade's calendar month -- last month's
  // record doesn't carry over
  const byKey = new Map();
  rows.filter((r) => monthOf(r.d) === curMonth).forEach((r) => {
    if (!byKey.has(r.k)) byKey.set(r.k, []);
    byKey.get(r.k).push(r);
  });
  const dayStr = (d) => new Date(d).toISOString().slice(0, 10);
  const standing = new Map();
  byKey.forEach((list, k) => {
    const decided = (r) => r.result !== 'pending';
    const monthRows = list.filter(decided);
    const absentRows = monthRows.filter((r) => r.attended === false);

    const attacks = list.filter((r) => r.stance === 'Attack').slice(0, 2);
    const noBid = attacks.length === 2 && attacks.every((r) => Number(r.gold_bid) <= 0);
    // Absent 2/2: their last 2 decided crusades this month both no-shows.
    const lastTwo = monthRows.slice(0, 2);
    const bannedReason =
      lastTwo.length === 2 && lastTwo.every((r) => r.attended === false)
        ? `Absent in their last 2 crusades (${dayStr(lastTwo[1].d)}, ${dayStr(lastTwo[0].d)}) — banned for the rest of ${curMonth}`
        : null;

    standing.set(k, {
      name: list[0].name,
      noBidTwice: noBid,
      noBidReason: noBid ? 'No gold bid in their last 2 attack crusades this month — Defense only' : null,
      bannedThisMonth: !!bannedReason,
      bannedReason,
      absences: absentRows.length,
      played: monthRows.length,
      // every crusade they were lined up for this month (decided or not)
      joined: list.length,
      joinedIn: list.slice(0, 10).map((r) => dayStr(r.d)),
      absentIn: absentRows.slice(0, 5).map((r) => dayStr(r.d)),
      // separate "didn't bid" record: Attack teams only (Defense can't bid)
      bidChances: list.filter((r) => r.stance === 'Attack').length,
      noBids: list.filter((r) => r.stance === 'Attack' && Number(r.gold_bid) <= 0).length,
      noBidIn: list.filter((r) => r.stance === 'Attack' && Number(r.gold_bid) <= 0).slice(0, 5).map((r) => dayStr(r.d)),
    });
  });
  return standing;
}

// Which lineup rule (if any) adding/moving this name onto this team breaks.
async function crusadeStandingViolation(crusadeId, name, teamNumber) {
  const st = (await computeCrusadeMemberStanding(crusadeId)).get(String(name || '').trim().toLowerCase());
  if (!st) return null;
  if (st.bannedThisMonth) return st.bannedReason;
  if (st.noBidTwice) {
    const { rows } = await sql`SELECT stance FROM crusade_teams WHERE crusade_id = ${crusadeId} AND team_number = ${teamNumber}`;
    if (rows[0]?.stance === 'Attack') return st.noBidReason;
  }
  return null;
}

// A member can only be on one team's roster per crusade -- returns the
// participant row already using this name (case-insensitive) anywhere in the
// crusade, other than excludeId, or null. Moving someone between teams is
// an update of their own row, so it never clashes with itself.
async function findCrusadeParticipantByName(crusadeId, name, excludeId) {
  const { rows } = await sql`
    SELECT name, party_number FROM crusade_participants
    WHERE crusade_id = ${crusadeId} AND LOWER(TRIM(name)) = LOWER(TRIM(${String(name || '')}))
      AND id != ${excludeId ?? '00000000-0000-0000-0000-000000000000'}
    LIMIT 1
  `;
  return rows[0] || null;
}

// Mercenaries: a separate set per crusade, outside Team 1/2/... -- someone
// on it can't also be lined up on a team of that crusade (and vice versa).
async function findCrusadeMercenaryByName(crusadeId, name) {
  const { rows } = await sql`
    SELECT id, name FROM crusade_mercenaries
    WHERE crusade_id = ${crusadeId} AND LOWER(TRIM(name)) = LOWER(TRIM(${String(name || '')}))
    LIMIT 1
  `;
  return rows[0] || null;
}

async function countMercenaryParty(crusadeId, partySlot) {
  const { rows } = await sql`SELECT COUNT(*)::int AS n FROM crusade_mercenaries WHERE crusade_id = ${crusadeId} AND party_slot = ${partySlot}`;
  return rows[0].n;
}

function serializeCrusadeMercenary(row) {
  return { id: row.id, name: row.name, guildName: row.guild_name, partySlot: row.party_slot || 1, createdAt: row.created_at };
}

app.post('/api/crusades/:id/mercenaries', async (req, res) => {
  const { rows: crusadeRows } = await sql`SELECT id FROM crusades WHERE id = ${req.params.id}`;
  if (!crusadeRows.length) return res.status(404).json({ error: 'crusade not found' });
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'name is required' });
  const onTeam = await findCrusadeParticipantByName(req.params.id, name);
  if (onTeam) return res.status(409).json({ error: `${onTeam.name} is on Team ${onTeam.party_number} — take them off the team first to make them a mercenary.` });
  if (await findCrusadeMercenaryByName(req.params.id, name)) return res.status(409).json({ error: `${name} is already a mercenary on this crusade` });
  const partySlot = Math.max(1, Number(req.body?.partySlot) || 1);
  if ((await countMercenaryParty(req.params.id, partySlot)) >= CRUSADE_PARTY_MAX_MEMBERS) {
    return res.status(400).json({ error: `Mercenary Party ${partySlot} already has ${CRUSADE_PARTY_MAX_MEMBERS} members — pick another party.` });
  }

  const id = crypto.randomUUID();
  const { rows } = await sql`
    INSERT INTO crusade_mercenaries (id, crusade_id, name, guild_name, party_slot)
    VALUES (${id}, ${req.params.id}, ${name}, ${req.body?.guildName || null}, ${partySlot})
    RETURNING *
  `;
  await logActivity(req, { action: 'create', entityType: 'crusade_mercenary', entityId: id, description: `Added "${name}" to the crusade's Mercenaries` });
  res.status(201).json(serializeCrusadeMercenary(rows[0]));
});

// Moves a mercenary to another party (drag and drop on the Mercenaries page).
app.put('/api/crusades/:id/mercenaries/:mid', async (req, res) => {
  const partySlot = Math.max(1, Number(req.body?.partySlot) || 1);
  const { rows: existing } = await sql`SELECT * FROM crusade_mercenaries WHERE id = ${req.params.mid} AND crusade_id = ${req.params.id}`;
  if (!existing.length) return res.status(404).json({ error: 'mercenary not found' });
  if (existing[0].party_slot !== partySlot && (await countMercenaryParty(req.params.id, partySlot)) >= CRUSADE_PARTY_MAX_MEMBERS) {
    return res.status(400).json({ error: `Mercenary Party ${partySlot} already has ${CRUSADE_PARTY_MAX_MEMBERS} members — pick another party.` });
  }
  const { rows } = await sql`UPDATE crusade_mercenaries SET party_slot = ${partySlot} WHERE id = ${req.params.mid} RETURNING *`;
  res.json(serializeCrusadeMercenary(rows[0]));
});

app.delete('/api/crusades/:id/mercenaries/:mid', async (req, res) => {
  const { rows } = await sql`DELETE FROM crusade_mercenaries WHERE id = ${req.params.mid} AND crusade_id = ${req.params.id} RETURNING name`;
  if (!rows.length) return res.status(404).json({ error: 'mercenary not found' });
  await logActivity(req, { action: 'delete', entityType: 'crusade_mercenary', entityId: req.params.mid, description: `Removed "${rows[0].name}" from the crusade's Mercenaries` });
  res.status(204).end();
});

// Copies another crusade's line-up into this one: each team's war type /
// stance / area, everyone's team and party, and the mercenaries. Bids,
// attendance, results and rewards are not copied. Only names still active on
// the Growth Rate list come over. The target crusade must have nobody lined up.
app.post('/api/crusades/:id/copy-lineup', async (req, res) => {
  const fromId = String(req.body?.fromCrusadeId || '');
  if (!fromId || fromId === req.params.id) return res.status(400).json({ error: 'pick another crusade to copy from' });
  const { rows: found } = await sql`SELECT id, name, event_date FROM crusades WHERE id IN (${req.params.id}, ${fromId})`;
  const source = found.find((c) => c.id === fromId);
  if (!source || !found.some((c) => c.id === req.params.id)) return res.status(404).json({ error: 'crusade not found' });
  const { rows: busy } = await sql`
    SELECT (SELECT COUNT(*) FROM crusade_participants WHERE crusade_id = ${req.params.id})::int
         + (SELECT COUNT(*) FROM crusade_mercenaries WHERE crusade_id = ${req.params.id})::int AS n
  `;
  if (busy[0].n) return res.status(409).json({ error: 'This crusade already has people lined up — clear the teams first to copy a line-up into it.' });

  const { rows: members } = await sql`SELECT ign, guild_name FROM growth_submissions WHERE active IS DISTINCT FROM false`;
  const guildOf = new Map(members.map((m) => [m.ign.trim().toLowerCase(), m.guild_name]));
  const listed = (name) => guildOf.has(String(name || '').trim().toLowerCase());

  const { rows: teams } = await sql`SELECT * FROM crusade_teams WHERE crusade_id = ${fromId}`;
  const { rows: people } = await sql`SELECT * FROM crusade_participants WHERE crusade_id = ${fromId}`;
  const { rows: mercs } = await sql`SELECT * FROM crusade_mercenaries WHERE crusade_id = ${fromId}`;
  const teamNumbers = new Set([...teams.map((t) => t.team_number), ...people.map((p) => p.party_number)]);

  for (const n of teamNumbers) {
    const t = teams.find((x) => x.team_number === n) || {};
    await sql`
      INSERT INTO crusade_teams (id, crusade_id, team_number, war_type, stance, area, area_number)
      VALUES (${crypto.randomUUID()}, ${req.params.id}, ${n}, ${t.war_type || null}, ${t.stance || null}, ${t.area || null}, ${t.area_number ?? null})
      ON CONFLICT (crusade_id, team_number) DO UPDATE SET
        war_type = COALESCE(crusade_teams.war_type, EXCLUDED.war_type),
        stance = COALESCE(crusade_teams.stance, EXCLUDED.stance),
        area = COALESCE(crusade_teams.area, EXCLUDED.area),
        area_number = COALESCE(crusade_teams.area_number, EXCLUDED.area_number)
    `;
  }
  let copied = 0;
  const skipped = [];
  for (const p of people) {
    if (!listed(p.name)) { skipped.push(p.name); continue; }
    await sql`
      INSERT INTO crusade_participants (id, crusade_id, party_number, party_slot, name, guild_name, position)
      VALUES (${crypto.randomUUID()}, ${req.params.id}, ${p.party_number}, ${p.party_slot || 1}, ${p.name}, ${guildOf.get(p.name.trim().toLowerCase()) || p.guild_name}, ${p.position || null})
    `;
    copied += 1;
  }
  for (const m of mercs) {
    if (!listed(m.name)) { skipped.push(m.name); continue; }
    await sql`
      INSERT INTO crusade_mercenaries (id, crusade_id, name, guild_name, party_slot)
      VALUES (${crypto.randomUUID()}, ${req.params.id}, ${m.name}, ${guildOf.get(m.name.trim().toLowerCase()) || m.guild_name}, ${m.party_slot || 1})
    `;
    copied += 1;
  }
  await logActivity(req, {
    action: 'create',
    entityType: 'crusade_participant',
    entityId: req.params.id,
    description: `Copied the line-up of "${source.name}" (${copied} people, ${teamNumbers.size} teams)${skipped.length ? `; skipped ${skipped.length} no longer active on Growth Rate` : ''}`,
  });
  res.json({ copied, teams: teamNumbers.size, skipped });
});

// A team's details/items/fees are created lazily -- opening a team that's
// never been saved shows defaults, and the row only actually gets created
// the first time something on it is saved (its own Team Details form, or
// its first item/fee). Returns the existing row if there is one.
async function ensureCrusadeTeam(crusadeId, teamNumber) {
  const { rows } = await sql`SELECT * FROM crusade_teams WHERE crusade_id = ${crusadeId} AND team_number = ${teamNumber}`;
  if (rows[0]) return rows[0];
  const id = crypto.randomUUID();
  const { rows: inserted } = await sql`
    INSERT INTO crusade_teams (id, crusade_id, team_number)
    VALUES (${id}, ${crusadeId}, ${teamNumber})
    ON CONFLICT (crusade_id, team_number) DO NOTHING
    RETURNING *
  `;
  // New teams start with no fees: management fees are set once per crusade
  // (crusade-wide, see POST /api/crusades/:id/fees), no longer per team.
  if (inserted[0]) return inserted[0];
  const { rows: refetched } = await sql`SELECT * FROM crusade_teams WHERE crusade_id = ${crusadeId} AND team_number = ${teamNumber}`;
  return refetched[0];
}

// Winning on Defense pays 40% of a team's reward out to whoever bid gold to
// originally CAPTURE this same area -- a thank-you to the attackers who
// took it, funded for as long as it stays ours. "Captured this same area"
// is tracked by walking every past team (any crusade) with the same `area`
// text (case/whitespace-insensitive) in chronological order and replaying
// what happened to it: an Attack win (re)captures it, a Defense loss hands
// it back to the enemy (clearing the trail until it's recaptured), and a
// Defense win or a losing Attack leaves ownership unchanged. Whatever
// capture is still standing right before this crusade's date is who this
// Defense win's bonus is paid to. No `area` set on either side means there
// is nothing to trace, so no bonus applies.
//
// Areas get typed inconsistently ("72", "72 Serkiz", "SERKIZ"), so two
// areas count as the same one when the text matches, when both carry the
// same area number, or when the names match and one side has no number.
function parseCrusadeArea(area) {
  const text = String(area || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const num = (text.match(/\d+/) || [])[0] || null;
  const name = text.replace(/\d+/g, ' ').replace(/[^\p{L}]+/gu, ' ').trim() || null;
  return { text, num, name };
}

function crusadeAreasMatch(a, b) {
  const x = parseCrusadeArea(a);
  const y = parseCrusadeArea(b);
  if (!x.text || !y.text) return false;
  if (x.text === y.text) return true;
  if (x.num && y.num) return x.num === y.num;
  return !!(x.name && y.name && x.name === y.name);
}

async function getAreaCaptureBidders(crusade, team) {
  if (!crusade.event_date || team.stance !== 'Defense' || !CRUSADE_WIN_RESULTS.includes(team.result) || !team.area || !team.area.trim()) {
    return { lastTeam: null, bidders: [] };
  }

  const { rows: earlier } = await sql`
    SELECT ct.team_number, ct.stance, ct.result, ct.area, c.id AS crusade_id, c.name AS crusade_name, c.event_date
    FROM crusade_teams ct
    JOIN crusades c ON c.id = ct.crusade_id
    WHERE ct.area IS NOT NULL AND TRIM(ct.area) <> ''
      AND (
        c.event_date < ${crusade.event_date}
        OR (c.event_date = ${crusade.event_date} AND c.created_at < ${crusade.created_at})
      )
    ORDER BY c.event_date ASC, c.created_at ASC, ct.created_at ASC
  `;
  const history = earlier.filter((row) => crusadeAreasMatch(row.area, team.area));

  let captureRow = null;
  for (const row of history) {
    if (row.stance !== 'Defense' && CRUSADE_WIN_RESULTS.includes(row.result)) captureRow = row; // (re)captured
    else if (row.stance === 'Defense' && ['lose', 'lose_fight', 'no_bid_lose'].includes(row.result)) captureRow = null; // lost to the enemy
  }
  if (!captureRow) return { lastTeam: null, bidders: [] };

  const lastTeam = {
    crusadeId: captureRow.crusade_id,
    crusadeName: captureRow.crusade_name,
    eventDate: captureRow.event_date,
    teamNumber: captureRow.team_number,
    area: team.area,
  };
  const { rows: bidderRows } = await sql`
    SELECT name, guild_name, gold_bid FROM crusade_participants
    WHERE crusade_id = ${captureRow.crusade_id} AND party_number = ${captureRow.team_number} AND gold_bid > 0
    ORDER BY name ASC
  `;
  const bidders = bidderRows.map((r) => ({ name: r.name, guildName: r.guild_name, goldBid: Number(r.gold_bid) }));

  return { lastTeam, bidders };
}

app.get('/api/crusade-guilds', async (req, res) => {
  const { rows } = await sql`SELECT id, name, color, growth FROM crusade_guilds ORDER BY created_at ASC`;
  res.json(rows.map(serializeCrusadeGuild));
});

// The guilds /uniongr offers -- the Discord bot and register-commands.js
// read this, so a rename on Manage Guilds reaches them too.
app.get('/api/growth-guilds', async (req, res) => {
  res.json(await getGrowthGuilds());
});

// Runs after the response: pushes the current guild list into /uniongr's
// choices. A failure is logged, never shown as a failed save.
function syncGuildChoicesLater() {
  waitUntil(
    syncDiscordGuildChoices()
      .then((r) => console.log('Synced /uniongr guild choices:', r))
      .catch((err) => console.error('Failed to sync /uniongr guild choices:', err))
  );
}

app.post('/api/crusade-guilds', async (req, res) => {
  const { name, color, growth } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  const trimmed = name.trim();
  const { rows: existing } = await sql`SELECT id FROM crusade_guilds WHERE LOWER(name) = LOWER(${trimmed})`;
  if (existing.length) return res.status(400).json({ error: 'that guild already exists' });

  const finalColor = (color && color.trim()) || '#3b82f6';
  const id = crypto.randomUUID();
  const finalGrowth = growth !== false;
  await sql`INSERT INTO crusade_guilds (id, name, color, growth) VALUES (${id}, ${trimmed}, ${finalColor}, ${finalGrowth})`;
  await logActivity(req, { action: 'create', entityType: 'crusade_guild', entityId: id, description: `Added guild "${trimmed}"`, after: { name: trimmed, color: finalColor, growth: finalGrowth } });
  if (finalGrowth) syncGuildChoicesLater();
  res.status(201).json({ id, name: trimmed, color: finalColor, growth: finalGrowth });
});

app.put('/api/crusade-guilds/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM crusade_guilds WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'guild not found' });

  const { name, color, growth } = req.body || {};
  let nextName = existing.name;
  let nextColor = existing.color;
  const nextGrowth = typeof growth === 'boolean' ? growth : existing.growth !== false;
  if (name !== undefined) {
    if (!name.trim()) return res.status(400).json({ error: 'name cannot be empty' });
    nextName = name.trim();
    const { rows: dup } = await sql`SELECT id FROM crusade_guilds WHERE LOWER(name) = LOWER(${nextName}) AND id != ${req.params.id}`;
    if (dup.length) return res.status(400).json({ error: 'that guild already exists' });
  }
  if (color !== undefined && color.trim()) nextColor = color.trim();

  const { rows } = await sql`UPDATE crusade_guilds SET name = ${nextName}, color = ${nextColor}, growth = ${nextGrowth} WHERE id = ${req.params.id} RETURNING *`;
  // A rename carries into every record that names the guild.
  const renamed = nextName !== existing.name ? await renameGuildEverywhere(existing.name, nextName) : {};
  const renamedCount = Object.values(renamed).reduce((a, b) => a + b, 0);
  await logActivity(req, {
    action: 'update',
    entityType: 'crusade_guild',
    entityId: req.params.id,
    description: nextName !== existing.name
      ? `Renamed guild "${existing.name}" → "${nextName}" (${renamedCount} record${renamedCount === 1 ? '' : 's'} updated)`
      : `Updated guild "${rows[0].name}"`,
    before: { name: existing.name, color: existing.color, growth: existing.growth !== false },
    after: { name: rows[0].name, color: rows[0].color, growth: rows[0].growth !== false },
  });
  if (nextName !== existing.name || nextGrowth !== (existing.growth !== false)) syncGuildChoicesLater();
  res.json({ ...serializeCrusadeGuild(rows[0]), renamed });
});

app.delete('/api/crusade-guilds/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT name, growth FROM crusade_guilds WHERE id = ${req.params.id}`;
  const { rowCount } = await sql`DELETE FROM crusade_guilds WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'guild not found' });
  if (existingRows[0]?.growth !== false) syncGuildChoicesLater();
  await logActivity(req, {
    action: 'delete',
    entityType: 'crusade_guild',
    entityId: req.params.id,
    description: `Removed guild "${existingRows[0]?.name}"`,
    before: existingRows[0] ? { name: existingRows[0].name } : undefined,
  });
  res.status(204).end();
});

function serializeCrusadeDefaultFee(row) {
  return { id: row.id, name: row.name, guildName: row.guild_name, percent: Number(row.percent) };
}

// A standing list of fee recipients, copied onto every new team the first
// time it's saved (see ensureCrusadeTeam) -- editing this list never
// touches teams that already exist, only ones created afterward.
app.get('/api/crusade-default-fees', async (req, res) => {
  const { rows } = await sql`SELECT * FROM crusade_default_fees ORDER BY created_at ASC`;
  res.json(rows.map(serializeCrusadeDefaultFee));
});

app.post('/api/crusade-default-fees', async (req, res) => {
  const { name, guildName, percent } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  const finalPercent = Number(percent);
  if (Number.isNaN(finalPercent) || finalPercent < 0 || finalPercent > 100) {
    return res.status(400).json({ error: 'percent must be between 0 and 100' });
  }

  const id = crypto.randomUUID();
  await sql`
    INSERT INTO crusade_default_fees (id, name, guild_name, percent)
    VALUES (${id}, ${name.trim()}, ${guildName || null}, ${finalPercent})
  `;
  const { rows } = await sql`SELECT * FROM crusade_default_fees WHERE id = ${id}`;
  await logActivity(req, {
    action: 'create',
    entityType: 'crusade_default_fee',
    entityId: id,
    description: `Added a standing ${finalPercent}% default fee for "${name.trim()}" (applies to new teams going forward)`,
    after: { name: name.trim(), guildName: guildName || null, percent: finalPercent },
  });
  res.status(201).json(serializeCrusadeDefaultFee(rows[0]));
});

// Same manual escape hatch as PUT .../fees/:feeId, for the standing default
// fee template itself -- otherwise clicking "Apply Defaults" after a member
// rename that predates this fix (or that missed a whitespace/encoding
// mismatch) would keep re-adding the fee under its old, stale name.
app.put('/api/crusade-default-fees/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM crusade_default_fees WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'default fee not found' });

  const { name, guildName, percent } = req.body || {};
  let nextName = existing.name;
  let nextGuildName = existing.guild_name;
  let nextPercent = existing.percent;

  if (name !== undefined) {
    if (!name.trim()) return res.status(400).json({ error: 'name is required' });
    nextName = name.trim();
  }
  if (guildName !== undefined) nextGuildName = guildName || null;
  if (percent !== undefined) {
    const n = Number(percent);
    if (Number.isNaN(n) || n < 0 || n > 100) return res.status(400).json({ error: 'percent must be between 0 and 100' });
    nextPercent = n;
  }

  const { rows } = await sql`
    UPDATE crusade_default_fees SET name = ${nextName}, guild_name = ${nextGuildName}, percent = ${nextPercent}
    WHERE id = ${req.params.id}
    RETURNING *
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'crusade_default_fee',
    entityId: req.params.id,
    description: `Updated the standing default fee for "${existing.name}"`,
    before: { name: existing.name, guildName: existing.guild_name, percent: existing.percent },
    after: { name: nextName, guildName: nextGuildName, percent: nextPercent },
  });
  res.json(serializeCrusadeDefaultFee(rows[0]));
});

app.delete('/api/crusade-default-fees/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT name, percent FROM crusade_default_fees WHERE id = ${req.params.id}`;
  const { rowCount } = await sql`DELETE FROM crusade_default_fees WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'default fee not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'crusade_default_fee',
    entityId: req.params.id,
    description: `Removed the standing default fee for "${existingRows[0]?.name}"`,
    before: existingRows[0] ? { name: existingRows[0].name, percent: existingRows[0].percent } : undefined,
  });
  res.status(204).end();
});

app.get('/api/crusades', async (req, res) => {
  const { rows } = await sql`
    SELECT c.id, c.name, c.event_date, c.created_at,
      (SELECT COUNT(*)::int FROM crusade_participants p WHERE p.crusade_id = c.id) AS participant_count,
      (
        -- Sum each of this crusade's teams' own (post-fee, zeroed-if-lost)
        -- pool -- mirrors the client-side math so this matches what the
        -- Team List and Guild Salary page actually pay out in total.
        SELECT COALESCE(SUM(
          CASE WHEN ct.result IN ('lose', 'lose_bid', 'lose_fight', 'no_bid_lose') THEN 0
               ELSE ct.diamond_reward * GREATEST(0, 1 - (CASE WHEN wide.pct > 0 THEN wide.pct ELSE COALESCE(feesum.total_pct, 0) END) / 100)
          END
        ), 0)
        FROM crusade_teams ct
        LEFT JOIN (SELECT team_id, SUM(percent) AS total_pct FROM crusade_fees GROUP BY team_id) feesum
          ON feesum.team_id = ct.id
        CROSS JOIN (SELECT COALESCE(SUM(percent), 0) AS pct FROM crusade_fees WHERE crusade_id = c.id AND crusade_wide) wide
        WHERE ct.crusade_id = c.id
      ) AS net_diamond_reward,
      (
        -- The diamonds management fees actually took off the top -- same
        -- zeroed-if-lost rule as net_diamond_reward, just the other half of
        -- that same split (diamond_reward - net_diamond_reward per team).
        SELECT COALESCE(SUM(
          CASE WHEN ct.result IN ('lose', 'lose_bid', 'lose_fight', 'no_bid_lose') THEN 0
               ELSE ct.diamond_reward * LEAST(1, (CASE WHEN wide.pct > 0 THEN wide.pct ELSE COALESCE(feesum.total_pct, 0) END) / 100)
          END
        ), 0)
        FROM crusade_teams ct
        LEFT JOIN (SELECT team_id, SUM(percent) AS total_pct FROM crusade_fees GROUP BY team_id) feesum
          ON feesum.team_id = ct.id
        CROSS JOIN (SELECT COALESCE(SUM(percent), 0) AS pct FROM crusade_fees WHERE crusade_id = c.id AND crusade_wide) wide
        WHERE ct.crusade_id = c.id
      ) AS fee_diamonds
    FROM crusades c
    ORDER BY c.created_at DESC
  `;
  res.json(
    rows.map((r) => ({
      ...serializeCrusade(r),
      participantCount: r.participant_count,
      netDiamondReward: Number(r.net_diamond_reward),
      feeDiamonds: Number(r.fee_diamonds),
    }))
  );
});

// Crusade-wide management fees every new crusade starts with. The IGN's
// exact spelling and guild are looked up (case-insensitive) from Growth Rate,
// then the Member List, so the fee lands on their real record; still
// removable per crusade from the Crusade-wide Management Fee panel.
const STANDING_CRUSADE_FEES = [{ name: 'Suszane', percent: 10 }];

async function seedStandingCrusadeFees(crusadeId) {
  for (const fee of STANDING_CRUSADE_FEES) {
    const { rows: growth } = await sql`
      SELECT ign AS name, guild_name FROM growth_submissions
      WHERE LOWER(TRIM(ign)) = LOWER(${fee.name}) ORDER BY updated_at DESC LIMIT 1
    `;
    const { rows: member } = growth.length ? { rows: [] } : await sql`
      SELECT name, guild_name FROM sovereign_members WHERE LOWER(TRIM(name)) = LOWER(${fee.name}) LIMIT 1
    `;
    const match = growth[0] || member[0];
    await sql`
      INSERT INTO crusade_fees (id, crusade_id, team_id, name, guild_name, percent, crusade_wide)
      VALUES (${crypto.randomUUID()}, ${crusadeId}, NULL, ${match?.name?.trim() || fee.name}, ${match?.guild_name || null}, ${fee.percent}, true)
    `;
  }
}

app.post('/api/crusades', async (req, res) => {
  const { name, eventDate } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });

  const id = crypto.randomUUID();
  await sql`INSERT INTO crusades (id, name, event_date) VALUES (${id}, ${name.trim()}, ${eventDate || null})`;
  const { rows } = await sql`SELECT id, name, event_date, created_at FROM crusades WHERE id = ${id}`;
  await logActivity(req, { action: 'create', entityType: 'crusade', entityId: id, description: `Created crusade "${name.trim()}"`, after: { name: name.trim() } });
  await seedStandingCrusadeFees(id);
  res.status(201).json({ ...serializeCrusade(rows[0]), participantCount: 0, netDiamondReward: 0, feeDiamonds: 0 });
});

app.get('/api/crusades/:id/member-standing', async (req, res) => {
  const standing = await computeCrusadeMemberStanding(req.params.id);
  res.json(Array.from(standing.values()));
});

// Growth Rate is the source of truth for each member's guild: brings the
// stored guild on crusade rosters (rows not yet Paid), attendance and the
// Member List in line with it -- catches changes made before edits synced
// (and Discord reposts with a new guild). Matches by name, case-insensitive;
// if one IGN somehow has several submissions, the latest wins. Pass a
// crusadeId to only touch that crusade's roster.
async function syncGuildsFromGrowth(crusadeId) {
  if (crusadeId) {
    await sql`
      UPDATE crusade_participants p SET guild_name = g.guild_name
      FROM (SELECT DISTINCT ON (LOWER(TRIM(ign))) LOWER(TRIM(ign)) AS k, guild_name FROM growth_submissions WHERE guild_name IS NOT NULL ORDER BY LOWER(TRIM(ign)), updated_at DESC) g
      WHERE p.crusade_id = ${crusadeId} AND p.paid = false AND LOWER(TRIM(p.name)) = g.k AND p.guild_name IS DISTINCT FROM g.guild_name
    `;
    return;
  }
  await sql`
    UPDATE crusade_participants p SET guild_name = g.guild_name
    FROM (SELECT DISTINCT ON (LOWER(TRIM(ign))) LOWER(TRIM(ign)) AS k, guild_name FROM growth_submissions WHERE guild_name IS NOT NULL ORDER BY LOWER(TRIM(ign)), updated_at DESC) g
    WHERE p.paid = false AND LOWER(TRIM(p.name)) = g.k AND p.guild_name IS DISTINCT FROM g.guild_name
  `;
  await sql`
    UPDATE world_boss_attendees a SET guild_name = g.guild_name
    FROM (SELECT DISTINCT ON (LOWER(TRIM(ign))) LOWER(TRIM(ign)) AS k, guild_name FROM growth_submissions WHERE guild_name IS NOT NULL ORDER BY LOWER(TRIM(ign)), updated_at DESC) g
    WHERE LOWER(TRIM(a.member_name)) = g.k AND a.guild_name IS DISTINCT FROM g.guild_name
  `;
  await sql`
    UPDATE sovereign_members m SET guild_name = g.guild_name, updated_at = now()
    FROM (SELECT DISTINCT ON (LOWER(TRIM(ign))) LOWER(TRIM(ign)) AS k, guild_name FROM growth_submissions WHERE guild_name IS NOT NULL ORDER BY LOWER(TRIM(ign)), updated_at DESC) g
    WHERE LOWER(TRIM(m.name)) = g.k AND m.guild_name IS DISTINCT FROM g.guild_name
  `;
}

app.get('/api/crusades/:id', async (req, res) => {
  const { rows } = await sql`SELECT id, name, event_date, created_at FROM crusades WHERE id = ${req.params.id}`;
  const crusade = rows[0];
  if (!crusade) return res.status(404).json({ error: 'crusade not found' });
  await syncGuildsFromGrowth(req.params.id).catch((err) => console.error('guild sync failed', err));
  // Also closes gaps left by teams removed before deleting renumbered them.
  await compactCrusadeTeamNumbers(req.params.id).catch((err) => console.error('team renumber failed', err));

  const { rows: participantRows } = await sql`
    SELECT * FROM crusade_participants WHERE crusade_id = ${req.params.id} ORDER BY party_number ASC, party_slot ASC, created_at ASC
  `;
  const { rows: teamRows } = await sql`SELECT * FROM crusade_teams WHERE crusade_id = ${req.params.id} ORDER BY team_number ASC`;
  const { rows: itemRows } = await sql`
    SELECT i.* FROM crusade_items i JOIN crusade_teams t ON t.id = i.team_id WHERE t.crusade_id = ${req.params.id} ORDER BY i.created_at ASC
  `;
  const { rows: feeRows } = await sql`
    SELECT f.* FROM crusade_fees f JOIN crusade_teams t ON t.id = f.team_id WHERE t.crusade_id = ${req.params.id} ORDER BY f.created_at ASC
  `;
  const { rows: mercenaryRows } = await sql`SELECT * FROM crusade_mercenaries WHERE crusade_id = ${req.params.id} ORDER BY party_slot ASC, created_at ASC`;
  const { rows: crusadeFeeRows } = await sql`
    SELECT * FROM crusade_fees WHERE crusade_id = ${req.params.id} AND crusade_wide ORDER BY created_at ASC
  `;

  const itemsByTeam = new Map();
  itemRows.forEach((r) => {
    if (!itemsByTeam.has(r.team_id)) itemsByTeam.set(r.team_id, []);
    itemsByTeam.get(r.team_id).push(serializeCrusadeItem(r));
  });
  const feesByTeam = new Map();
  feeRows.forEach((r) => {
    if (!feesByTeam.has(r.team_id)) feesByTeam.set(r.team_id, []);
    feesByTeam.get(r.team_id).push(serializeCrusadeFee(r));
  });

  // Each team traces its own area's capture history, so a crusade with
  // multiple Defense-win teams defending different areas can have a
  // different bonus source per team.
  const teams = [];
  for (const t of teamRows) {
    const { lastTeam, bidders: lastTeamBidders } = await getAreaCaptureBidders(crusade, t);
    teams.push({
      ...serializeCrusadeTeam(t),
      items: itemsByTeam.get(t.id) || [],
      fees: feesByTeam.get(t.id) || [],
      lastTeam,
      lastTeamBidders,
    });
  }

  res.json({
    ...serializeCrusade(crusade),
    participants: participantRows.map(serializeCrusadeParticipant),
    teams,
    crusadeFees: crusadeFeeRows.map(serializeCrusadeFee),
    mercenaries: mercenaryRows.map(serializeCrusadeMercenary),
  });
});

app.put('/api/crusades/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT id, name, event_date, created_at FROM crusades WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'crusade not found' });

  const { name, eventDate } = req.body || {};
  let nextName = existing.name;
  let nextEventDate = existing.event_date;

  if (name !== undefined) {
    if (!name.trim()) return res.status(400).json({ error: 'name cannot be empty' });
    nextName = name.trim();
  }
  if (eventDate !== undefined) nextEventDate = eventDate || null;

  const { rows } = await sql`
    UPDATE crusades SET name = ${nextName}, event_date = ${nextEventDate}
    WHERE id = ${req.params.id}
    RETURNING id, name, event_date, created_at
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'crusade',
    entityId: req.params.id,
    description: `Updated crusade "${rows[0].name}"`,
    before: serializeCrusade(existing),
    after: serializeCrusade(rows[0]),
  });
  res.json(serializeCrusade(rows[0]));
});

app.put('/api/crusades/:id/teams/:teamNumber', async (req, res) => {
  const teamNumber = Number(req.params.teamNumber);
  if (!Number.isInteger(teamNumber) || teamNumber < 1) return res.status(400).json({ error: 'invalid team number' });

  const { rows: crusadeRows } = await sql`SELECT id FROM crusades WHERE id = ${req.params.id}`;
  if (!crusadeRows.length) return res.status(404).json({ error: 'crusade not found' });

  const existing = await ensureCrusadeTeam(req.params.id, teamNumber);

  const { warType, stance, area, areaNumber, leader, result, diamondReward, attendancePct, notes } = req.body || {};
  let nextWarType = existing.war_type;
  let nextStance = existing.stance;
  let nextArea = existing.area;
  let nextAreaNumber = existing.area_number ?? null;
  let nextLeader = existing.leader;
  let nextResult = existing.result;
  let nextDiamondReward = existing.diamond_reward;
  let nextAttendancePct = existing.attendance_pct;
  let nextNotes = existing.notes;

  if (warType !== undefined) nextWarType = warType || null;
  if (stance !== undefined) nextStance = stance || null;
  if (area !== undefined) nextArea = area || null;
  if (areaNumber !== undefined) {
    const n = areaNumber === null || areaNumber === '' ? null : Number(areaNumber);
    if (n !== null && (!Number.isInteger(n) || n < 0)) return res.status(400).json({ error: 'areaNumber must be a whole number' });
    nextAreaNumber = n;
  }
  if (leader !== undefined) nextLeader = leader || null;
  if (result !== undefined) {
    if (result && !CRUSADE_TEAM_RESULTS.includes(result)) return res.status(400).json({ error: `result must be one of: ${CRUSADE_TEAM_RESULTS.join(', ')}` });
    nextResult = result || 'pending';
  }
  if (diamondReward !== undefined) {
    const n = Number(diamondReward);
    if (Number.isNaN(n) || n < 0) return res.status(400).json({ error: 'diamondReward must be a non-negative number' });
    nextDiamondReward = n;
  }
  if (attendancePct !== undefined) {
    const n = Number(attendancePct);
    if (Number.isNaN(n) || n < 0 || n > 100) return res.status(400).json({ error: 'attendancePct must be between 0 and 100' });
    nextAttendancePct = n;
  }
  if (notes !== undefined) nextNotes = notes || null;

  const { rows } = await sql`
    UPDATE crusade_teams SET
      war_type = ${nextWarType}, stance = ${nextStance}, area = ${nextArea}, area_number = ${nextAreaNumber}, leader = ${nextLeader},
      result = ${nextResult}, diamond_reward = ${nextDiamondReward}, attendance_pct = ${nextAttendancePct}, notes = ${nextNotes}
    WHERE id = ${existing.id}
    RETURNING *
  `;
  // Lost in bidding: the war never happened, so nobody could have entered --
  // everyone lined up on this team counts as present (no absences). Only on
  // the switch to Lose in Bidding, so un-ticking someone afterwards sticks.
  if (CRUSADE_ALL_PRESENT_RESULTS.includes(nextResult) && !CRUSADE_ALL_PRESENT_RESULTS.includes(existing.result)) {
    await sql`UPDATE crusade_participants SET attended = true WHERE crusade_id = ${req.params.id} AND party_number = ${teamNumber}`;
  }
  // No Bidding Required / Lose in Fight: everyone on the team counts as a
  // Max Bid bidder (Defense teams can't bid, so they're left alone). Only on
  // the switch, so un-ticking someone afterwards sticks.
  if (CRUSADE_MAX_BID_RESULTS.includes(nextResult) && !CRUSADE_MAX_BID_RESULTS.includes(existing.result) && nextStance !== 'Defense') {
    await sql`UPDATE crusade_participants SET gold_bid = ${CRUSADE_MAX_BID} WHERE crusade_id = ${req.params.id} AND party_number = ${teamNumber}`;
  }
  await logActivity(req, {
    action: 'update',
    entityType: 'crusade_team',
    entityId: rows[0].id,
    description: `Updated Team ${teamNumber} details`,
    before: serializeCrusadeTeam(existing),
    after: serializeCrusadeTeam(rows[0]),
  });
  res.json(serializeCrusadeTeam(rows[0]));
});

// Moves diamonds from one team's reward pool to another's -- e.g. paying a
// member out of a different team's pot than the one they're rostered on.
// Manual diamonds alone can't do this: they only carve a guaranteed amount
// off a team's *own* diamond_reward and hand it to one of that same team's
// participants, so crediting a recipient on team B never actually debits
// team A. Moving diamond_reward itself between the two teams (in one
// transaction, so a mid-flight failure can't debit one side without
// crediting the other) keeps the crusade-wide total conserved.
app.post('/api/crusades/:id/teams/:teamNumber/transfer-diamonds', async (req, res) => {
  const fromTeamNumber = Number(req.params.teamNumber);
  if (!Number.isInteger(fromTeamNumber) || fromTeamNumber < 1) return res.status(400).json({ error: 'invalid team number' });

  const toTeamNumber = Number(req.body?.toTeamNumber);
  const amount = Number(req.body?.amount);
  if (!Number.isInteger(toTeamNumber) || toTeamNumber < 1) return res.status(400).json({ error: 'invalid destination team number' });
  if (toTeamNumber === fromTeamNumber) return res.status(400).json({ error: 'cannot transfer a team\'s diamonds to itself' });
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'amount must be a positive number' });

  const { rows: crusadeRows } = await sql`SELECT id FROM crusades WHERE id = ${req.params.id}`;
  if (!crusadeRows.length) return res.status(404).json({ error: 'crusade not found' });

  const fromTeam = await ensureCrusadeTeam(req.params.id, fromTeamNumber);
  const toTeam = await ensureCrusadeTeam(req.params.id, toTeamNumber);
  if (Number(fromTeam.diamond_reward) < amount) {
    return res.status(400).json({ error: `Team ${fromTeamNumber} only has ${fromTeam.diamond_reward} diamonds to transfer` });
  }

  const [fromResult, toResult] = await sqlTransaction([
    sql`UPDATE crusade_teams SET diamond_reward = diamond_reward - ${amount} WHERE id = ${fromTeam.id} RETURNING *`,
    sql`UPDATE crusade_teams SET diamond_reward = diamond_reward + ${amount} WHERE id = ${toTeam.id} RETURNING *`,
  ]);
  const updatedFrom = fromResult.rows[0];
  const updatedTo = toResult.rows[0];

  await logActivity(req, {
    action: 'update',
    entityType: 'crusade_team',
    entityId: updatedFrom.id,
    description: `Transferred ${amount} diamonds from Team ${fromTeamNumber} to Team ${toTeamNumber}`,
    before: serializeCrusadeTeam(fromTeam),
    after: serializeCrusadeTeam(updatedFrom),
  });
  await logActivity(req, {
    action: 'update',
    entityType: 'crusade_team',
    entityId: updatedTo.id,
    description: `Received ${amount} diamonds from Team ${fromTeamNumber} into Team ${toTeamNumber}`,
    before: serializeCrusadeTeam(toTeam),
    after: serializeCrusadeTeam(updatedTo),
  });

  res.json({ from: serializeCrusadeTeam(updatedFrom), to: serializeCrusadeTeam(updatedTo) });
});

// Renumbers a crusade's teams 1..N with no gaps (e.g. after Team 1 is
// removed, Teams 2 and 3 become 1 and 2). A team is any number with a
// crusade_teams row or participants on it; both move together. Going up in
// order means each target number is already free, so UNIQUE never trips.
async function compactCrusadeTeamNumbers(crusadeId) {
  const { rows } = await sql`
    SELECT team_number AS n FROM crusade_teams WHERE crusade_id = ${crusadeId}
    UNION
    SELECT party_number AS n FROM crusade_participants WHERE crusade_id = ${crusadeId}
    ORDER BY n ASC
  `;
  let changed = 0;
  for (let i = 0; i < rows.length; i++) {
    const from = Number(rows[i].n);
    const to = i + 1;
    if (from === to) continue;
    await sql`UPDATE crusade_teams SET team_number = ${to} WHERE crusade_id = ${crusadeId} AND team_number = ${from}`;
    await sql`UPDATE crusade_participants SET party_number = ${to} WHERE crusade_id = ${crusadeId} AND party_number = ${from}`;
    changed++;
  }
  return changed;
}

// Removing a team clears its roster (participants are keyed by party_number,
// not a foreign key to crusade_teams, so they don't cascade-delete on their
// own) plus its crusade_teams row -- which does cascade-delete that team's
// own items and fees.
app.delete('/api/crusades/:id/teams/:teamNumber', async (req, res) => {
  const teamNumber = Number(req.params.teamNumber);
  if (!Number.isInteger(teamNumber) || teamNumber < 1) return res.status(400).json({ error: 'invalid team number' });

  const { rows: crusadeRows } = await sql`SELECT id FROM crusades WHERE id = ${req.params.id}`;
  if (!crusadeRows.length) return res.status(404).json({ error: 'crusade not found' });

  const { rows: participantRows } = await sql`
    SELECT id FROM crusade_participants WHERE crusade_id = ${req.params.id} AND party_number = ${teamNumber}
  `;
  await sql`DELETE FROM crusade_participants WHERE crusade_id = ${req.params.id} AND party_number = ${teamNumber}`;
  await sql`DELETE FROM crusade_teams WHERE crusade_id = ${req.params.id} AND team_number = ${teamNumber}`;
  await compactCrusadeTeamNumbers(req.params.id);

  await logActivity(req, {
    action: 'delete',
    entityType: 'crusade_team',
    entityId: `${req.params.id}:${teamNumber}`,
    description: `Removed Team ${teamNumber} and its ${participantRows.length} participant${participantRows.length === 1 ? '' : 's'} from crusade`,
  });
  res.status(204).end();
});

// Clear Roster: removes every participant on one team but keeps the team
// itself (war type, stance, reward, items, fees) -- unlike removing the team.
app.delete('/api/crusades/:id/teams/:n/participants', async (req, res) => {
  const teamNumber = Number(req.params.n);
  if (!Number.isInteger(teamNumber) || teamNumber < 1) return res.status(400).json({ error: 'invalid team number' });
  const { rows: crusadeRows } = await sql`SELECT id FROM crusades WHERE id = ${req.params.id}`;
  if (!crusadeRows.length) return res.status(404).json({ error: 'crusade not found' });
  const { rowCount } = await sql`DELETE FROM crusade_participants WHERE crusade_id = ${req.params.id} AND party_number = ${teamNumber}`;
  await logActivity(req, {
    action: 'delete',
    entityType: 'crusade_participant',
    entityId: `${req.params.id}:${teamNumber}`,
    description: `Cleared Team ${teamNumber}'s roster (${rowCount} participant${rowCount === 1 ? '' : 's'})`,
  });
  res.json({ removed: rowCount });
});

app.delete('/api/crusades/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT name FROM crusades WHERE id = ${req.params.id}`;
  const { rowCount } = await sql`DELETE FROM crusades WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'crusade not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'crusade',
    entityId: req.params.id,
    description: `Deleted crusade "${existingRows[0]?.name}"`,
    before: existingRows[0] ? { name: existingRows[0].name } : undefined,
  });
  res.status(204).end();
});

app.post('/api/crusades/:id/teams/:teamNumber/items', async (req, res) => {
  const teamNumber = Number(req.params.teamNumber);
  const { rows: crusadeRows } = await sql`SELECT id FROM crusades WHERE id = ${req.params.id}`;
  if (!crusadeRows.length) return res.status(404).json({ error: 'crusade not found' });

  const { name, quantity } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  const finalQuantity = Number(quantity) || 0;
  if (finalQuantity < 0) return res.status(400).json({ error: 'quantity must be a non-negative number' });

  const team = await ensureCrusadeTeam(req.params.id, teamNumber);
  const id = crypto.randomUUID();
  await sql`INSERT INTO crusade_items (id, crusade_id, team_id, name, quantity) VALUES (${id}, ${req.params.id}, ${team.id}, ${name.trim()}, ${finalQuantity})`;
  const { rows } = await sql`SELECT * FROM crusade_items WHERE id = ${id}`;
  await logActivity(req, {
    action: 'create',
    entityType: 'crusade_item',
    entityId: id,
    description: `Added item "${name.trim()}" (${finalQuantity}) to Team ${teamNumber}`,
    after: { name: name.trim(), quantity: finalQuantity },
  });
  res.status(201).json(serializeCrusadeItem(rows[0]));
});

app.put('/api/crusades/:id/teams/:teamNumber/items/:itemId', async (req, res) => {
  const { rows: existingRows } = await sql`
    SELECT i.* FROM crusade_items i JOIN crusade_teams t ON t.id = i.team_id
    WHERE i.id = ${req.params.itemId} AND t.crusade_id = ${req.params.id} AND t.team_number = ${Number(req.params.teamNumber)}
  `;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'item not found' });

  const { name, quantity } = req.body || {};
  let nextName = existing.name;
  let nextQuantity = existing.quantity;
  if (name !== undefined) {
    if (!name.trim()) return res.status(400).json({ error: 'name cannot be empty' });
    nextName = name.trim();
  }
  if (quantity !== undefined) {
    const n = Number(quantity);
    if (Number.isNaN(n) || n < 0) return res.status(400).json({ error: 'quantity must be a non-negative number' });
    nextQuantity = n;
  }

  const { rows } = await sql`UPDATE crusade_items SET name = ${nextName}, quantity = ${nextQuantity} WHERE id = ${req.params.itemId} RETURNING *`;
  await logActivity(req, {
    action: 'update',
    entityType: 'crusade_item',
    entityId: req.params.itemId,
    description: `Updated item "${rows[0].name}"`,
    before: serializeCrusadeItem(existing),
    after: serializeCrusadeItem(rows[0]),
  });
  res.json(serializeCrusadeItem(rows[0]));
});

app.delete('/api/crusades/:id/teams/:teamNumber/items/:itemId', async (req, res) => {
  const { rows: existingRows } = await sql`
    SELECT i.name FROM crusade_items i JOIN crusade_teams t ON t.id = i.team_id
    WHERE i.id = ${req.params.itemId} AND t.crusade_id = ${req.params.id} AND t.team_number = ${Number(req.params.teamNumber)}
  `;
  if (!existingRows.length) return res.status(404).json({ error: 'item not found' });
  await sql`DELETE FROM crusade_items WHERE id = ${req.params.itemId}`;
  await logActivity(req, {
    action: 'delete',
    entityType: 'crusade_item',
    entityId: req.params.itemId,
    description: `Removed item "${existingRows[0]?.name}" from Team ${req.params.teamNumber}`,
    before: existingRows[0] ? { name: existingRows[0].name } : undefined,
  });
  res.status(204).end();
});

// Crusade-wide management fee: set once on the crusade, it takes `percent`
// off every winning team's reward (so 10% here = 10% of the whole crusade's
// diamonds, however many teams there are). Stored in crusade_fees with no
// team and crusade_wide = true.
app.post('/api/crusades/:id/fees', async (req, res) => {
  const { rows: crusadeRows } = await sql`SELECT id, name FROM crusades WHERE id = ${req.params.id}`;
  if (!crusadeRows.length) return res.status(404).json({ error: 'crusade not found' });

  const { name, guildName, percent } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  const finalPercent = Number(percent);
  if (Number.isNaN(finalPercent) || finalPercent < 0 || finalPercent > 100) {
    return res.status(400).json({ error: 'percent must be between 0 and 100' });
  }

  const id = crypto.randomUUID();
  await sql`
    INSERT INTO crusade_fees (id, crusade_id, team_id, name, guild_name, percent, crusade_wide)
    VALUES (${id}, ${req.params.id}, NULL, ${name.trim()}, ${guildName || null}, ${finalPercent}, true)
  `;
  const { rows } = await sql`SELECT * FROM crusade_fees WHERE id = ${id}`;
  await logActivity(req, {
    action: 'create',
    entityType: 'crusade_fee',
    entityId: id,
    description: `Added a ${finalPercent}% crusade-wide management fee for "${name.trim()}" on ${crusadeRows[0].name}`,
    after: { name: name.trim(), guildName: guildName || null, percent: finalPercent },
  });
  res.status(201).json(serializeCrusadeFee(rows[0]));
});

app.delete('/api/crusades/:id/fees/:feeId', async (req, res) => {
  const { rows } = await sql`
    DELETE FROM crusade_fees WHERE id = ${req.params.feeId} AND crusade_id = ${req.params.id} AND crusade_wide
    RETURNING name, percent
  `;
  if (!rows.length) return res.status(404).json({ error: 'fee not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'crusade_fee',
    entityId: req.params.feeId,
    description: `Removed the ${Number(rows[0].percent)}% crusade-wide management fee for "${rows[0].name}"`,
  });
  res.status(204).end();
});

app.post('/api/crusades/:id/teams/:teamNumber/fees', async (req, res) => {
  const teamNumber = Number(req.params.teamNumber);
  const { rows: crusadeRows } = await sql`SELECT id FROM crusades WHERE id = ${req.params.id}`;
  if (!crusadeRows.length) return res.status(404).json({ error: 'crusade not found' });

  const { name, guildName, percent } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  const finalPercent = Number(percent);
  if (Number.isNaN(finalPercent) || finalPercent < 0 || finalPercent > 100) {
    return res.status(400).json({ error: 'percent must be between 0 and 100' });
  }

  const team = await ensureCrusadeTeam(req.params.id, teamNumber);
  const id = crypto.randomUUID();
  await sql`
    INSERT INTO crusade_fees (id, crusade_id, team_id, name, guild_name, percent)
    VALUES (${id}, ${req.params.id}, ${team.id}, ${name.trim()}, ${guildName || null}, ${finalPercent})
  `;
  const { rows } = await sql`SELECT * FROM crusade_fees WHERE id = ${id}`;
  await logActivity(req, {
    action: 'create',
    entityType: 'crusade_fee',
    entityId: id,
    description: `Added a ${finalPercent}% management fee for "${name.trim()}" on Team ${teamNumber}`,
    after: { name: name.trim(), guildName: guildName || null, percent: finalPercent },
  });
  res.status(201).json(serializeCrusadeFee(rows[0]));
});

// Copies the current standing default fees (see crusade_default_fees) onto
// THIS specific team -- for teams that already existed before a default was
// added, since ensureCrusadeTeam only auto-seeds brand-new teams. Skips any
// default whose IGN (case-insensitive) is already on this team's fee list,
// so it's safe to click more than once.
app.post('/api/crusades/:id/teams/:teamNumber/apply-default-fees', async (req, res) => {
  const teamNumber = Number(req.params.teamNumber);
  const { rows: crusadeRows } = await sql`SELECT id FROM crusades WHERE id = ${req.params.id}`;
  if (!crusadeRows.length) return res.status(404).json({ error: 'crusade not found' });

  const team = await ensureCrusadeTeam(req.params.id, teamNumber);
  const { rows: existingFees } = await sql`SELECT name FROM crusade_fees WHERE team_id = ${team.id}`;
  const existingNames = new Set(existingFees.map((f) => f.name.trim().toLowerCase()));
  const { rows: defaults } = await sql`SELECT * FROM crusade_default_fees ORDER BY created_at ASC`;
  const toAdd = defaults.filter((d) => !existingNames.has(d.name.trim().toLowerCase()));

  const added = [];
  for (const d of toAdd) {
    const id = crypto.randomUUID();
    await sql`
      INSERT INTO crusade_fees (id, crusade_id, team_id, name, guild_name, percent)
      VALUES (${id}, ${req.params.id}, ${team.id}, ${d.name}, ${d.guild_name}, ${d.percent})
    `;
    const { rows } = await sql`SELECT * FROM crusade_fees WHERE id = ${id}`;
    added.push(serializeCrusadeFee(rows[0]));
  }

  if (added.length) {
    await logActivity(req, {
      action: 'update',
      entityType: 'crusade_fee',
      entityId: team.id,
      description: `Applied ${added.length} standing default fee${added.length === 1 ? '' : 's'} to Team ${teamNumber}`,
      after: { names: added.map((f) => f.name) },
    });
  }
  res.status(201).json(added);
});

// Manual escape hatch for a fee whose IGN drifted out of sync with the
// Member List (e.g. a rename that happened before the rename-cascade existed,
// or a name that technically differs in whitespace/encoding from the member
// row so the automatic cascade in PUT /api/sovereign-members/:id didn't match
// it) -- lets an admin fix it here directly instead of only through a rename.
app.put('/api/crusades/:id/teams/:teamNumber/fees/:feeId', async (req, res) => {
  const { rows: existingRows } = await sql`
    SELECT f.* FROM crusade_fees f JOIN crusade_teams t ON t.id = f.team_id
    WHERE f.id = ${req.params.feeId} AND t.crusade_id = ${req.params.id} AND t.team_number = ${Number(req.params.teamNumber)}
  `;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'fee not found' });

  const { name, guildName, percent } = req.body || {};
  let nextName = existing.name;
  let nextGuildName = existing.guild_name;
  let nextPercent = existing.percent;

  if (name !== undefined) {
    if (!name.trim()) return res.status(400).json({ error: 'name is required' });
    nextName = name.trim();
  }
  if (guildName !== undefined) nextGuildName = guildName || null;
  if (percent !== undefined) {
    const n = Number(percent);
    if (Number.isNaN(n) || n < 0 || n > 100) return res.status(400).json({ error: 'percent must be between 0 and 100' });
    nextPercent = n;
  }

  const { rows } = await sql`
    UPDATE crusade_fees SET name = ${nextName}, guild_name = ${nextGuildName}, percent = ${nextPercent}
    WHERE id = ${req.params.feeId}
    RETURNING *
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'crusade_fee',
    entityId: req.params.feeId,
    description: `Updated the management fee for "${existing.name}" on Team ${req.params.teamNumber}`,
    before: { name: existing.name, guildName: existing.guild_name, percent: existing.percent },
    after: { name: nextName, guildName: nextGuildName, percent: nextPercent },
  });
  res.json(serializeCrusadeFee(rows[0]));
});

app.delete('/api/crusades/:id/teams/:teamNumber/fees/:feeId', async (req, res) => {
  const { rows: existingRows } = await sql`
    SELECT f.name, f.percent FROM crusade_fees f JOIN crusade_teams t ON t.id = f.team_id
    WHERE f.id = ${req.params.feeId} AND t.crusade_id = ${req.params.id} AND t.team_number = ${Number(req.params.teamNumber)}
  `;
  if (!existingRows.length) return res.status(404).json({ error: 'fee not found' });
  await sql`DELETE FROM crusade_fees WHERE id = ${req.params.feeId}`;
  await logActivity(req, {
    action: 'delete',
    entityType: 'crusade_fee',
    entityId: req.params.feeId,
    description: `Removed the management fee for "${existingRows[0]?.name}" from Team ${req.params.teamNumber}`,
    before: existingRows[0] ? { name: existingRows[0].name, percent: existingRows[0].percent } : undefined,
  });
  res.status(204).end();
});

function serializeSovereignMember(row) {
  return { id: row.id, name: row.name, guildName: row.guild_name, position: row.position, updatedAt: row.updated_at };
}

// Keeps the master Member List (sovereign_members) in sync every time a
// crusade participant is saved — one row per unique name, always reflecting
// whichever guild/position was most recently entered for them. Never
// throws: a failure here shouldn't take down the participant save that
// triggered it.
async function upsertSovereignMember(name, guildName, position) {
  const trimmed = (name || '').trim();
  if (!trimmed) return;
  try {
    const { rows: existing } = await sql`SELECT id FROM sovereign_members WHERE LOWER(name) = LOWER(${trimmed})`;
    if (existing.length) {
      await sql`UPDATE sovereign_members SET name = ${trimmed}, guild_name = ${guildName || null}, position = ${position || null}, updated_at = now() WHERE id = ${existing[0].id}`;
    } else {
      await sql`INSERT INTO sovereign_members (id, name, guild_name, position) VALUES (${crypto.randomUUID()}, ${trimmed}, ${guildName || null}, ${position || null})`;
    }
  } catch (err) {
    console.error('upsertSovereignMember failed', err);
  }
}

app.get('/api/sovereign-members', async (req, res) => {
  await syncGuildsFromGrowth().catch((err) => console.error('guild sync failed', err));
  const { rows } = await sql`SELECT * FROM sovereign_members ORDER BY guild_name ASC NULLS LAST, LOWER(name) ASC`;
  res.json(rows.map(serializeSovereignMember));
});

// Renames a member on the master list -- also updates every crusade_participants
// and crusade_fees row that used the old name (fees store their IGN as their
// own denormalized name column, same as a roster row), so past rosters and
// management fees reflect the correction instead of the next participant
// save (upsertSovereignMember) re-creating the old name and fighting it.
app.put('/api/sovereign-members/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM sovereign_members WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'member not found' });

  const { name } = req.body || {};
  if (name === undefined || !name.trim()) return res.status(400).json({ error: 'name is required' });
  const trimmed = name.trim();

  const { rows: dupeRows } = await sql`
    SELECT id FROM sovereign_members WHERE LOWER(name) = LOWER(${trimmed}) AND id != ${req.params.id}
  `;
  if (dupeRows.length) return res.status(400).json({ error: `"${trimmed}" is already on the member list` });

  const { rows } = await sql`
    UPDATE sovereign_members SET name = ${trimmed}, updated_at = now() WHERE id = ${req.params.id} RETURNING *
  `;
  await sql`UPDATE crusade_participants SET name = ${trimmed} WHERE LOWER(TRIM(name)) = LOWER(TRIM(${existing.name}))`;
  await sql`UPDATE crusade_fees SET name = ${trimmed} WHERE LOWER(TRIM(name)) = LOWER(TRIM(${existing.name}))`;
  await sql`UPDATE crusade_default_fees SET name = ${trimmed} WHERE LOWER(TRIM(name)) = LOWER(TRIM(${existing.name}))`;

  await logActivity(req, {
    action: 'update',
    entityType: 'sovereign_member',
    entityId: req.params.id,
    description: `Renamed "${existing.name}" to "${trimmed}" on the Sovereign member list`,
    before: { name: existing.name },
    after: { name: trimmed },
  });
  res.json(serializeSovereignMember(rows[0]));
});

app.delete('/api/sovereign-members/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT name FROM sovereign_members WHERE id = ${req.params.id}`;
  const { rowCount } = await sql`DELETE FROM sovereign_members WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'member not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'sovereign_member',
    entityId: req.params.id,
    description: `Removed "${existingRows[0]?.name}" from the Sovereign member list`,
    before: existingRows[0] ? { name: existingRows[0].name } : undefined,
  });
  res.status(204).end();
});

// ---------- Growth Rate submissions (populated by the Discord bot) ----------

function serializeGrowthSubmission(row) {
  return {
    id: row.id,
    ign: row.ign,
    class: row.class,
    guildName: row.guild_name,
    lampLevel: row.lamp_level,
    growthRate: row.growth_rate === null || row.growth_rate === undefined ? null : Number(row.growth_rate),
    discordUsername: row.discord_username,
    imageContentType: row.image_content_type,
    active: row.active !== false, // everyone is active unless an admin marks them inactive
    defenseOnly: row.defense_only === true, // only deployed on Defense teams
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Appends one entry to a player's Growth Rate history (see
// growth_rate_history in lib/db.js). Never fails the request it's part of.
//
// imageBuffer is that post's own screenshot (none for an edit, which never
// changes the screenshot). It's shrunk to at most 1280px JPEG first, since
// history keeps every post's screenshot rather than just the latest; if
// shrinking isn't possible the original is kept.
async function shrinkHistoryImage(buffer, contentType) {
  if (!buffer) return { buffer: null, contentType: null };
  try {
    const sharp = require('sharp');
    const out = await sharp(buffer)
      .rotate()
      .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 75 })
      .toBuffer();
    return out.length < buffer.length ? { buffer: out, contentType: 'image/jpeg' } : { buffer, contentType };
  } catch (err) {
    console.error('shrinkHistoryImage failed, keeping original', err);
    return { buffer, contentType };
  }
}
async function recordGrowthHistory({ ign, className, guildName, lampLevel, growthRate, action, recordedBy, imageBuffer, imageContentType }) {
  try {
    const image = await shrinkHistoryImage(imageBuffer, imageContentType);
    await sql`
      INSERT INTO growth_rate_history (id, ign, class, guild_name, lamp_level, growth_rate, action, recorded_by, image_data, image_content_type)
      VALUES (${crypto.randomUUID()}, ${ign}, ${className ?? null}, ${guildName ?? null}, ${lampLevel ?? null}, ${growthRate ?? null}, ${action}, ${recordedBy ?? null}, ${image.buffer}, ${image.contentType})
    `;
  } catch (err) {
    console.error('recordGrowthHistory failed', err);
  }
}

// Every history entry, oldest first, without screenshots -- small enough to
// send whole; the page groups it per player (with the same spelling-variant
// folding as the rest of the app).
app.get('/api/growth-history', async (req, res) => {
  const { rows } = await sql`
    SELECT id, ign, class, guild_name, lamp_level, growth_rate, action, recorded_by, recorded_at, (image_data IS NOT NULL) AS has_image
    FROM growth_rate_history ORDER BY recorded_at ASC
  `;
  res.json(
    rows.map((r) => ({
      id: r.id,
      hasImage: r.has_image === true,
      ign: r.ign,
      class: r.class,
      guildName: r.guild_name,
      lampLevel: r.lamp_level,
      growthRate: r.growth_rate === null ? null : Number(r.growth_rate),
      action: r.action,
      recordedBy: r.recorded_by,
      recordedAt: r.recorded_at,
    }))
  );
});

// One history entry's screenshot. History never changes once written, so
// it can be cached for a long time.
app.get('/api/growth-history/:id/image', async (req, res) => {
  // ?thumb=1: the small picture for the history list (lib/thumbs.js).
  if (req.query.thumb) {
    return sendThumb(res, `history:${req.params.id}`, async () =>
      (await sql`SELECT image_data FROM growth_rate_history WHERE id = ${req.params.id}`).rows[0]?.image_data);
  }
  const { rows } = await sql`SELECT image_data, image_content_type FROM growth_rate_history WHERE id = ${req.params.id}`;
  const row = rows[0];
  if (!row || !row.image_data) return res.status(204).end();
  res.set('Content-Type', row.image_content_type || 'image/jpeg');
  res.set('Cache-Control', 'private, max-age=604800');
  res.send(row.image_data);
});

// The server-side guild check: the guilds ticked for Growth Rate on
// Manage Guilds (lib/guilds.js), the same list /uniongr offers.

// The Volcano Lamp only goes up to +25.
const GROWTH_LAMP_MIN = 1;
const GROWTH_LAMP_MAX = 25;
function isValidLampLevel(n) {
  return Number.isInteger(n) && n >= GROWTH_LAMP_MIN && n <= GROWTH_LAMP_MAX;
}

function requireGrowthBotSecret(req, res) {
  const expected = process.env.GROWTH_BOT_SECRET;
  if (!expected || req.headers['x-bot-secret'] !== expected) {
    res.status(401).json({ error: 'unauthorized' });
    return false;
  }
  return true;
}

// Ranked by growth rate (highest first, unranked/never-set ones last), no
// image bytes -- the web page fetches each screenshot separately via
// GET .../:id/image so the list itself stays small.
app.get('/api/growth-submissions', async (req, res) => {
  const { rows } = await sql`
    SELECT id, ign, class, guild_name, lamp_level, growth_rate, discord_username, image_content_type, active, defense_only, created_at, updated_at
    FROM growth_submissions
    ORDER BY growth_rate DESC NULLS LAST, created_at DESC
  `;
  res.json(rows.map(serializeGrowthSubmission));
});

// Manual entry from the web UI (an admin/editor adding someone's stats
// directly instead of them running /uniongr) -- same table and same
// IGN-match-updates-in-place rule as the bot route, just gated by the
// normal cookie-session check instead of the bot secret.
app.post('/api/growth-submissions', async (req, res) => {
  const { ign, class: className, guildName, lampLevel, growthRate, imageBase64, imageContentType } = req.body || {};
  if (!ign || !ign.trim()) return res.status(400).json({ error: 'ign is required' });
  const ignTrimmed = ign.trim();

  // Only IGN is truly required -- an admin filling this in after someone
  // already posted their own /uniongr submission shouldn't have to re-type
  // everything just to nudge one field (e.g. a new lamp level). Anything
  // left blank falls back to whatever that existing record already has;
  // only a genuinely new IGN (no existing record to inherit from) needs
  // every field provided.
  const { rows: existingRows } = await sql`SELECT * FROM growth_submissions WHERE LOWER(ign) = LOWER(${ignTrimmed})`;
  const existing = existingRows[0] || null;

  const classFinal = className && className.trim() ? className.trim() : existing ? existing.class : null;
  if (!classFinal) return res.status(400).json({ error: 'class is required for a new IGN' });

  const guildFinal = guildName || (existing ? existing.guild_name : null);
  const growthGuilds = await getGrowthGuilds();
  if (guildFinal && !growthGuilds.includes(guildFinal)) {
    return res.status(400).json({ error: `guildName must be one of: ${growthGuilds.join(', ')}` });
  }
  if (!guildFinal) return res.status(400).json({ error: 'guildName is required for a new IGN' });

  let lampLevelFinal = existing ? existing.lamp_level : null;
  if (lampLevel !== undefined && lampLevel !== null && lampLevel !== '') {
    const n = Number(lampLevel);
    if (!isValidLampLevel(n)) return res.status(400).json({ error: `lampLevel must be an integer between ${GROWTH_LAMP_MIN} and ${GROWTH_LAMP_MAX}` });
    lampLevelFinal = n;
  }
  if (lampLevelFinal === null || lampLevelFinal === undefined) return res.status(400).json({ error: 'lampLevel is required for a new IGN' });

  let growthRateFinal = existing ? existing.growth_rate : null;
  if (growthRate !== undefined && growthRate !== null && growthRate !== '') {
    const n = Number(growthRate);
    if (!Number.isInteger(n) || n < 0) return res.status(400).json({ error: 'growthRate must be a non-negative integer' });
    growthRateFinal = n;
  }
  if (growthRateFinal === null || growthRateFinal === undefined) return res.status(400).json({ error: 'growthRate is required for a new IGN' });

  // Optional here (unlike the bot route) -- an admin adding/updating an
  // entry by hand shouldn't need a screenshot on hand just to fix a number.
  let imageBuffer = existing ? existing.image_data : null;
  let imageContentTypeFinal = existing ? existing.image_content_type : null;
  if (imageBase64 && imageContentType && imageContentType.startsWith('image/')) {
    try {
      imageBuffer = Buffer.from(imageBase64, 'base64');
      imageContentTypeFinal = imageContentType;
    } catch {
      return res.status(400).json({ error: 'imageBase64 could not be decoded' });
    }
  }

  const submitterLabel = `Added by ${req.currentUser.username}`;

  let rows;
  const isUpdate = !!existing;
  if (isUpdate) {
    ({ rows } = await sql`
      UPDATE growth_submissions SET
        ign = ${ignTrimmed},
        class = ${classFinal},
        guild_name = ${guildFinal},
        lamp_level = ${lampLevelFinal},
        growth_rate = ${growthRateFinal},
        image_data = ${imageBuffer},
        image_content_type = ${imageContentTypeFinal},
        discord_username = ${submitterLabel},
        updated_at = now()
      WHERE id = ${existing.id}
      RETURNING id, ign, class, guild_name, lamp_level, growth_rate, discord_username, image_content_type, active, defense_only, created_at, updated_at
    `);
  } else {
    const id = crypto.randomUUID();
    ({ rows } = await sql`
      INSERT INTO growth_submissions (id, discord_message_id, discord_user_id, discord_username, ign, class, guild_name, lamp_level, growth_rate, image_data, image_content_type)
      VALUES (${id}, ${crypto.randomUUID()}, ${'manual:' + req.currentUser.id}, ${submitterLabel}, ${ignTrimmed}, ${classFinal}, ${guildFinal}, ${lampLevelFinal}, ${growthRateFinal}, ${imageBuffer}, ${imageContentTypeFinal})
      RETURNING id, ign, class, guild_name, lamp_level, growth_rate, discord_username, image_content_type, active, defense_only, created_at, updated_at
    `);
  }
  await logActivity(req, {
    action: isUpdate ? 'update' : 'create',
    entityType: 'growth_submission',
    entityId: rows[0].id,
    description: `${isUpdate ? 'Updated' : 'Manually added'} a growth-rate entry for "${ignTrimmed}"`,
    after: { ign: ignTrimmed, class: classFinal, guildName: guildFinal, lampLevel: lampLevelFinal, growthRate: growthRateFinal },
  });
  await recordGrowthHistory({
    ign: ignTrimmed,
    className: classFinal,
    guildName: guildFinal,
    lampLevel: lampLevelFinal,
    growthRate: growthRateFinal,
    action: isUpdate ? 'update' : 'create',
    recordedBy: req.currentUser.username,
    // only a screenshot uploaded with this add belongs to this entry
    imageBuffer: imageBase64 ? imageBuffer : null,
    imageContentType: imageBase64 ? imageContentTypeFinal : null,
  });
  res.status(201).json(serializeGrowthSubmission(rows[0]));
});

const submissionThumbKey = (r) => `submission:${r.id}:${new Date(r.updated_at || r.created_at).toISOString()}`;

// Makes every Growth Rate thumbnail not made yet, one at a time, so the
// first visitor after a restart or a new screenshot doesn't wait for them.
// Run by server.js at start and every few minutes.
async function warmGrowthThumbs() {
  await ensureSchema();
  const { rows } = await sql`SELECT id, updated_at, created_at FROM growth_submissions WHERE image_data IS NOT NULL AND length(image_data) > 0`;
  let made = 0;
  for (const r of rows) {
    const key = submissionThumbKey(r);
    if (hasThumb(key)) continue;
    await getThumb(key, async () => (await sql`SELECT image_data FROM growth_submissions WHERE id = ${r.id}`).rows[0]?.image_data)
      .then(() => made++)
      .catch((err) => console.error(`Thumbnail for ${r.id} failed:`, err.message));
  }
  return made;
}
app.warmGrowthThumbs = warmGrowthThumbs;

app.get('/api/growth-submissions/:id/image', async (req, res) => {
  // ?thumb=1: the small picture for the list (lib/thumbs.js), keyed by
  // when the entry last changed, so a new screenshot gets a new thumbnail.
  if (req.query.thumb) {
    const { rows: meta } = await sql`SELECT updated_at, created_at FROM growth_submissions WHERE id = ${req.params.id}`;
    if (!meta.length) return res.status(204).end();
    return sendThumb(res, submissionThumbKey({ id: req.params.id, ...meta[0] }), async () =>
      (await sql`SELECT image_data FROM growth_submissions WHERE id = ${req.params.id}`).rows[0]?.image_data);
  }
  const { rows } = await sql`SELECT image_data, image_content_type FROM growth_submissions WHERE id = ${req.params.id}`;
  const row = rows[0];
  // No 404 -- a valid submission just made without a screenshot (an admin
  // add/edit, which no longer requires one) has no image at all, not a
  // missing-record error.
  if (!row || !row.image_data) return res.status(204).end();
  res.set('Content-Type', row.image_content_type);
  res.set('Cache-Control', 'private, max-age=86400');
  res.send(row.image_data);
});

// Shared by both bot routes below: checks a /uniongr body and returns
// either { error } or the cleaned-up values with the screenshot decoded.
async function parseBotGrowthBody(body) {
  const { discordMessageId, discordUserId, discordUsername, ign, class: className, guildName, lampLevel, growthRate, imageBase64, imageContentType } = body || {};
  if (
    !discordMessageId ||
    !discordUserId ||
    !ign ||
    !className ||
    !guildName ||
    lampLevel === undefined ||
    lampLevel === null ||
    growthRate === undefined ||
    growthRate === null ||
    !imageBase64 ||
    !imageContentType
  ) {
    return { error: 'discordMessageId, discordUserId, ign, class, guildName, lampLevel, growthRate, imageBase64, and imageContentType are all required' };
  }
  const growthGuilds = await getGrowthGuilds();
  if (!growthGuilds.includes(guildName)) {
    return { error: `guildName must be one of: ${growthGuilds.join(', ')}` };
  }
  const lampLevelNum = Number(lampLevel);
  if (!isValidLampLevel(lampLevelNum)) {
    return { error: `lampLevel must be an integer between ${GROWTH_LAMP_MIN} and ${GROWTH_LAMP_MAX}` };
  }
  const growthRateNum = Number(growthRate);
  if (!Number.isInteger(growthRateNum) || growthRateNum < 0) {
    return { error: 'growthRate must be a non-negative integer' };
  }
  if (!imageContentType.startsWith('image/')) {
    return { error: 'imageContentType must be an image type' };
  }

  let imageBuffer;
  try {
    imageBuffer = Buffer.from(imageBase64, 'base64');
  } catch {
    return { error: 'imageBase64 could not be decoded' };
  }
  return { discordMessageId, discordUserId, discordUsername, ignTrimmed: ign.trim(), className: className.trim(), guildName, lampLevelNum, growthRateNum, imageBuffer, imageContentType };
}

// Called by the Discord bot for every qualifying message (IGN + Class +
// screenshot) in the growth-rate channel -- upserts on discord_message_id so
// editing the original message (e.g. fixing a typo'd IGN) updates the same
// row instead of creating a duplicate.
app.post('/api/growth-submissions/bot', async (req, res) => {
  if (!requireGrowthBotSecret(req, res)) return;

  const parsed = await parseBotGrowthBody(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const { discordMessageId, discordUserId, discordUsername, ignTrimmed, className, guildName, lampLevelNum, growthRateNum, imageBuffer, imageContentType } = parsed;

  // Matched by exact IGN (case-insensitive) only. Matching by discord_user_id
  // was tried to catch a typo'd re-spelling of the same character, but one
  // Discord account can legitimately submit multiple *different* characters
  // (an alt, an officer submitting on someone's behalf, etc.) -- matching on
  // the account alone silently overwrote a different, real character's row
  // with an unrelated submission. A typo'd IGN needs a human to notice and
  // merge deliberately (or an admin can add a specific alias), not an
  // automatic match that can't tell "same character, respelled" apart from
  // "same person, different character."
  const { rows: existingByIgn } = await sql`SELECT id FROM growth_submissions WHERE LOWER(ign) = LOWER(${ignTrimmed})`;

  // Bot-driven submissions have no browser session, so logActivity's usual
  // req.currentUser is never set -- attribute the log entry to whichever
  // Discord member actually submitted it instead, tagged with role "bot" so
  // it reads distinctly from an admin's own edits in the log.
  const botUser = { id: null, username: discordUsername || 'Discord Bot', role: 'bot' };

  let rows;
  let isUpdate;
  if (existingByIgn.length) {
    isUpdate = true;
    ({ rows } = await sql`
      UPDATE growth_submissions SET
        discord_message_id = ${discordMessageId},
        discord_user_id = ${discordUserId},
        discord_username = ${discordUsername || null},
        ign = ${ignTrimmed},
        class = ${className.trim()},
        guild_name = ${guildName},
        lamp_level = ${lampLevelNum},
        growth_rate = ${growthRateNum},
        image_data = ${imageBuffer},
        image_content_type = ${imageContentType},
        updated_at = now()
      WHERE id = ${existingByIgn[0].id}
      RETURNING id, ign, class, guild_name, lamp_level, growth_rate, discord_username, image_content_type, active, defense_only, created_at, updated_at
    `);
  } else {
    isUpdate = false;
    const id = crypto.randomUUID();
    ({ rows } = await sql`
      INSERT INTO growth_submissions (id, discord_message_id, discord_user_id, discord_username, ign, class, guild_name, lamp_level, growth_rate, image_data, image_content_type)
      VALUES (${id}, ${discordMessageId}, ${discordUserId}, ${discordUsername || null}, ${ignTrimmed}, ${className.trim()}, ${guildName}, ${lampLevelNum}, ${growthRateNum}, ${imageBuffer}, ${imageContentType})
      RETURNING id, ign, class, guild_name, lamp_level, growth_rate, discord_username, image_content_type, active, defense_only, created_at, updated_at
    `);
  }
  await logActivity(req, {
    action: isUpdate ? 'update' : 'create',
    entityType: 'growth_submission',
    entityId: rows[0].id,
    description: `${isUpdate ? 'Updated' : 'Submitted'} a growth-rate entry for "${ignTrimmed}" via /uniongr`,
    user: botUser,
    after: { ign: ignTrimmed, class: className.trim(), guildName, lampLevel: lampLevelNum, growthRate: growthRateNum },
  });
  await recordGrowthHistory({
    ign: ignTrimmed,
    className: className.trim(),
    guildName,
    lampLevel: lampLevelNum,
    growthRate: growthRateNum,
    action: isUpdate ? 'update' : 'create',
    recordedBy: botUser.username,
    imageBuffer,
    imageContentType,
  });
  // Same rank order as the website's own leaderboard, IGN only (no growth
  // rate numbers) -- the bot uses this plus the count to post an
  // admin-facing ranked roster alongside the save confirmation, without a
  // second round-trip to compute it itself.
  const { rows: rankedRows } = await sql`SELECT ign FROM growth_submissions ORDER BY growth_rate DESC NULLS LAST, created_at DESC`;
  res.status(201).json({
    ...serializeGrowthSubmission(rows[0]),
    totalSubmissions: rankedRows.length,
    rankedIgns: rankedRows.map((r) => r.ign),
    isNewSubmission: !isUpdate,
  });
});

// Called by the bot when the source Discord message itself is deleted.
app.delete('/api/growth-submissions/bot/by-message/:discordMessageId', async (req, res) => {
  if (!requireGrowthBotSecret(req, res)) return;
  await sql`DELETE FROM growth_submissions WHERE discord_message_id = ${req.params.discordMessageId}`;
  res.status(204).end();
});

// /uniongr with "I changed my IGN" -- nothing is renamed yet; the whole
// submission waits in ign_change_requests for an admin to approve (see
// /api/ign-change-requests below). A second request for the same old IGN
// replaces the earlier pending one rather than piling up.
// The gateway bot (discord-bot/index.js) reads boss-name posts itself on
// the PC it runs on; it forwards one here only if it can't (see
// reviewAttendancePost: the screenshots are read and a Review is posted).
// Answers right away; the reading keeps running under waitUntil.
const DISCORD_CDN_HOSTS = ['cdn.discordapp.com', 'media.discordapp.net'];
const READ_DEADLINE_MS = 3 * 60 * 1000;
app.post('/api/attendance/bot/scan-message', async (req, res) => {
  if (!requireGrowthBotSecret(req, res)) return;
  const { channelId, messageId, content, imageUrls, authorName, authorId } = req.body || {};
  const isDiscordCdn = (u) => {
    try {
      const url = new URL(u);
      return url.protocol === 'https:' && DISCORD_CDN_HOSTS.includes(url.hostname);
    } catch {
      return false;
    }
  };
  if (!/^\d+$/.test(String(channelId)) || !/^\d+$/.test(String(messageId)) || !Array.isArray(imageUrls) || imageUrls.length > 10 || !imageUrls.every(isDiscordCdn)) {
    return res.status(400).json({ error: 'channelId, messageId and up to 10 Discord CDN imageUrls are required' });
  }
  res.status(202).json({ accepted: true });
  waitUntil(
    // No new screenshot after 3 minutes: one can take over a minute, and the
    // whole job has 5 (vercel.json maxDuration) -- see reviewAttendancePost.
    reviewAttendancePost({ channelId: String(channelId), messageId: String(messageId), content: String(content || ''), imageUrls, authorName: String(authorName || 'someone'), authorId: String(authorId || ''), deadline: Date.now() + READ_DEADLINE_MS })
      .then((outcome) => console.log(`attendance post ${messageId}: ${outcome}`))
      .catch((err) => console.error('attendance scan crashed:', err))
  );
});

// PC off: called every minute by an outside timer (cron-job.org) with the
// x-bot-secret header. Handles the attendance posts the PC bot hasn't (see
// watchAttendanceChannel): refuses single screenshots / missing boss names
// without reading anything; full posts wait for the PC bot (no Vercel CPU).
// Does nothing while the PC bot is online.
app.all('/api/attendance/bot/watch', (req, res) => {
  if (!requireGrowthBotSecret(req, res)) return;
  res.status(202).json({ accepted: true });
  waitUntil(
    watchAttendanceChannel({ postDeadlineMs: READ_DEADLINE_MS })
      .then((r) => { if (r.handled) console.log('attendance watch:', JSON.stringify(r)); })
      .catch((err) => console.error('attendance watch failed:', err))
  );
});

app.post('/api/growth-submissions/bot/ign-change', async (req, res) => {
  if (!requireGrowthBotSecret(req, res)) return;
  const parsed = await parseBotGrowthBody(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const oldIgn = String(req.body.oldIgn || '').trim();
  if (!oldIgn) return res.status(400).json({ error: 'oldIgn is required' });
  if (oldIgn.toLowerCase() === parsed.ignTrimmed.toLowerCase()) {
    return res.status(400).json({ error: `your old IGN and new IGN are both "${oldIgn}"` });
  }
  const { rows: knownRows } = await sql`
    SELECT TRIM(name) AS name FROM (
      SELECT ign AS name FROM growth_submissions
      UNION ALL SELECT member_name FROM world_boss_attendees
      UNION ALL SELECT name FROM crusade_participants
    ) n
    WHERE LOWER(TRIM(name)) = LOWER(${oldIgn})
    LIMIT 1
  `;
  const oldMatch = knownRows[0]?.name;
  if (!oldMatch) return res.status(400).json({ error: `"${oldIgn}" isn't on any of our lists -- pick your old IGN from the suggestions` });

  await sql`DELETE FROM ign_change_requests WHERE status = 'pending' AND LOWER(old_ign) = LOWER(${oldMatch})`;
  const id = crypto.randomUUID();
  await sql`
    INSERT INTO ign_change_requests (id, old_ign, ign, class, guild_name, lamp_level, growth_rate, image_data, image_content_type, discord_message_id, discord_user_id, discord_username, discord_channel_id)
    VALUES (${id}, ${oldMatch}, ${parsed.ignTrimmed}, ${parsed.className}, ${parsed.guildName}, ${parsed.lampLevelNum}, ${parsed.growthRateNum}, ${parsed.imageBuffer}, ${parsed.imageContentType}, ${parsed.discordMessageId}, ${parsed.discordUserId}, ${parsed.discordUsername || null}, ${req.body.channelId || null})
  `;
  await logActivity(req, {
    action: 'create',
    entityType: 'ign_change_request',
    entityId: id,
    description: `Asked to change IGN "${oldMatch}" to "${parsed.ignTrimmed}" via /uniongr (waiting for approval)`,
    user: { id: null, username: parsed.discordUsername || 'Discord Bot', role: 'bot' },
  });
  res.status(201).json({ id, oldIgn: oldMatch, ign: parsed.ignTrimmed });
});

// Pending IGN changes for the Growth Rate page, with what an admin needs
// to judge them: the old name's current Growth Rate entry (if it has one)
// and whether the same Discord account posted it.
app.get('/api/ign-change-requests', async (req, res) => {
  const { rows } = await sql`
    SELECT r.id, r.old_ign, r.ign, r.class, r.guild_name, r.lamp_level, r.growth_rate, r.discord_user_id, r.discord_username, r.created_at,
      o.id AS old_id, o.class AS old_class, o.guild_name AS old_guild_name, o.lamp_level AS old_lamp_level, o.growth_rate AS old_growth_rate,
      o.discord_user_id AS old_discord_user_id, o.discord_username AS old_discord_username, o.image_content_type AS old_image_content_type,
      (SELECT COUNT(*) FROM world_boss_attendees a WHERE LOWER(TRIM(a.member_name)) = LOWER(TRIM(r.old_ign))) AS old_attendance
    FROM ign_change_requests r
    LEFT JOIN growth_submissions o ON LOWER(TRIM(o.ign)) = LOWER(TRIM(r.old_ign))
    WHERE r.status = 'pending'
    ORDER BY r.created_at ASC
  `;
  res.json(
    rows.map((r) => ({
      id: r.id,
      oldIgn: r.old_ign,
      ign: r.ign,
      class: r.class,
      guildName: r.guild_name,
      lampLevel: r.lamp_level,
      growthRate: Number(r.growth_rate),
      discordUsername: r.discord_username,
      createdAt: r.created_at,
      oldAttendance: Number(r.old_attendance),
      old: r.old_id
        ? {
            id: r.old_id,
            class: r.old_class,
            guildName: r.old_guild_name,
            lampLevel: r.old_lamp_level,
            growthRate: r.old_growth_rate === null ? null : Number(r.old_growth_rate),
            discordUsername: r.old_discord_username,
            hasImage: !!r.old_image_content_type,
            sameDiscordAccount: r.old_discord_user_id === r.discord_user_id,
          }
        : null,
    }))
  );
});

app.get('/api/ign-change-requests/:id/image', async (req, res) => {
  // ?thumb=1: the small picture on the request card (lib/thumbs.js).
  if (req.query.thumb) {
    return sendThumb(res, `ign-change:${req.params.id}`, async () =>
      (await sql`SELECT image_data FROM ign_change_requests WHERE id = ${req.params.id} AND status = 'pending'`).rows[0]?.image_data);
  }
  const { rows } = await sql`SELECT image_data, image_content_type FROM ign_change_requests WHERE id = ${req.params.id}`;
  if (!rows.length) return res.status(404).end();
  res.set('Content-Type', rows[0].image_content_type);
  res.send(rows[0].image_data);
});

// Approve: the new stats land on the member's Growth Rate entry under the
// new IGN, and every record under the old IGN is renamed (same sync as an
// edit on the Growth Rate page). If both names already had their own
// entry -- the person already reposted under the new name -- the old one
// is folded in and removed.
// Tells Discord about a decided IGN change request and remembers that it
// did. Never throws: what fails is retried by announceMissedIgnDecisions.
async function announceAndMark(r) {
  try {
    await announceIgnDecision(r);
    await sql`UPDATE ign_change_requests SET announced_at = now() WHERE id = ${r.id}`;
  } catch (err) {
    console.error(`Could not announce the IGN change ${r.old_ign} → ${r.ign} (will retry):`, err.message);
  }
}

// Decided requests Discord never heard about (the bot was offline, or the
// website had no bot token): announced now. Run when the website starts
// and every few minutes (server.js).
async function announceMissedIgnDecisions() {
  await ensureSchema();
  const { rows } = await sql`
    SELECT id, old_ign, ign, status, discord_user_id, discord_channel_id FROM ign_change_requests
    WHERE status IN ('approved', 'rejected') AND announced_at IS NULL
    ORDER BY reviewed_at ASC
  `;
  for (const r of rows) await announceAndMark(r);
  return rows.length;
}
app.announceMissedIgnDecisions = announceMissedIgnDecisions;

// Kills whose Discord post should show the record's loot again (loot fixed
// on the site or by hand): the post is rewritten, then the row goes. Kept
// for 3 days while the post can't be found or edited (no bot token here).
async function refreshQueuedPosts() {
  await ensureSchema();
  await sql`DELETE FROM discord_post_refresh WHERE requested_at < now() - interval '3 days'`;
  const { rows } = await sql`SELECT schedule, boss, wall, requested_by FROM discord_post_refresh ORDER BY requested_at ASC`;
  let done = 0;
  for (const r of rows) {
    const schedule = WORLD_BOSS_SCHEDULES[r.schedule] ? r.schedule : 'world_boss';
    const boss = { schedule, label: WORLD_BOSS_SCHEDULES[schedule].label, boss: r.boss };
    try {
      if (!(await refreshKillPostLoot({ boss, wall: r.wall }, r.requested_by || 'admin'))) {
        console.error(`No Discord post found for ${r.boss} ${r.wall} (will retry).`);
        continue;
      }
      await sql`DELETE FROM discord_post_refresh WHERE boss = ${r.boss} AND wall = ${r.wall}`;
      done++;
    } catch (err) {
      console.error(`Could not update the Discord post for ${r.boss} ${r.wall} (will retry):`, err.message);
    }
  }
  return done;
}
app.refreshQueuedPosts = refreshQueuedPosts;

// Pending requests whose admin DM never went out: DMed now. Two minutes'
// grace so a request the bot is still DMing about isn't sent twice.
async function notifyMissedIgnRequests() {
  await ensureSchema();
  const { rows } = await sql`
    SELECT id, old_ign, ign, class, guild_name, lamp_level, growth_rate, discord_username FROM ign_change_requests
    WHERE status = 'pending' AND admin_notified_at IS NULL
      AND created_at < now() - interval '2 minutes' AND created_at > now() - interval '14 days'
    ORDER BY created_at ASC
  `;
  let sent = 0;
  for (const r of rows) {
    await notifyAdminsOfIgnRequest(r)
      .then(() => sent++)
      .catch((err) => console.error(`Could not DM the admins about ${r.old_ign} → ${r.ign} (will retry):`, err.message));
  }
  return sent;
}
app.notifyMissedIgnRequests = notifyMissedIgnRequests;

app.post('/api/ign-change-requests/:id/approve', async (req, res) => {
  // Claimed in one step, so a second click while this one is still working
  // gets "already handled" instead of renaming everything again.
  const { rows: reqRows } = await sql`
    UPDATE ign_change_requests SET status = 'approving' WHERE id = ${req.params.id} AND status = 'pending' RETURNING *
  `;
  const r = reqRows[0];
  if (!r) return res.status(404).json({ error: 'request not found or already handled' });
  try {
    await approveIgnChange(req, res, r);
  } catch (err) {
    await sql`UPDATE ign_change_requests SET status = 'pending' WHERE id = ${r.id} AND status = 'approving'`.catch(() => {});
    throw err;
  }
});

async function approveIgnChange(req, res, r) {

  const { rows: newRows } = await sql`SELECT id FROM growth_submissions WHERE LOWER(TRIM(ign)) = LOWER(TRIM(${r.ign}))`;
  const { rows: oldRows } = await sql`SELECT id FROM growth_submissions WHERE LOWER(TRIM(ign)) = LOWER(TRIM(${r.old_ign}))`;
  const targetId = newRows[0]?.id || oldRows[0]?.id;
  if (targetId) {
    await sql`
      UPDATE growth_submissions SET
        discord_message_id = ${r.discord_message_id},
        discord_user_id = ${r.discord_user_id},
        discord_username = ${r.discord_username},
        ign = ${r.ign},
        class = ${r.class},
        guild_name = ${r.guild_name},
        lamp_level = ${r.lamp_level},
        growth_rate = ${r.growth_rate},
        image_data = ${r.image_data},
        image_content_type = ${r.image_content_type},
        updated_at = now()
      WHERE id = ${targetId}
    `;
    for (const row of oldRows) if (row.id !== targetId) await sql`DELETE FROM growth_submissions WHERE id = ${row.id}`;
  } else {
    await sql`
      INSERT INTO growth_submissions (id, discord_message_id, discord_user_id, discord_username, ign, class, guild_name, lamp_level, growth_rate, image_data, image_content_type)
      VALUES (${crypto.randomUUID()}, ${r.discord_message_id}, ${r.discord_user_id}, ${r.discord_username}, ${r.ign}, ${r.class}, ${r.guild_name}, ${r.lamp_level}, ${r.growth_rate}, ${r.image_data}, ${r.image_content_type})
    `;
  }
  const synced = await syncMemberEverywhere({ oldName: r.old_ign, newName: r.ign, newGuild: r.guild_name });
  await recordGrowthHistory({
    ign: r.ign,
    className: r.class,
    guildName: r.guild_name,
    lampLevel: r.lamp_level,
    growthRate: Number(r.growth_rate),
    action: 'rename',
    recordedBy: req.currentUser.username,
    imageBuffer: r.image_data,
    imageContentType: r.image_content_type,
  });
  await sql`UPDATE ign_change_requests SET status = 'approved', reviewed_by = ${req.currentUser.username}, reviewed_at = now(), image_data = ''::bytea WHERE id = ${r.id}`;
  await logActivity(req, {
    action: 'update',
    entityType: 'ign_change_request',
    entityId: r.id,
    description: `Approved IGN change "${r.old_ign}" → "${r.ign}"${Object.keys(synced).length ? ` (updated ${describeSyncCounts(synced)})` : ''}`,
  });
  res.json({ oldIgn: r.old_ign, ign: r.ign, synced });
  await announceAndMark({ ...r, status: 'approved' });
}

app.post('/api/ign-change-requests/:id/reject', async (req, res) => {
  const { rows } = await sql`
    UPDATE ign_change_requests SET status = 'rejected', reviewed_by = ${req.currentUser.username}, reviewed_at = now(), image_data = ''::bytea
    WHERE id = ${req.params.id} AND status = 'pending'
    RETURNING id, old_ign, ign, status, discord_user_id, discord_channel_id
  `;
  if (!rows.length) return res.status(404).json({ error: 'request not found or already handled' });
  const r = rows[0];
  await logActivity(req, { action: 'update', entityType: 'ign_change_request', entityId: req.params.id, description: `Rejected IGN change "${r.old_ign}" → "${r.ign}"` });
  res.status(204).end();
  await announceAndMark(r);
});

// Manual edit from the web UI (e.g. fixing a typo'd IGN, or correcting the
// class/guild/lamp level someone got wrong on Discord) -- gated by the
// normal cookie-session/editor check like every other PUT in this app, not
// the bot secret. Doesn't touch the screenshot itself; re-submit on Discord
// (same message, edited) for that.
// Growth Rate is the master member list -- when an entry's IGN or guild is
// changed there, every other record that stores that member by name gets
// the same change, so nothing is left behind under the old spelling/guild:
//   - crusade rosters (crusade_participants)
//   - the crusade Member List (sovereign_members)
//   - World Boss / BF4 / Balthazard attendance (world_boss_attendees) and
//     its bonus points (world_boss_bonus_points) -> Points & Salary
//   - management fees (world_boss_management_fees)
//   - raffle winners (raffle_winners)
//   - the player's Growth Rate history (growth_rate_history)
// Names match case-insensitively (same rule as everywhere else). Salary
// payouts already sent keep their snapshot as it was paid. A guild change
// leaves crusade rows already marked Paid alone -- that payout was made
// under the old guild. Returns how many rows changed per table.
async function syncMemberEverywhere({ oldName, newName, newGuild }) {
  const renamed = oldName && newName && oldName !== newName;
  const target = renamed ? newName : oldName;
  const counts = {};
  const add = (k, r) => { if (r.rowCount) counts[k] = (counts[k] || 0) + r.rowCount; };
  if (renamed) {
    add('crusade', await sql`UPDATE crusade_participants SET name = ${newName} WHERE LOWER(TRIM(name)) = LOWER(TRIM(${oldName}))`);
    add('mercenaries', await sql`UPDATE crusade_mercenaries SET name = ${newName} WHERE LOWER(TRIM(name)) = LOWER(TRIM(${oldName}))`);
    add('attendance', await sql`UPDATE world_boss_attendees SET member_name = ${newName} WHERE LOWER(TRIM(member_name)) = LOWER(TRIM(${oldName}))`);
    add('bonusPoints', await sql`UPDATE world_boss_bonus_points SET member_name = ${newName} WHERE LOWER(TRIM(member_name)) = LOWER(TRIM(${oldName}))`);
    add('raffle', await sql`UPDATE raffle_winners SET member_name = ${newName} WHERE LOWER(TRIM(member_name)) = LOWER(TRIM(${oldName}))`);
    add('history', await sql`UPDATE growth_rate_history SET ign = ${newName} WHERE LOWER(TRIM(ign)) = LOWER(TRIM(${oldName}))`);
    // unique by name: fold into the new name's row if one already exists
    const { rows: feeNew } = await sql`SELECT id FROM world_boss_management_fees WHERE LOWER(TRIM(ign)) = LOWER(TRIM(${newName}))`;
    if (feeNew.length && newName.toLowerCase() !== oldName.toLowerCase()) add('fees', await sql`DELETE FROM world_boss_management_fees WHERE LOWER(TRIM(ign)) = LOWER(TRIM(${oldName}))`);
    else add('fees', await sql`UPDATE world_boss_management_fees SET ign = ${newName} WHERE LOWER(TRIM(ign)) = LOWER(TRIM(${oldName}))`);
    const { rows: memNew } = await sql`SELECT id FROM sovereign_members WHERE LOWER(TRIM(name)) = LOWER(TRIM(${newName}))`;
    if (memNew.length && newName.toLowerCase() !== oldName.toLowerCase()) add('memberList', await sql`DELETE FROM sovereign_members WHERE LOWER(TRIM(name)) = LOWER(TRIM(${oldName}))`);
    else add('memberList', await sql`UPDATE sovereign_members SET name = ${newName}, updated_at = now() WHERE LOWER(TRIM(name)) = LOWER(TRIM(${oldName}))`);
    // The attendance reader: what it learned about reading this member's
    // nameplate stays theirs; and a screenshot from before the change
    // (still showing the old name) is saved under the new one.
    await sql`UPDATE attendance_ocr_matches SET member_name = ${newName} WHERE LOWER(TRIM(member_name)) = LOWER(TRIM(${oldName}))`;
    if (newName.trim().toLowerCase() !== oldName.trim().toLowerCase()) {
      await sql`INSERT INTO member_renames (id, old_name, new_name) VALUES (${crypto.randomUUID()}, ${oldName.trim()}, ${newName.trim()})`;
    }
  }
  if (newGuild !== undefined && target) {
    add('crusadeGuild', await sql`UPDATE crusade_participants SET guild_name = ${newGuild} WHERE LOWER(TRIM(name)) = LOWER(TRIM(${target})) AND paid = false AND guild_name IS DISTINCT FROM ${newGuild}`);
    add('attendanceGuild', await sql`UPDATE world_boss_attendees SET guild_name = ${newGuild} WHERE LOWER(TRIM(member_name)) = LOWER(TRIM(${target})) AND guild_name IS DISTINCT FROM ${newGuild}`);
    add('memberListGuild', await sql`UPDATE sovereign_members SET guild_name = ${newGuild}, updated_at = now() WHERE LOWER(TRIM(name)) = LOWER(TRIM(${target})) AND guild_name IS DISTINCT FROM ${newGuild}`);
  }
  return counts;
}

function describeSyncCounts(counts) {
  const labels = { salaryPayout: 'salary payout', crusade: 'crusade roster', mercenaries: 'mercenary', attendance: 'attendance', bonusPoints: 'bonus point', raffle: 'raffle', history: 'history', fees: 'management fee', memberList: 'member list', crusadeGuild: 'crusade guild', attendanceGuild: 'attendance guild', memberListGuild: 'member list guild' };
  return Object.entries(counts).map(([k, n]) => `${n} ${labels[k] || k}`).join(', ');
}

app.put('/api/growth-submissions/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM growth_submissions WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'submission not found' });

  const { ign, class: className, guildName, lampLevel, growthRate } = req.body || {};
  let nextIgn = existing.ign;
  let nextClass = existing.class;
  let nextGuild = existing.guild_name;
  let nextLamp = existing.lamp_level;
  let nextGrowthRate = existing.growth_rate;

  if (ign !== undefined) {
    if (!ign.trim()) return res.status(400).json({ error: 'ign cannot be empty' });
    nextIgn = ign.trim();
  }
  if (className !== undefined) {
    if (!className.trim()) return res.status(400).json({ error: 'class cannot be empty' });
    nextClass = className.trim();
  }
  if (guildName !== undefined) {
    const growthGuilds = await getGrowthGuilds();
    if (!growthGuilds.includes(guildName)) {
      return res.status(400).json({ error: `guildName must be one of: ${growthGuilds.join(', ')}` });
    }
    nextGuild = guildName;
  }
  if (lampLevel !== undefined) {
    const n = Number(lampLevel);
    if (!isValidLampLevel(n)) return res.status(400).json({ error: `lampLevel must be an integer between ${GROWTH_LAMP_MIN} and ${GROWTH_LAMP_MAX}` });
    nextLamp = n;
  }
  if (growthRate !== undefined) {
    const n = Number(growthRate);
    if (!Number.isInteger(n) || n < 0) return res.status(400).json({ error: 'growthRate must be a non-negative integer' });
    nextGrowthRate = n;
  }

  const { rows } = await sql`
    UPDATE growth_submissions SET ign = ${nextIgn}, class = ${nextClass}, guild_name = ${nextGuild}, lamp_level = ${nextLamp}, growth_rate = ${nextGrowthRate}, updated_at = now()
    WHERE id = ${req.params.id}
    RETURNING id, ign, class, guild_name, lamp_level, growth_rate, discord_username, image_content_type, active, defense_only, created_at, updated_at
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'growth_submission',
    entityId: req.params.id,
    description: `Updated the growth-rate submission for "${nextIgn}"`,
    before: { ign: existing.ign, class: existing.class, guildName: existing.guild_name, lampLevel: existing.lamp_level, growthRate: existing.growth_rate },
    after: { ign: nextIgn, class: nextClass, guildName: nextGuild, lampLevel: nextLamp, growthRate: nextGrowthRate },
  });
  const synced = await syncMemberEverywhere({
    oldName: existing.ign,
    newName: nextIgn,
    newGuild: nextGuild !== existing.guild_name ? nextGuild : undefined,
  });
  if (Object.keys(synced).length) {
    await logActivity(req, {
      action: 'update',
      entityType: 'growth_submission',
      entityId: req.params.id,
      description: `Synced "${nextIgn}" across records (${describeSyncCounts(synced)})`,
    });
  }
  await recordGrowthHistory({ ign: nextIgn, className: nextClass, guildName: nextGuild, lampLevel: nextLamp, growthRate: nextGrowthRate, action: 'edit', recordedBy: req.currentUser.username });
  res.json({ ...serializeGrowthSubmission(rows[0]), synced });
});

// Member status (Growth Rate page): "active" (the default), "defense" (DEF
// only -- only deployed on Defense teams; Auto Pick skips them on Attack
// teams) or "inactive" (tagged in the Members panel, skipped by Auto Pick).
app.put('/api/growth-submissions/:id/status', async (req, res) => {
  const status = req.body?.status;
  if (!['active', 'defense', 'inactive'].includes(status)) return res.status(400).json({ error: 'status must be active, defense or inactive' });
  const { rows } = await sql`
    UPDATE growth_submissions SET active = ${status !== 'inactive'}, defense_only = ${status === 'defense'} WHERE id = ${req.params.id}
    RETURNING id, ign, class, guild_name, lamp_level, growth_rate, discord_username, image_content_type, active, defense_only, created_at, updated_at
  `;
  if (!rows.length) return res.status(404).json({ error: 'submission not found' });
  const label = { active: 'active', defense: 'DEF only', inactive: 'inactive' }[status];
  await logActivity(req, { action: 'update', entityType: 'growth_submission', entityId: req.params.id, description: `Marked "${rows[0].ign}" as ${label}` });
  res.json(serializeGrowthSubmission(rows[0]));
});

// Manual cleanup from the web UI (e.g. a submission that slipped through
// with a wrong IGN) -- gated by the normal cookie-session/editor check like
// every other DELETE in this app, not the bot secret.
// Folds one or more duplicate submissions (same person, different spelling
// -- "•elijah•" vs "• ELIJAH •", "unclekenツ" vs "uncleken") into a single
// kept submission. Attendance is recorded by the exact name string typed at
// the time (world_boss_attendees.member_name), so merging the Growth Rate
// entries alone would leave that person's past attendance still split
// across the old spellings for Points/Salary purposes -- this also renames
// every matching attendee row to the kept spelling.
//
// extraNames covers the case where the other spelling was only ever typed
// into attendance and never had its own Growth Rate submission (so there's
// no growth_submissions row to pick as a mergeId) -- those raw name strings
// get the same attendee rename without anything to delete.
app.post('/api/growth-submissions/merge', async (req, res) => {
  const { keepId, mergeIds, extraNames } = req.body || {};
  const ids = Array.isArray(mergeIds) ? mergeIds : [];
  const names = Array.isArray(extraNames) ? extraNames.filter((n) => typeof n === 'string' && n.trim()) : [];
  if (!keepId || (!ids.length && !names.length)) {
    return res.status(400).json({ error: 'keepId and at least one of mergeIds/extraNames are required' });
  }
  const { rows: keepRows } = await sql`SELECT id, ign FROM growth_submissions WHERE id = ${keepId}`;
  if (!keepRows.length) return res.status(404).json({ error: 'keep submission not found' });
  const keepIgn = keepRows[0].ign;

  const mergeRows = [];
  for (const id of ids) {
    if (id === keepId) continue;
    const { rows } = await sql`SELECT id, ign FROM growth_submissions WHERE id = ${id}`;
    if (rows.length) mergeRows.push(rows[0]);
  }
  if (!mergeRows.length && !names.length) return res.status(404).json({ error: 'no matching submissions to merge' });

  let renamedAttendees = 0;
  const synced = {};
  const fold = async (oldName) => {
    const c = await syncMemberEverywhere({ oldName, newName: keepIgn });
    Object.entries(c).forEach(([k, n]) => { synced[k] = (synced[k] || 0) + n; });
    renamedAttendees += c.attendance || 0;
  };
  for (const row of mergeRows) {
    await fold(row.ign);
    await sql`DELETE FROM growth_submissions WHERE id = ${row.id}`;
  }
  for (const name of names) await fold(name);

  const mergedLabels = [...mergeRows.map((r) => r.ign), ...names];
  await logActivity(req, {
    action: 'update',
    entityType: 'growth_submission',
    entityId: keepId,
    description: `Merged ${mergedLabels.map((n) => `"${n}"`).join(', ')} into "${keepIgn}"${Object.keys(synced).length ? ` (updated ${describeSyncCounts(synced)})` : ''}`,
  });

  res.json({ keepIgn, mergedCount: mergeRows.length, renamedAttendees, synced });
});

// An admin pointing an old IGN (one with no Growth Rate entry any more) at
// the member it belongs to, from the Salary page. Every record under the
// old name is renamed, never deleted, so attendance counts carry over; if
// the person was logged under both names on the same kill, the extra row
// is dropped so that kill isn't counted twice. Saved payouts are fixed too:
// the old name's row takes the member's IGN and guild (and that guild's tax
// rate in that payout), or is added into their row if they already had one.
app.post('/api/growth-submissions/link-name', async (req, res) => {
  const { keepId } = req.body || {};
  const oldIgn = String(req.body?.oldIgn || '').trim();
  if (!keepId || !oldIgn) return res.status(400).json({ error: 'keepId and oldIgn are required' });
  const { rows: keepRows } = await sql`SELECT id, ign, guild_name FROM growth_submissions WHERE id = ${keepId}`;
  const keep = keepRows[0];
  if (!keep) return res.status(404).json({ error: 'member not found on the Growth Rate list' });
  if (keep.ign.trim().toLowerCase() === oldIgn.toLowerCase()) return res.status(400).json({ error: `"${oldIgn}" is already that member's IGN` });

  const synced = await syncMemberEverywhere({ oldName: oldIgn, newName: keep.ign });
  await sql`
    DELETE FROM world_boss_attendees a USING world_boss_attendees b
    WHERE a.attendance_id = b.attendance_id AND a.id > b.id
      AND LOWER(TRIM(a.member_name)) = LOWER(TRIM(${keep.ign})) AND LOWER(TRIM(b.member_name)) = LOWER(TRIM(${keep.ign}))
  `;

  const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  const { rows: payouts } = await sql`SELECT id, rows FROM salary_payouts`;
  let payoutsFixed = 0;
  for (const p of payouts) {
    const rows = Array.isArray(p.rows) ? p.rows : [];
    const oldRow = rows.find((r) => same(r.ign, oldIgn));
    if (!oldRow) continue;
    const existing = rows.find((r) => same(r.ign, keep.ign));
    let next;
    if (existing) {
      next = rows
        .filter((r) => r !== oldRow)
        .map((r) =>
          r === existing
            ? {
                ...r,
                attendance: (Number(r.attendance) || 0) + (Number(oldRow.attendance) || 0),
                diamonds: (Number(r.diamonds) || 0) + (Number(oldRow.diamonds) || 0),
                crows: (Number(r.crows) || 0) + (Number(oldRow.crows) || 0),
              }
            : r
        );
    } else {
      const guildMate = rows.find((r) => r !== oldRow && same(r.guildName, keep.guild_name));
      next = rows.map((r) =>
        r === oldRow ? { ...r, ign: keep.ign, guildName: keep.guild_name, taxPercent: guildMate ? guildMate.taxPercent ?? r.taxPercent : r.taxPercent } : r
      );
    }
    await sql`UPDATE salary_payouts SET rows = ${JSON.stringify(next)}::jsonb WHERE id = ${p.id}`;
    payoutsFixed += 1;
  }
  if (payoutsFixed) synced.salaryPayout = payoutsFixed;

  await logActivity(req, {
    action: 'update',
    entityType: 'growth_submission',
    entityId: keep.id,
    description: `Linked old IGN "${oldIgn}" to "${keep.ign}"${Object.keys(synced).length ? ` (updated ${describeSyncCounts(synced)})` : ''}`,
  });
  res.json({ oldIgn, ign: keep.ign, synced });
});

// Names typed into World Boss attendance that never had a matching Growth
// Rate submission -- usually because the same person's IGN was submitted
// with a slightly different spelling (e.g. "unclekenツ" submitted, but
// "uncleken" typed into attendance). Surfaced on the Growth Rate page so an
// admin can fold them into an existing submission the same way as two
// submissions that are duplicates of each other.
app.get('/api/growth-submissions/unmatched-attendee-names', async (req, res) => {
  const { rows } = await sql`
    SELECT DISTINCT a.member_name AS name
    FROM world_boss_attendees a
    WHERE NOT EXISTS (
      SELECT 1 FROM growth_submissions s WHERE LOWER(s.ign) = LOWER(a.member_name)
    )
    ORDER BY a.member_name
  `;
  res.json(rows.map((r) => r.name));
});

// Someone no longer on the Growth Rate list isn't paid -- this takes their
// row out of every saved payout and hands its diamonds/crows to that
// payout's management fee recipients by fee % (the live salary's rule), or,
// if the payout had none, to its other members in proportion to what they
// got. Either way the payout's total stays the same. Returns how many
// payouts changed.
async function removeNameFromPayouts(ign) {
  const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  const { rows: payouts } = await sql`SELECT id, rows FROM salary_payouts`;
  let changed = 0;
  for (const p of payouts) {
    const rows = Array.isArray(p.rows) ? p.rows : [];
    const removed = rows.filter((r) => same(r.ign, ign));
    if (!removed.length) continue;
    const rest = rows.filter((r) => !same(r.ign, ign));
    const diamonds = removed.reduce((sum, r) => sum + (Number(r.diamonds) || 0), 0);
    const crows = removed.reduce((sum, r) => sum + (Number(r.crows) || 0), 0);
    const recipients = rest.filter((r) => Number(r.feePercent) > 0);
    const weightOf = recipients.length ? (r) => (recipients.includes(r) ? Number(r.feePercent) : 0) : null;
    const share = (key, amount) => {
      const weight = weightOf || ((r) => Number(r[key]) || 0);
      const total = rest.reduce((sum, r) => sum + weight(r), 0);
      return (r) => (total ? (amount * weight(r)) / total : 0);
    };
    const diamondShare = share('diamonds', diamonds);
    const crowShare = share('crows', crows);
    const next = rest.map((r) => ({ ...r, diamonds: (Number(r.diamonds) || 0) + diamondShare(r), crows: (Number(r.crows) || 0) + crowShare(r) }));
    await sql`UPDATE salary_payouts SET rows = ${JSON.stringify(next)}::jsonb WHERE id = ${p.id}`;
    changed += 1;
  }
  return changed;
}

// A name taken off the Growth Rate list also leaves the line-ups (teams and
// mercenaries) of crusades dated today or later. Past crusades keep their
// record, and anyone already paid stays.
async function removeNameFromUpcomingCrusades(name) {
  const p = await sql`
    DELETE FROM crusade_participants
    WHERE LOWER(TRIM(name)) = LOWER(TRIM(${name})) AND paid = false
      AND crusade_id IN (SELECT id FROM crusades WHERE event_date IS NULL OR event_date >= CURRENT_DATE)
  `;
  const m = await sql`
    DELETE FROM crusade_mercenaries
    WHERE LOWER(TRIM(name)) = LOWER(TRIM(${name}))
      AND crusade_id IN (SELECT id FROM crusades WHERE event_date IS NULL OR event_date >= CURRENT_DATE)
  `;
  return (p.rowCount || 0) + (m.rowCount || 0);
}

app.delete('/api/growth-submissions/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT ign FROM growth_submissions WHERE id = ${req.params.id}`;
  const { rowCount } = await sql`DELETE FROM growth_submissions WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'submission not found' });
  const ign = existingRows[0]?.ign;
  // only if no other entry still carries the same IGN
  const { rows: stillListed } = await sql`SELECT 1 FROM growth_submissions WHERE LOWER(TRIM(ign)) = LOWER(TRIM(${ign || ''})) LIMIT 1`;
  const payoutsChanged = ign && !stillListed.length ? await removeNameFromPayouts(ign) : 0;
  const crusadeRemoved = ign && !stillListed.length ? await removeNameFromUpcomingCrusades(ign) : 0;
  await logActivity(req, {
    action: 'delete',
    entityType: 'growth_submission',
    entityId: req.params.id,
    description: `Removed the growth-rate submission for "${ign}"${payoutsChanged ? ` (and from ${payoutsChanged} saved salary payout${payoutsChanged === 1 ? '' : 's'}, share moved to management fees)` : ''}${crusadeRemoved ? ` (and ${crusadeRemoved} spot${crusadeRemoved === 1 ? '' : 's'} in upcoming crusade line-ups)` : ''}`,
    before: existingRows[0] ? { ign } : undefined,
  });
  res.status(204).end();
});

// Same as above for a name already gone from the Growth Rate list (removed
// before saved payouts were cleaned up this way) -- the ✕ on its row in a
// saved payout.
app.post('/api/salary-payouts/remove-name', async (req, res) => {
  const ign = String(req.body?.ign || '').trim();
  if (!ign) return res.status(400).json({ error: 'ign is required' });
  const { rows: listed } = await sql`SELECT 1 FROM growth_submissions WHERE LOWER(TRIM(ign)) = LOWER(${ign}) LIMIT 1`;
  if (listed.length) return res.status(400).json({ error: `"${ign}" is still on the Growth Rate list -- remove them there instead` });
  const payoutsChanged = await removeNameFromPayouts(ign);
  if (!payoutsChanged) return res.status(404).json({ error: `"${ign}" isn't in any saved payout` });
  await logActivity(req, {
    action: 'update',
    entityType: 'salary_payout',
    entityId: null,
    description: `Removed "${ign}" from ${payoutsChanged} saved salary payout${payoutsChanged === 1 ? '' : 's'} (share moved to management fees)`,
  });
  res.json({ ign, payoutsChanged });
});

// ---------- World Boss Attendance ----------

// Boss names and schedules (World Boss / BF4 Boss / Balthazard) live in
// lib/bosses.js -- the Discord attendance scan reads the same list.
function bossNamesForSchedule(schedule) {
  return (WORLD_BOSS_SCHEDULES[schedule] || WORLD_BOSS_SCHEDULES.world_boss).bossNames;
}

function serializeWorldBossEvent(row, attendees, lootItems, bonusRows) {
  return {
    id: row.id,
    schedule: row.schedule || 'world_boss',
    bossName: row.boss_name,
    eventDate: row.event_date,
    createdAt: row.created_at,
    result: row.result || 'pending',
    // A single amount, not per-attendee -- every bonus row on one event is
    // always written with the same points value (see buildBonusPointInserts),
    // so the first row (if any) tells the edit form what to prefill.
    bonusPoints: bonusRows && bonusRows.length ? Number(bonusRows[0].points) : null,
    attendees: attendees.map((a) => ({ name: a.member_name, guildName: a.guild_name })),
    lootItems: (lootItems || []).map((l) => ({
      id: l.id,
      itemName: l.item_name,
      quantity: l.quantity,
      crowsValue: l.crows_value === null ? null : Number(l.crows_value),
      diamondsValue: l.diamonds_value === null ? null : Number(l.diamonds_value),
      sold: l.sold === true,
      soldQuantity: l.sold_quantity === null || l.sold_quantity === undefined ? (l.sold ? l.quantity : 0) : Number(l.sold_quantity),
    })),
  };
}

// Normalizes the client's lootItems payload into insertable rows. Silently
// drops rows with no item name rather than erroring -- a half-filled loot
// row is a UI mistake, not something worth blocking the whole submission.
// Kept in sync with the same map in public/sovereign/crusade/app.js -- that
// copy only affects *display* in the merged monthly view; this one corrects
// the name before it's ever stored, so a typo'd item doesn't end up as its
// own separate loot_items row on the same kill (which happened for real:
// "...Fragment" x4 and "...Fragmer" x1 sat as two rows on one Balthazard
// kill until someone noticed and it had to be fixed by hand).
const ITEM_NAME_ALIASES = new Map([
  ['golden inner armor insignia fragmer', 'Golden Inner Armor Insignia Fragment'],
  ['aura of circulatingg manifestation', 'Aura of Circulating Manifestation'],
  ["forgotten arbitter's remnant", "Forgotten Arbiter's Remnant"],
  ['silver insignia fragment', 'Silver Shield Insignia Fragment'],
  ['higher seal of advancemment', 'Higher Seal of Advancement'],
]);
function canonicalizeItemName(name) {
  const cleaned = String(name || '').trim().replace(/\s+/g, ' ');
  return ITEM_NAME_ALIASES.get(cleaned.toLowerCase()) || cleaned;
}

function normalizeLootItems(lootItems) {
  if (!Array.isArray(lootItems)) return [];
  const cleaned = lootItems
    .map((l) => {
      const quantity = Number.isFinite(Number(l?.quantity)) && Number(l?.quantity) > 0 ? Math.floor(Number(l.quantity)) : 1;
      const sold = l?.sold === true;
      // Client sends this explicitly once FIFO-matched (see
      // applyFifoSalesToItem); anything else (a brand new row, or one
      // written before this column existed) falls back to the old
      // all-or-nothing meaning of `sold`.
      const soldQuantityRaw = Number(l?.soldQuantity);
      const soldQuantity = Number.isFinite(soldQuantityRaw) ? Math.max(0, Math.min(quantity, soldQuantityRaw)) : sold ? quantity : 0;
      return {
        itemName: canonicalizeItemName(l?.itemName),
        quantity,
        // NUMERIC columns -- decimals allowed (e.g. splitting one sale's
        // total proportionally across several kills), just guarded against
        // garbage input reaching Postgres as a bad parameter.
        crowsValue: l?.crowsValue === '' || l?.crowsValue === null || l?.crowsValue === undefined || !Number.isFinite(Number(l.crowsValue)) ? null : Number(l.crowsValue),
        diamondsValue: l?.diamondsValue === '' || l?.diamondsValue === null || l?.diamondsValue === undefined || !Number.isFinite(Number(l.diamondsValue)) ? null : Number(l.diamondsValue),
        sold: soldQuantity >= quantity,
        soldQuantity,
      };
    })
    .filter((l) => l.itemName);

  // Dedupes same-name rows within this one submission (e.g. a typo alias
  // resolving to the same name as an already-listed item) instead of saving
  // them as separate rows on the same kill. This is a duplicate *entry* of
  // the same drop, not a second drop -- confirmed for real when a Balthazard
  // kill that actually dropped 4 "...Fragment" also had a typo'd "...Fragmer"
  // x1 row, and summing them (5) overcounted the actual loot. The first
  // occurrence's quantity wins; a later duplicate only fills in whichever of
  // crows/diamonds/sold the first one was missing, rather than adding to it.
  const byName = new Map();
  for (const item of cleaned) {
    const key = item.itemName.toLowerCase();
    const existing = byName.get(key);
    if (!existing) {
      byName.set(key, item);
      continue;
    }
    if (existing.crowsValue === null && item.crowsValue !== null) existing.crowsValue = item.crowsValue;
    if (existing.diamondsValue === null && item.diamondsValue !== null) existing.diamondsValue = item.diamondsValue;
    if (existing.soldQuantity === 0 && item.soldQuantity > 0) existing.soldQuantity = item.soldQuantity;
    existing.sold = existing.soldQuantity >= existing.quantity;
  }
  return Array.from(byName.values());
}

// Returns un-awaited query promises (not executed yet) for the caller to run
// together via sqlTransaction -- see the DELETE-then-reinsert callers below,
// where inserting one-by-one in a plain loop meant a single bad row (e.g. a
// value Postgres rejects) left the already-deleted old rows gone with only
// some of the new ones written back, silently losing whichever items never
// got to run. Bundled in one transaction, a failure anywhere rolls back the
// whole batch instead of partially applying it.
function buildLootItemInserts(attendanceId, lootItems) {
  return lootItems.map(
    (item) => sql`
      INSERT INTO world_boss_loot_items (id, attendance_id, item_name, quantity, crows_value, diamonds_value, sold, sold_quantity)
      VALUES (${crypto.randomUUID()}, ${attendanceId}, ${item.itemName}, ${item.quantity}, ${item.crowsValue}, ${item.diamondsValue}, ${item.sold}, ${item.soldQuantity})
    `
  );
}

// Every bonus row on one event always carries the same admin-entered
// points value -- there's no per-attendee amount, just who was there when
// the fight was lost.
function buildBonusPointInserts(attendanceId, memberNames, points) {
  return memberNames.map(
    (name) => sql`INSERT INTO world_boss_bonus_points (id, attendance_id, member_name, points) VALUES (${crypto.randomUUID()}, ${attendanceId}, ${name}, ${points})`
  );
}

// Newest event first. Extra queries for all attendees/loot/bonus points
// (rather than N+1 per event) since a guild's history can run to hundreds
// of events.
//
// Each attendee's guild is looked up live from their current Growth Rate
// submission (by IGN), so moving someone to another guild there updates
// every past attendance record too -- the IGN is what identifies a member,
// not the guild they were in on the day. The stored guild_name is only a
// fallback for names with no Growth Rate submission anymore.
app.get('/api/world-boss-attendance', async (req, res) => {
  const { rows: events } = await sql`SELECT * FROM world_boss_attendance ORDER BY event_date DESC, created_at DESC`;
  const { rows: attendeeRows } = await sql`SELECT * FROM world_boss_attendees ORDER BY member_name ASC`;
  const liveGuildFor = await buildLiveGuildLookup();
  attendeeRows.forEach((a) => {
    a.guild_name = liveGuildFor(a.member_name) || a.guild_name;
  });
  const { rows: lootRows } = await sql`SELECT * FROM world_boss_loot_items ORDER BY created_at ASC`;
  const { rows: bonusRows } = await sql`SELECT * FROM world_boss_bonus_points`;
  const attendeesByEvent = new Map();
  attendeeRows.forEach((a) => {
    if (!attendeesByEvent.has(a.attendance_id)) attendeesByEvent.set(a.attendance_id, []);
    attendeesByEvent.get(a.attendance_id).push(a);
  });
  const lootByEvent = new Map();
  lootRows.forEach((l) => {
    if (!lootByEvent.has(l.attendance_id)) lootByEvent.set(l.attendance_id, []);
    lootByEvent.get(l.attendance_id).push(l);
  });
  const bonusByEvent = new Map();
  bonusRows.forEach((b) => {
    if (!bonusByEvent.has(b.attendance_id)) bonusByEvent.set(b.attendance_id, []);
    bonusByEvent.get(b.attendance_id).push(b);
  });
  res.json(events.map((e) => serializeWorldBossEvent(e, attendeesByEvent.get(e.id) || [], lootByEvent.get(e.id) || [], bonusByEvent.get(e.id) || [])));
});

// Looks up each attendee's current guild from Growth Rate submissions at
// record time and stores it on world_boss_attendees -- only used as a
// fallback now, since the GET route re-resolves guilds live (see
// buildLiveGuildLookup) so a guild change in Growth Rate shows up everywhere.
// Was sovereign_members, but that table is missing/misaligned guilds (e.g.
// no BUBBLEGANG) for who actually attends -- Growth Rate submissions are
// the roster of record everywhere attendance is tracked.
async function resolveAttendeeGuilds(names) {
  if (!names.length) return new Map();
  const { rows } = await sql`SELECT DISTINCT ON (LOWER(ign)) ign, guild_name FROM growth_submissions WHERE LOWER(ign) = ANY(${names.map((n) => n.toLowerCase())}) ORDER BY LOWER(ign), updated_at DESC`;
  const byLowerName = new Map(rows.map((r) => [r.ign.toLowerCase(), r.guild_name]));
  return new Map(names.map((n) => [n, byLowerName.get(n.toLowerCase()) || null]));
}

// Same spelling tolerance as the frontend's normalizeNameForDupeCheck
// (spacing/punctuation/case), falling back to it only after an exact
// case-insensitive match -- names written entirely in CJK/Thai characters
// normalize to an empty string, so the loose key alone would lump them all
// together. Most recently updated submission wins on a collision.
// Look-alike letters (Cyrillic/Greek/small caps) mapped to the Latin letter
// they read as -- kept in sync with public/sovereign/crusade/app.js.
const NAME_LOOKALIKES = {"а":"a","в":"b","с":"c","ԁ":"d","е":"e","ё":"e","һ":"h","н":"h","і":"i","ї":"i","ј":"j","к":"k","ӏ":"l","м":"m","п":"n","о":"o","р":"p","ԛ":"q","г":"r","я":"r","ѕ":"s","т":"t","у":"y","ў":"y","х":"x","ь":"b","ч":"4","з":"3","л":"n","и":"n","ц":"u","ш":"w","щ":"w","д":"a","ф":"o","ж":"x","α":"a","β":"b","γ":"y","δ":"d","ε":"e","η":"n","ι":"i","κ":"k","μ":"u","ν":"v","ο":"o","ρ":"p","σ":"o","τ":"t","υ":"u","χ":"x","ω":"w","ʀ":"r","ɪ":"i","ʏ":"y","ᴀ":"a","ʙ":"b","ᴄ":"c","ᴅ":"d","ᴇ":"e","ɢ":"g","ʜ":"h","ᴊ":"j","ᴋ":"k","ʟ":"l","ᴍ":"m","ɴ":"n","ᴏ":"o","ᴘ":"p","ꜱ":"s","ᴛ":"t","ᴜ":"u","ᴠ":"v","ᴡ":"w","ᴢ":"z"};
function looseNameKey(name) {
  const s = String(name || '').normalize('NFKC').toLowerCase();
  let out = '';
  for (const ch of s) out += NAME_LOOKALIKES[ch] || ch;
  return out.normalize('NFD').replace(/[^a-z0-9]/g, '');
}
async function buildLiveGuildLookup() {
  const { rows } = await sql`SELECT ign, guild_name FROM growth_submissions WHERE guild_name IS NOT NULL ORDER BY updated_at ASC`;
  const byLower = new Map();
  const byLoose = new Map();
  rows.forEach((r) => {
    byLower.set(r.ign.trim().toLowerCase(), r.guild_name);
    const loose = looseNameKey(r.ign);
    if (loose) byLoose.set(loose, r.guild_name);
  });
  return (name) => {
    const exact = byLower.get(String(name || '').trim().toLowerCase());
    if (exact) return exact;
    const loose = looseNameKey(name);
    return loose ? byLoose.get(loose) || null : null;
  };
}

// One-time cleanup for attendee rows saved before resolveAttendeeGuilds
// pointed at Growth Rate submissions (it used to query the now-removed
// sovereign_members table, which was missing/misaligned guilds) -- those
// rows are stuck with a null guild_name forever since it's denormalized at
// record time. Re-resolves every such name against current Growth Rate
// data and fills in whatever now matches.
// "Sync from Discord" (World Boss page): reads the boss-name posts in the
// attendance channel from one month that the bot hasn't read yet (posted
// while the officer's PC was off) and posts a Review for each. Reads for up
// to ~3 minutes per call; the page calls again while `remaining` > 0.
app.post('/api/world-boss-attendance/sync-discord', async (req, res) => {
  const month = String(req.body?.month || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'month must be YYYY-MM' });
  try {
    // A post is only started in the first 30 s, and each gets 3 minutes to
    // read: one busy post can take ~4, and the call has 5. The page calls
    // again while `remaining` > 0.
    const result = await syncAttendanceFromDiscord({ month, budgetMs: 30000, postDeadlineMs: READ_DEADLINE_MS });
    if (result.read) {
      await logActivity(req, {
        action: 'update',
        entityType: 'world_boss_attendance',
        entityId: 'discord-sync',
        description: `Synced attendance from Discord for ${month}: read ${result.read} post${result.read === 1 ? '' : 's'} (reviews posted)`,
      });
    }
    res.json(result);
  } catch (err) {
    console.error('Discord attendance sync failed:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/world-boss-attendance/backfill-guilds', async (req, res) => {
  const { rows: missing } = await sql`SELECT DISTINCT member_name FROM world_boss_attendees WHERE guild_name IS NULL`;
  if (!missing.length) return res.json({ updated: 0 });
  const names = missing.map((m) => m.member_name);
  const guildByName = await resolveAttendeeGuilds(names);
  let updated = 0;
  for (const name of names) {
    const guild = guildByName.get(name);
    if (!guild) continue;
    const { rowCount } = await sql`UPDATE world_boss_attendees SET guild_name = ${guild} WHERE member_name = ${name} AND guild_name IS NULL`;
    updated += rowCount;
  }
  await logActivity(req, {
    action: 'update',
    entityType: 'world_boss_attendees',
    entityId: 'backfill',
    description: `Backfilled guild names for ${updated} attendee record${updated === 1 ? '' : 's'} from Growth Rate submissions`,
  });
  res.json({ updated });
});

// The boss page a save is for. Missing = World Boss (older callers). One this
// server doesn't know is refused, never filed under World Boss: right after
// an update the page (read from disk) can know a boss the running server
// doesn't yet -- that once filed 115 Boss sales under World Boss.
function scheduleFromBody(req, res) {
  const schedule = req.body?.schedule;
  if (schedule === undefined || schedule === null || schedule === '') return 'world_boss';
  if (WORLD_BOSS_SCHEDULES[schedule]) return schedule;
  res.status(409).json({ error: `This server doesn't know the "${schedule}" page yet -- it's updating. Reload the page in a minute and try again.` });
  return null;
}

app.post('/api/world-boss-attendance', async (req, res) => {
  const { bossName, eventDate, attendeeNames, lootItems, result, bonusPoints } = req.body || {};
  const schedule = scheduleFromBody(req, res);
  if (!schedule) return;
  const allowedBossNames = bossNamesForSchedule(schedule);
  if (!bossName || !allowedBossNames.includes(bossName)) {
    return res.status(400).json({ error: `bossName must be one of: ${allowedBossNames.join(', ')}` });
  }
  if (!eventDate) return res.status(400).json({ error: 'eventDate is required' });
  const names = Array.isArray(attendeeNames) ? [...new Set(attendeeNames.map((n) => String(n).trim()).filter(Boolean))] : [];
  if (!names.length) return res.status(400).json({ error: 'attendeeNames must include at least one name' });
  const loot = normalizeLootItems(lootItems);
  const resultValue = ['win', 'lose', 'pending'].includes(result) ? result : 'pending';
  const bonusPointsNum = bonusPoints === '' || bonusPoints === null || bonusPoints === undefined ? null : Number(bonusPoints);
  if (bonusPointsNum !== null && !Number.isFinite(bonusPointsNum)) return res.status(400).json({ error: 'bonusPoints must be a number' });
  // Bonus points (and Points/Salary, which are built on them) apply to
  // every schedule except BF4 Boss, which never gets any even if sent.
  const hasBonus = schedule !== 'bf4' && resultValue !== 'pending' && bonusPointsNum !== null && bonusPointsNum > 0;

  const id = crypto.randomUUID();
  await sql`INSERT INTO world_boss_attendance (id, boss_name, event_date, schedule, result) VALUES (${id}, ${bossName}, ${eventDate}, ${schedule}, ${resultValue})`;
  const guildByName = await resolveAttendeeGuilds(names);
  for (const name of names) {
    await sql`INSERT INTO world_boss_attendees (id, attendance_id, member_name, guild_name) VALUES (${crypto.randomUUID()}, ${id}, ${name}, ${guildByName.get(name) || null})`;
  }
  if (loot.length) await sqlTransaction(buildLootItemInserts(id, loot));
  if (hasBonus) await sqlTransaction(buildBonusPointInserts(id, names, bonusPointsNum));

  const { rows } = await sql`SELECT * FROM world_boss_attendance WHERE id = ${id}`;
  const { rows: attendees } = await sql`SELECT * FROM world_boss_attendees WHERE attendance_id = ${id} ORDER BY member_name ASC`;
  const { rows: lootRows } = await sql`SELECT * FROM world_boss_loot_items WHERE attendance_id = ${id} ORDER BY created_at ASC`;
  const { rows: bonusRows } = await sql`SELECT * FROM world_boss_bonus_points WHERE attendance_id = ${id}`;
  await logActivity(req, {
    action: 'create',
    entityType: 'world_boss_attendance',
    entityId: id,
    description: `Logged ${names.length} attendee${names.length === 1 ? '' : 's'} for ${bossName} on ${eventDate}`,
    after: { bossName, eventDate, attendees: names, lootItems: loot, result: resultValue, bonusPoints: hasBonus ? bonusPointsNum : null },
  });
  res.status(201).json(serializeWorldBossEvent(rows[0], attendees, lootRows, bonusRows));
});

app.put('/api/world-boss-attendance/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM world_boss_attendance WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'event not found' });
  const { rows: existingAttendees } = await sql`SELECT member_name FROM world_boss_attendees WHERE attendance_id = ${req.params.id}`;
  const { rows: existingLoot } = await sql`SELECT item_name, quantity, crows_value, diamonds_value FROM world_boss_loot_items WHERE attendance_id = ${req.params.id}`;

  const { rows: existingBonusRows } = await sql`SELECT member_name, points FROM world_boss_bonus_points WHERE attendance_id = ${req.params.id}`;
  const { bossName, eventDate, attendeeNames, lootItems, result, bonusPoints } = req.body || {};
  const allowedBossNames = bossNamesForSchedule(existing.schedule);
  let nextBoss = existing.boss_name;
  let nextDate = existing.event_date;
  if (bossName !== undefined) {
    if (!allowedBossNames.includes(bossName)) return res.status(400).json({ error: `bossName must be one of: ${allowedBossNames.join(', ')}` });
    nextBoss = bossName;
  }
  if (eventDate !== undefined) {
    if (!eventDate) return res.status(400).json({ error: 'eventDate cannot be empty' });
    nextDate = eventDate;
  }
  let nextNames = existingAttendees.map((a) => a.member_name);
  if (attendeeNames !== undefined) {
    nextNames = Array.isArray(attendeeNames) ? [...new Set(attendeeNames.map((n) => String(n).trim()).filter(Boolean))] : [];
    if (!nextNames.length) return res.status(400).json({ error: 'attendeeNames must include at least one name' });
  }
  const nextLoot = lootItems !== undefined ? normalizeLootItems(lootItems) : null;
  let nextResult = existing.result || 'pending';
  if (result !== undefined) {
    if (!['win', 'lose', 'pending'].includes(result)) return res.status(400).json({ error: 'result must be one of: win, lose, pending' });
    nextResult = result;
  }
  let nextBonusPoints = existingBonusRows.length ? Number(existingBonusRows[0].points) : null;
  if (bonusPoints !== undefined) {
    nextBonusPoints = bonusPoints === '' || bonusPoints === null ? null : Number(bonusPoints);
    if (nextBonusPoints !== null && !Number.isFinite(nextBonusPoints)) return res.status(400).json({ error: 'bonusPoints must be a number' });
  }
  // Bonus points apply to every schedule except BF4 -- see the POST route above.
  const nextHasBonus = existing.schedule !== 'bf4' && nextResult !== 'pending' && nextBonusPoints !== null && nextBonusPoints > 0;
  // Attendee list, result, or amount changing all affect who should have a
  // bonus row (or whether any should exist at all) -- recompute from
  // scratch rather than trying to diff against the old set.
  const bonusRelevantChange = attendeeNames !== undefined || result !== undefined || bonusPoints !== undefined;

  await sql`UPDATE world_boss_attendance SET boss_name = ${nextBoss}, event_date = ${nextDate}, result = ${nextResult} WHERE id = ${req.params.id}`;
  if (attendeeNames !== undefined) {
    const guildByName = await resolveAttendeeGuilds(nextNames);
    await sqlTransaction([
      sql`DELETE FROM world_boss_attendees WHERE attendance_id = ${req.params.id}`,
      ...nextNames.map(
        (name) => sql`INSERT INTO world_boss_attendees (id, attendance_id, member_name, guild_name) VALUES (${crypto.randomUUID()}, ${req.params.id}, ${name}, ${guildByName.get(name) || null})`
      ),
    ]);
  }
  if (nextLoot !== null) {
    await sqlTransaction([
      sql`DELETE FROM world_boss_loot_items WHERE attendance_id = ${req.params.id}`,
      ...buildLootItemInserts(req.params.id, nextLoot),
    ]);
  }
  if (bonusRelevantChange) {
    await sqlTransaction([
      sql`DELETE FROM world_boss_bonus_points WHERE attendance_id = ${req.params.id}`,
      ...(nextHasBonus ? buildBonusPointInserts(req.params.id, nextNames, nextBonusPoints) : []),
    ]);
  }

  const { rows } = await sql`SELECT * FROM world_boss_attendance WHERE id = ${req.params.id}`;
  const { rows: attendees } = await sql`SELECT * FROM world_boss_attendees WHERE attendance_id = ${req.params.id} ORDER BY member_name ASC`;
  const { rows: lootRows } = await sql`SELECT * FROM world_boss_loot_items WHERE attendance_id = ${req.params.id} ORDER BY created_at ASC`;
  const { rows: bonusRows } = await sql`SELECT * FROM world_boss_bonus_points WHERE attendance_id = ${req.params.id}`;
  await logActivity(req, {
    action: 'update',
    entityType: 'world_boss_attendance',
    entityId: req.params.id,
    description: `Updated the ${nextBoss} attendance record for ${nextDate}`,
    before: {
      bossName: existing.boss_name,
      eventDate: existing.event_date,
      attendees: existingAttendees.map((a) => a.member_name),
      lootItems: existingLoot,
      result: existing.result || 'pending',
      bonusPoints: existingBonusRows.length ? Number(existingBonusRows[0].points) : null,
    },
    after: {
      bossName: nextBoss,
      eventDate: nextDate,
      attendees: nextNames,
      lootItems: nextLoot !== null ? nextLoot : existingLoot,
      result: nextResult,
      bonusPoints: nextHasBonus ? nextBonusPoints : null,
    },
  });
  res.json(serializeWorldBossEvent(rows[0], attendees, lootRows, bonusRows));
});

app.delete('/api/world-boss-attendance/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM world_boss_attendance WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'event not found' });
  await sql`DELETE FROM world_boss_attendance WHERE id = ${req.params.id}`;
  await logActivity(req, {
    action: 'delete',
    entityType: 'world_boss_attendance',
    entityId: req.params.id,
    description: `Removed the ${existing.boss_name} attendance record for ${existing.event_date}`,
    before: { bossName: existing.boss_name, eventDate: existing.event_date },
  });
  res.status(204).end();
});

// Ranked totals across every non-BF4 schedule ever logged -- BF4 Boss is
// deliberately excluded (a separate, higher-gear roster that Points/Salary
// aren't meant to factor in), regardless of whether the bonus came from a
// win or a loss. Grouped in SQL rather than summed client-side since the
// raw rows could grow large over time.
app.get('/api/world-boss-bonus-points/leaderboard', async (req, res) => {
  const { rows } = await sql`
    SELECT b.member_name, SUM(b.points) AS total_points, COUNT(DISTINCT b.attendance_id) AS event_count
    FROM world_boss_bonus_points b
    JOIN world_boss_attendance a ON a.id = b.attendance_id
    WHERE COALESCE(a.schedule, 'world_boss') != 'bf4'
    GROUP BY b.member_name
    ORDER BY total_points DESC, LOWER(b.member_name) ASC
  `;
  res.json(rows.map((r) => ({ name: r.member_name, points: Number(r.total_points), eventCount: Number(r.event_count) })));
});

// A direct targeted update to one specific drop's sold flag -- deliberately
// NOT going through the world-boss-attendance PUT's full lootItems replace
// (which deletes and reinserts every item on that event with fresh ids),
// since that would silently reset every other item's sold status too.
app.put('/api/world-boss-attendance/loot-items/:itemId/sold', async (req, res) => {
  const { sold } = req.body || {};
  // A manual toggle is always all-or-nothing -- full quantity or 0, never a
  // partial (partial only ever comes from FIFO-matching against sales, see
  // applyFifoSalesToItem).
  const { rows } = await sql`
    UPDATE world_boss_loot_items SET sold = ${sold === true}, sold_quantity = CASE WHEN ${sold === true} THEN quantity ELSE 0 END
    WHERE id = ${req.params.itemId}
    RETURNING id, item_name, sold, sold_quantity
  `;
  if (!rows[0]) return res.status(404).json({ error: 'loot item not found' });
  await logActivity(req, {
    action: 'update',
    entityType: 'world_boss_loot_item',
    entityId: req.params.itemId,
    description: `Marked "${rows[0].item_name}" as ${sold ? 'sold' : 'not sold'}`,
    after: { sold: sold === true },
  });
  res.json({ id: rows[0].id, sold: rows[0].sold === true, soldQuantity: Number(rows[0].sold_quantity) });
});

// This Month's Loot status per schedule + month: On Going (default) or Sent
// (the month's diamonds have gone out).
app.get('/api/monthly-loot-status', async (req, res) => {
  const { rows } = await sql`SELECT schedule, month, status, updated_by, updated_at FROM monthly_loot_status`;
  res.json(rows.map((r) => ({ schedule: r.schedule, month: r.month, status: r.status, updatedBy: r.updated_by, updatedAt: r.updated_at })));
});

app.put('/api/monthly-loot-status', async (req, res) => {
  const { schedule, month, status } = req.body || {};
  if (!WORLD_BOSS_SCHEDULES[schedule]) return res.status(400).json({ error: 'unknown schedule' });
  if (!/^\d{4}-\d{2}$/.test(String(month || ''))) return res.status(400).json({ error: 'month must be YYYY-MM' });
  if (!['ongoing', 'sent'].includes(status)) return res.status(400).json({ error: 'status must be ongoing or sent' });
  const by = req.currentUser?.username || null;
  const { rows } = await sql`
    INSERT INTO monthly_loot_status (schedule, month, status, updated_by, updated_at)
    VALUES (${schedule}, ${month}, ${status}, ${by}, now())
    ON CONFLICT (schedule, month) DO UPDATE SET status = EXCLUDED.status, updated_by = EXCLUDED.updated_by, updated_at = now()
    RETURNING schedule, month, status, updated_by, updated_at
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'monthly_loot_status',
    entityId: null,
    description: `Set ${WORLD_BOSS_SCHEDULES[schedule].label || schedule} loot for ${month} to ${status === 'sent' ? 'Sent' : 'On Going'}`,
  });
  const r = rows[0];
  res.json({ schedule: r.schedule, month: r.month, status: r.status, updatedBy: r.updated_by, updatedAt: r.updated_at });
});

// Saves the result of matching sales to kills (applyFifoSalesToItem) in one
// request: just each drop's sold / sold quantity / price, updated in place.
// It used to re-save every affected kill whole through the PUT above (one
// request per kill, each deleting and reinserting all its loot and logging
// it), so one sale of an item dropped on 30 kills meant 30 heavy requests.
app.put('/api/world-boss-attendance/loot-items/sales', async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!items.length) return res.json({ updated: 0 });
  const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const queries = items
    .filter((u) => u && typeof u.id === 'string')
    .map((u) => {
      const soldQuantity = Math.max(0, Number(u.soldQuantity) || 0);
      return sql`
        UPDATE world_boss_loot_items
        SET sold = ${u.sold === true}, sold_quantity = LEAST(quantity, ${soldQuantity}), crows_value = ${num(u.crowsValue)}, diamonds_value = ${num(u.diamondsValue)}
        WHERE id = ${u.id}
      `;
    });
  await sqlTransaction(queries);
  await logActivity(req, {
    action: 'update',
    entityType: 'world_boss_loot_item',
    entityId: null,
    description: `Matched sales to ${queries.length} loot drop${queries.length === 1 ? '' : 's'}${req.body?.itemName ? ` of "${req.body.itemName}"` : ''}`,
  });
  res.json({ updated: queries.length });
});

function serializeManagementFee(row) {
  return { id: row.id, ign: row.ign, percent: Number(row.percent) };
}

// Standing accounting/management cuts for the World Boss salary
// computation -- small reference table, not month-scoped (see
// world_boss_management_fees in lib/db.js for why).
app.get('/api/world-boss-management-fees', async (req, res) => {
  const { rows } = await sql`SELECT * FROM world_boss_management_fees ORDER BY LOWER(ign) ASC`;
  res.json(rows.map(serializeManagementFee));
});

app.post('/api/world-boss-management-fees', async (req, res) => {
  const { ign, percent } = req.body || {};
  const trimmed = (ign || '').trim();
  if (!trimmed) return res.status(400).json({ error: 'ign is required' });
  const percentNum = Number(percent);
  if (!Number.isFinite(percentNum) || percentNum <= 0 || percentNum > 100) return res.status(400).json({ error: 'percent must be between 0 and 100' });
  const { rows: existing } = await sql`SELECT id FROM world_boss_management_fees WHERE LOWER(ign) = LOWER(${trimmed})`;
  if (existing.length) return res.status(409).json({ error: `${trimmed} already has a management fee -- remove it first to change the percent` });
  const id = crypto.randomUUID();
  const { rows } = await sql`INSERT INTO world_boss_management_fees (id, ign, percent) VALUES (${id}, ${trimmed}, ${percentNum}) RETURNING *`;
  await logActivity(req, {
    action: 'create',
    entityType: 'world_boss_management_fee',
    entityId: id,
    description: `Added a ${percentNum}% management fee for "${trimmed}"`,
    after: { ign: trimmed, percent: percentNum },
  });
  res.status(201).json(serializeManagementFee(rows[0]));
});

app.delete('/api/world-boss-management-fees/:id', async (req, res) => {
  const { rows } = await sql`DELETE FROM world_boss_management_fees WHERE id = ${req.params.id} RETURNING *`;
  if (!rows.length) return res.status(404).json({ error: 'Not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'world_boss_management_fee',
    entityId: req.params.id,
    description: `Removed the management fee for "${rows[0].ign}"`,
    before: { ign: rows[0].ign, percent: Number(rows[0].percent) },
  });
  res.status(204).end();
});

function serializeSalaryPayout(row) {
  return {
    id: row.id,
    schedule: row.schedule,
    month: row.month,
    diamondPool: Number(row.diamond_pool),
    crowPool: Number(row.crow_pool),
    rows: row.rows || [],
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

// Salary payouts already sent, per schedule+month -- see salary_payouts in
// lib/db.js. The frontend subtracts these from the month's sold total so a
// later payout only covers loot sold since the last one.
app.get('/api/salary-payouts', async (req, res) => {
  const { rows } = await sql`SELECT * FROM salary_payouts ORDER BY created_at ASC`;
  res.json(rows.map(serializeSalaryPayout));
});

app.post('/api/salary-payouts', async (req, res) => {
  const { schedule, month, diamondPool, crowPool, rows: payoutRows } = req.body || {};
  if (!['world_boss', 'balthazard', 'aegis', 'boss115'].includes(schedule)) return res.status(400).json({ error: 'schedule must be world_boss, balthazard, aegis or boss115' });
  if (!/^\d{4}-\d{2}$/.test(String(month || ''))) return res.status(400).json({ error: 'month must be YYYY-MM' });
  const diamonds = Number(diamondPool) || 0;
  const crows = Number(crowPool) || 0;
  if (diamonds < 0 || crows < 0) return res.status(400).json({ error: 'pools cannot be negative' });
  if (diamonds === 0 && crows === 0) return res.status(400).json({ error: 'nothing to pay out -- both pools are 0' });
  const cleanRows = (Array.isArray(payoutRows) ? payoutRows : [])
    .filter((r) => r && typeof r.ign === 'string' && r.ign.trim())
    .map((r) => ({
      ign: r.ign.trim(),
      guildName: r.guildName || null,
      attendance: Number(r.attendance) || 0,
      diamonds: Number(r.diamonds) || 0,
      crows: Number(r.crows) || 0,
      // the guild's tax % at the time, so history keeps showing what was
      // actually charged even if that guild's rate changes later
      taxPercent: r.taxPercent === undefined || r.taxPercent === null || !Number.isFinite(Number(r.taxPercent)) ? null : Number(r.taxPercent),
      // the rest of the computation row, so a sent payout can still show its
      // full Salary Computation table after the live one moves on
      ...Object.fromEntries(
        ['growthRate', 'multiplier', 'baseShare', 'baseMult', 'normShare', 'diamondInitial', 'crowInitial', 'feePercent']
          .filter((k) => r[k] !== undefined && r[k] !== null && Number.isFinite(Number(r[k])))
          .map((k) => [k, Number(r[k])])
      ),
    }));
  const id = crypto.randomUUID();
  const { rows } = await sql`
    INSERT INTO salary_payouts (id, schedule, month, diamond_pool, crow_pool, rows, created_by)
    VALUES (${id}, ${schedule}, ${month}, ${diamonds}, ${crows}, ${JSON.stringify(cleanRows)}::jsonb, ${req.currentUser?.username || null})
    RETURNING *
  `;
  await logActivity(req, {
    action: 'create',
    entityType: 'salary_payout',
    entityId: id,
    description: `Recorded a ${WORLD_BOSS_SCHEDULES[schedule].label} salary payout for ${month} (${diamonds.toLocaleString()} diamonds, ${crows.toLocaleString()} crows)`,
    after: { schedule, month, diamondPool: diamonds, crowPool: crows, people: cleanRows.length },
  });
  res.status(201).json(serializeSalaryPayout(rows[0]));
});

// Per-guild diamond tax % -- see salary_guild_taxes in lib/db.js.
app.get('/api/salary-guild-taxes', async (req, res) => {
  const { rows } = await sql`SELECT guild_name, percent FROM salary_guild_taxes`;
  res.json(rows.map((r) => ({ guildName: r.guild_name, percent: Number(r.percent) })));
});

app.put('/api/salary-guild-taxes', async (req, res) => {
  const { guildName, percent } = req.body || {};
  const name = String(guildName || '').trim();
  if (!name) return res.status(400).json({ error: 'guildName is required' });
  const pct = Number(percent);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return res.status(400).json({ error: 'percent must be between 0 and 100' });
  const { rows: existing } = await sql`SELECT percent FROM salary_guild_taxes WHERE guild_name = ${name}`;
  await sql`
    INSERT INTO salary_guild_taxes (guild_name, percent, updated_at) VALUES (${name}, ${pct}, now())
    ON CONFLICT (guild_name) DO UPDATE SET percent = EXCLUDED.percent, updated_at = now()
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'salary_guild_tax',
    entityId: name,
    description: `Set the salary diamond tax for "${name}" to ${pct}%`,
    before: existing[0] ? { percent: Number(existing[0].percent) } : undefined,
    after: { percent: pct },
  });
  res.json({ guildName: name, percent: pct });
});

app.delete('/api/salary-payouts/:id', async (req, res) => {
  const { rows } = await sql`DELETE FROM salary_payouts WHERE id = ${req.params.id} RETURNING *`;
  if (!rows.length) return res.status(404).json({ error: 'Not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'salary_payout',
    entityId: req.params.id,
    description: `Removed a salary payout for ${rows[0].month} (${Number(rows[0].diamond_pool).toLocaleString()} diamonds, ${Number(rows[0].crow_pool).toLocaleString()} crows)`,
    before: serializeSalaryPayout(rows[0]),
  });
  res.status(204).end();
});

// Same key shape the monthly loot view merges items on (trim + collapse
// whitespace + lowercase) -- keeps this table's keys aligned with whatever
// row a saved source ends up attached to on the frontend.
function lootItemKey(name) {
  return String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

// Every item name that has a "drops from" boss set -- returned as a flat
// list rather than paginated since this is a small reference table (one row
// per distinct item ever annotated), not per-event data.
app.get('/api/loot-item-sources', async (req, res) => {
  const { rows } = await sql`SELECT item_key, item_name, boss_name, schedule FROM loot_item_sources`;
  res.json(rows.map((r) => ({ itemKey: r.item_key, itemName: r.item_name, bossName: r.boss_name, schedule: r.schedule || 'world_boss' })));
});

app.put('/api/loot-item-sources', async (req, res) => {
  const { itemName, bossName } = req.body || {};
  const schedule = scheduleFromBody(req, res);
  if (!schedule) return;
  const itemKey = lootItemKey(itemName);
  if (!itemKey) return res.status(400).json({ error: 'itemName is required' });
  const allowedBossNames = bossNamesForSchedule(schedule);
  if (bossName !== null && bossName !== undefined && !allowedBossNames.includes(bossName)) {
    return res.status(400).json({ error: `bossName must be one of: ${allowedBossNames.join(', ')}` });
  }
  await sql`
    INSERT INTO loot_item_sources (item_key, item_name, boss_name, schedule, updated_at)
    VALUES (${itemKey}, ${String(itemName).trim()}, ${bossName || null}, ${schedule}, now())
    ON CONFLICT (item_key, schedule) DO UPDATE SET item_name = EXCLUDED.item_name, boss_name = EXCLUDED.boss_name, updated_at = now()
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'loot_item_source',
    entityId: itemKey,
    description: `Set "${itemName}"'s drop source to ${bossName || 'unknown'}`,
    after: { itemName, bossName: bossName || null },
  });
  res.status(204).end();
});

function serializeSaleBatch(row) {
  return {
    id: row.id,
    itemKey: row.item_key,
    itemName: row.item_name,
    schedule: row.schedule || 'world_boss',
    quantity: Number(row.quantity),
    crowsValue: row.crows_value === null ? null : Number(row.crows_value),
    diamondsValue: row.diamonds_value === null ? null : Number(row.diamonds_value),
    soldAt: row.sold_at,
    createdBy: row.created_by,
    sourceAttendanceId: row.source_attendance_id,
    month: row.month || null,
  };
}

// One row per sale, independent of which kill(s) the sold pieces dropped
// from -- an item's Total Quantity is the sum of every drop across all
// kills (computed client-side from the events already loaded), and each
// batch here just records "N of them sold for this much, on this date".
app.get('/api/loot-sale-batches', async (req, res) => {
  const { rows } = await sql`SELECT * FROM loot_sale_batches ORDER BY sold_at DESC`;
  res.json(rows.map(serializeSaleBatch));
});

app.post('/api/loot-sale-batches', async (req, res) => {
  const { itemName, quantity, crowsValue, diamondsValue, soldAt, sourceAttendanceId } = req.body || {};
  const month = /^\d{4}-\d{2}$/.test(String(req.body?.month || '')) ? req.body.month : null;
  const schedule = scheduleFromBody(req, res);
  if (!schedule) return;
  const itemKey = lootItemKey(itemName);
  const quantityNum = Number(quantity);
  if (!itemKey) return res.status(400).json({ error: 'itemName is required' });
  if (!Number.isFinite(quantityNum) || quantityNum <= 0) return res.status(400).json({ error: 'quantity must be a positive number' });
  const crows = crowsValue === '' || crowsValue === null || crowsValue === undefined ? null : Number(crowsValue);
  const diamonds = diamondsValue === '' || diamondsValue === null || diamondsValue === undefined ? null : Number(diamondsValue);
  if (crows !== null && !Number.isFinite(crows)) return res.status(400).json({ error: 'crowsValue must be a number' });
  if (diamonds !== null && !Number.isFinite(diamonds)) return res.status(400).json({ error: 'diamondsValue must be a number' });

  const id = crypto.randomUUID();
  const { rows } = await sql`
    INSERT INTO loot_sale_batches (id, item_key, item_name, schedule, quantity, crows_value, diamonds_value, sold_at, created_by, source_attendance_id, month)
    VALUES (${id}, ${itemKey}, ${String(itemName).trim()}, ${schedule}, ${quantityNum}, ${crows}, ${diamonds}, ${soldAt ? new Date(soldAt) : new Date()}, ${req.currentUser.username}, ${sourceAttendanceId || null}, ${month})
    RETURNING *
  `;
  await logActivity(req, {
    action: 'create',
    entityType: 'loot_sale_batch',
    entityId: id,
    description: `Sold ${quantityNum} of "${itemName}"`,
    after: { itemName, quantity: quantityNum, crowsValue: crows, diamondsValue: diamonds, month },
  });
  res.status(201).json(serializeSaleBatch(rows[0]));
});

app.delete('/api/loot-sale-batches/:id', async (req, res) => {
  const { rows } = await sql`DELETE FROM loot_sale_batches WHERE id = ${req.params.id} RETURNING *`;
  if (!rows.length) return res.status(404).json({ error: 'Not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'loot_sale_batch',
    entityId: req.params.id,
    description: `Removed a sale of ${Number(rows[0].quantity)} "${rows[0].item_name}"`,
    before: { quantity: Number(rows[0].quantity), crowsValue: rows[0].crows_value, diamondsValue: rows[0].diamonds_value },
  });
  res.status(204).end();
});

function serializeRaffleWinner(row) {
  return { id: row.id, memberName: row.member_name, guildName: row.guild_name, item: row.item, createdAt: row.created_at };
}

// Standalone raffle draw stack, independent of any crusade -- newest first
// so the most recent draw shows at the top of the Winners list.
app.get('/api/raffle-winners', async (req, res) => {
  const { rows } = await sql`SELECT * FROM raffle_winners ORDER BY created_at DESC`;
  res.json(rows.map(serializeRaffleWinner));
});

// The winner itself is picked client-side (Math.random over whoever's
// checked and not already in the stack) -- this just persists that result.
app.post('/api/raffle-winners', async (req, res) => {
  const { memberName, guildName, item } = req.body || {};
  if (!memberName || !memberName.trim()) return res.status(400).json({ error: 'memberName is required' });

  const id = crypto.randomUUID();
  await sql`
    INSERT INTO raffle_winners (id, member_name, guild_name, item)
    VALUES (${id}, ${memberName.trim()}, ${guildName || null}, ${item ? item.trim() : null})
  `;
  const { rows } = await sql`SELECT * FROM raffle_winners WHERE id = ${id}`;
  await logActivity(req, {
    action: 'create',
    entityType: 'raffle_winner',
    entityId: id,
    description: `🎲 ${memberName.trim()} won the raffle${item && item.trim() ? ` (${item.trim()})` : ''}`,
    after: { memberName: memberName.trim(), guildName: guildName || null, item: item ? item.trim() : null },
  });
  res.status(201).json(serializeRaffleWinner(rows[0]));
});

// Lets the item be filled in (or corrected) after the draw, since you often
// don't know exactly what they won until you've handed it over.
app.put('/api/raffle-winners/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM raffle_winners WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'raffle winner not found' });

  const { item } = req.body || {};
  const nextItem = item !== undefined ? (item ? item.trim() : null) : existing.item;

  const { rows } = await sql`UPDATE raffle_winners SET item = ${nextItem} WHERE id = ${req.params.id} RETURNING *`;
  await logActivity(req, {
    action: 'update',
    entityType: 'raffle_winner',
    entityId: req.params.id,
    description: `Updated ${rows[0].member_name}'s raffle item to "${rows[0].item || '—'}"`,
    before: serializeRaffleWinner(existing),
    after: serializeRaffleWinner(rows[0]),
  });
  res.json(serializeRaffleWinner(rows[0]));
});

// Undoes a single draw -- that member goes back into the eligible pool.
app.delete('/api/raffle-winners/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT member_name FROM raffle_winners WHERE id = ${req.params.id}`;
  const { rowCount } = await sql`DELETE FROM raffle_winners WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'raffle winner not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'raffle_winner',
    entityId: req.params.id,
    description: `Removed "${existingRows[0]?.member_name}" from the raffle winners list`,
    before: existingRows[0] ? { name: existingRows[0].member_name } : undefined,
  });
  res.status(204).end();
});

// Clears the whole stack to start a fresh raffle -- everyone becomes
// eligible again.
app.delete('/api/raffle-winners', async (req, res) => {
  const { rows: countRows } = await sql`SELECT COUNT(*)::int AS count FROM raffle_winners`;
  await sql`DELETE FROM raffle_winners`;
  await logActivity(req, {
    action: 'delete',
    entityType: 'raffle_winner',
    entityId: 'all',
    description: `Cleared the raffle winners list (${countRows[0].count} winner${countRows[0].count === 1 ? '' : 's'})`,
  });
  res.status(204).end();
});

app.post('/api/crusades/:id/participants', async (req, res) => {
  const { rows: crusadeRows } = await sql`SELECT id FROM crusades WHERE id = ${req.params.id}`;
  if (!crusadeRows.length) return res.status(404).json({ error: 'crusade not found' });

  const { name, guildName, position, goldBid, partyNumber, partySlot, attended, manualDiamonds, override } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  const finalGoldBid = Number(goldBid) || 0;
  if (finalGoldBid < 0) return res.status(400).json({ error: 'goldBid must be a non-negative number' });
  const finalManualDiamonds = Number(manualDiamonds) || 0;
  if (finalManualDiamonds < 0) return res.status(400).json({ error: 'manualDiamonds must be a non-negative number' });
  const finalPartyNumber = Number(partyNumber) || 1;
  const finalPartySlot = Number(partySlot) || 1;

  const clash = await findCrusadeParticipantByName(req.params.id, name);
  if (clash) return res.status(409).json({ error: `${clash.name} is already on Team ${clash.party_number} — a member can only be on one team per crusade.` });
  const merc = await findCrusadeMercenaryByName(req.params.id, name);
  if (merc) return res.status(409).json({ error: `${merc.name} is a mercenary on this crusade — remove them from Mercenaries first to put them on a team.` });

  if (override !== true) {
    const violation = await crusadeStandingViolation(req.params.id, name, finalPartyNumber);
    if (violation) return res.status(409).json({ error: `${name.trim()}: ${violation}`, code: 'standing' });
  }

  const partyCount = await countCrusadePartySlot(req.params.id, finalPartyNumber, finalPartySlot);
  if (partyCount >= CRUSADE_PARTY_MAX_MEMBERS) {
    return res.status(400).json({ error: `Party ${finalPartySlot} on Team ${finalPartyNumber} already has ${CRUSADE_PARTY_MAX_MEMBERS} members — pick another party.` });
  }

  // Added to a team that already lost in bidding -> present; to a No Bidding
  // Required / Lose in Fight (non-Defense) team -> Max Bid -- same as everyone else on it
  const { rows: teamResultRows } = await sql`SELECT result, stance FROM crusade_teams WHERE crusade_id = ${req.params.id} AND team_number = ${finalPartyNumber}`;
  const finalAttended = attended === true || CRUSADE_ALL_PRESENT_RESULTS.includes(teamResultRows[0]?.result);
  const finalBid = CRUSADE_MAX_BID_RESULTS.includes(teamResultRows[0]?.result) && teamResultRows[0]?.stance !== 'Defense' ? CRUSADE_MAX_BID : finalGoldBid;

  const id = crypto.randomUUID();
  await sql`
    INSERT INTO crusade_participants (id, crusade_id, party_number, party_slot, name, guild_name, position, gold_bid, attended, manual_diamonds)
    VALUES (${id}, ${req.params.id}, ${finalPartyNumber}, ${finalPartySlot}, ${name.trim()}, ${guildName || null}, ${position || null}, ${finalBid}, ${finalAttended}, ${finalManualDiamonds})
  `;
  const { rows } = await sql`SELECT * FROM crusade_participants WHERE id = ${id}`;
  await upsertSovereignMember(rows[0].name, rows[0].guild_name, rows[0].position);
  await logActivity(req, {
    action: 'create',
    entityType: 'crusade_participant',
    entityId: id,
    description: `Added "${name.trim()}" to crusade roster`,
    after: { name: name.trim(), guildName: guildName || null, partyNumber: finalPartyNumber },
  });
  res.status(201).json(serializeCrusadeParticipant(rows[0]));
});

app.put('/api/crusades/:id/participants/:pid', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM crusade_participants WHERE id = ${req.params.pid} AND crusade_id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'participant not found' });

  const { name, guildName, position, goldBid, partyNumber, partySlot, attended, paid, manualDiamonds, override } = req.body || {};
  let nextName = existing.name;
  let nextGuildName = existing.guild_name;
  let nextPosition = existing.position;
  let nextGoldBid = existing.gold_bid;
  let nextPartyNumber = existing.party_number;
  let nextPartySlot = existing.party_slot;
  let nextAttended = existing.attended;
  let nextPaid = existing.paid;
  let nextManualDiamonds = existing.manual_diamonds;

  if (name !== undefined) {
    if (!name.trim()) return res.status(400).json({ error: 'name cannot be empty' });
    nextName = name.trim();
  }
  if (guildName !== undefined) nextGuildName = guildName || null;
  if (position !== undefined) nextPosition = position || null;
  if (goldBid !== undefined) {
    const n = Number(goldBid);
    if (Number.isNaN(n) || n < 0) return res.status(400).json({ error: 'goldBid must be a non-negative number' });
    nextGoldBid = n;
  }
  if (manualDiamonds !== undefined) {
    const n = Number(manualDiamonds);
    if (Number.isNaN(n) || n < 0) return res.status(400).json({ error: 'manualDiamonds must be a non-negative number' });
    nextManualDiamonds = n;
  }
  if (partyNumber !== undefined) nextPartyNumber = Number(partyNumber) || 1;
  if (partySlot !== undefined) nextPartySlot = Number(partySlot) || 1;
  if (attended !== undefined) nextAttended = !!attended;
  if (paid !== undefined) nextPaid = !!paid;

  if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
    const clash = await findCrusadeParticipantByName(req.params.id, nextName, req.params.pid);
    if (clash) return res.status(409).json({ error: `${clash.name} is already on Team ${clash.party_number} — a member can only be on one team per crusade.` });
    const merc = await findCrusadeMercenaryByName(req.params.id, nextName);
    if (merc) return res.status(409).json({ error: `${merc.name} is a mercenary on this crusade — remove them from Mercenaries first to put them on a team.` });
  }

  if (nextPartyNumber !== existing.party_number && override !== true) {
    const violation = await crusadeStandingViolation(req.params.id, nextName, nextPartyNumber);
    if (violation) return res.status(409).json({ error: `${nextName}: ${violation}`, code: 'standing' });
  }

  if (nextPartyNumber !== existing.party_number || nextPartySlot !== existing.party_slot) {
    const partyCount = await countCrusadePartySlot(req.params.id, nextPartyNumber, nextPartySlot, req.params.pid);
    if (partyCount >= CRUSADE_PARTY_MAX_MEMBERS) {
      return res.status(400).json({ error: `Party ${nextPartySlot} on Team ${nextPartyNumber} already has ${CRUSADE_PARTY_MAX_MEMBERS} members — pick another party.` });
    }
  }

  const { rows } = await sql`
    UPDATE crusade_participants SET
      name = ${nextName}, guild_name = ${nextGuildName}, position = ${nextPosition},
      gold_bid = ${nextGoldBid}, party_number = ${nextPartyNumber}, party_slot = ${nextPartySlot},
      attended = ${nextAttended}, paid = ${nextPaid}, manual_diamonds = ${nextManualDiamonds}
    WHERE id = ${req.params.pid}
    RETURNING *
  `;
  await upsertSovereignMember(rows[0].name, rows[0].guild_name, rows[0].position);
  await logActivity(req, {
    action: 'update',
    entityType: 'crusade_participant',
    entityId: req.params.pid,
    description: `Updated "${rows[0].name}" in crusade roster`,
    before: serializeCrusadeParticipant(existing),
    after: serializeCrusadeParticipant(rows[0]),
  });
  res.json(serializeCrusadeParticipant(rows[0]));
});

app.delete('/api/crusades/:id/participants/:pid', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT name FROM crusade_participants WHERE id = ${req.params.pid} AND crusade_id = ${req.params.id}`;
  const { rowCount } = await sql`DELETE FROM crusade_participants WHERE id = ${req.params.pid} AND crusade_id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'participant not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'crusade_participant',
    entityId: req.params.pid,
    description: `Removed "${existingRows[0]?.name}" from crusade roster`,
    before: existingRows[0] ? { name: existingRows[0].name } : undefined,
  });
  res.status(204).end();
});

// Catches whatever the per-route async wrapper above forwards -- always
// last, and takes 4 args so Express recognizes it as an error handler.
app.use((err, req, res, next) => {
  console.error('Unhandled error in route:', err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'something went wrong on the server' });
});

module.exports = app;
