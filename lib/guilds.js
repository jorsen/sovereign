// Guild names live in one place: the crusade_guilds table (Manage Guilds).
// Guilds with growth = true are the ones /uniongr offers and Growth Rate
// accepts. Renaming a guild there renames it in every record and updates
// the /uniongr choices in Discord, so nothing else needs editing by hand.
const { sql } = require('./db');

async function getGrowthGuilds() {
  const { rows } = await sql`SELECT name FROM crusade_guilds WHERE growth ORDER BY created_at ASC`;
  return rows.map((r) => r.name);
}

// Every table that stores a guild by name. Returns { table: rowsChanged }.
async function renameGuildEverywhere(oldName, newName) {
  if (!oldName || !newName || oldName === newName) return {};
  const counts = {};
  const run = async (table, query) => {
    const { rowCount } = await query;
    if (rowCount) counts[table] = rowCount;
  };
  await run('crusade_fees', sql`UPDATE crusade_fees SET guild_name = ${newName} WHERE guild_name = ${oldName}`);
  await run('crusade_mercenaries', sql`UPDATE crusade_mercenaries SET guild_name = ${newName} WHERE guild_name = ${oldName}`);
  await run('crusade_default_fees', sql`UPDATE crusade_default_fees SET guild_name = ${newName} WHERE guild_name = ${oldName}`);
  await run('crusade_participants', sql`UPDATE crusade_participants SET guild_name = ${newName} WHERE guild_name = ${oldName}`);
  await run('sovereign_members', sql`UPDATE sovereign_members SET guild_name = ${newName} WHERE guild_name = ${oldName}`);
  await run('raffle_winners', sql`UPDATE raffle_winners SET guild_name = ${newName} WHERE guild_name = ${oldName}`);
  await run('growth_submissions', sql`UPDATE growth_submissions SET guild_name = ${newName} WHERE guild_name = ${oldName}`);
  await run('growth_rate_history', sql`UPDATE growth_rate_history SET guild_name = ${newName} WHERE guild_name = ${oldName}`);
  await run('ign_change_requests', sql`UPDATE ign_change_requests SET guild_name = ${newName} WHERE guild_name = ${oldName}`);
  await run('world_boss_attendees', sql`UPDATE world_boss_attendees SET guild_name = ${newName} WHERE guild_name = ${oldName}`);
  // guild_name is the primary key here: keep the new name's own tax if it
  // already has one, otherwise move the old one across.
  const { rows: taken } = await sql`SELECT 1 FROM salary_guild_taxes WHERE guild_name = ${newName}`;
  if (taken.length) await run('salary_guild_taxes', sql`DELETE FROM salary_guild_taxes WHERE guild_name = ${oldName}`);
  else await run('salary_guild_taxes', sql`UPDATE salary_guild_taxes SET guild_name = ${newName} WHERE guild_name = ${oldName}`);
  return counts;
}

function withGuildChoices(options, choices) {
  return (options || []).map((o) => ({
    ...o,
    ...(o.name === 'guild' && o.type === 3 ? { choices } : {}),
    ...(o.options ? { options: withGuildChoices(o.options, choices) } : {}),
  }));
}

// Rewrites the guild choices on /uniongr (global and per-server copies)
// to match the table. Needs DISCORD_TOKEN; returns how many it updated.
async function syncDiscordGuildChoices() {
  const token = process.env.DISCORD_TOKEN;
  if (!token) return { updated: 0, skipped: 'DISCORD_TOKEN is not set' };
  const headers = { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' };
  const api = 'https://discord.com/api/v10';
  const get = async (p) => {
    const res = await fetch(`${api}/${p}`, { headers });
    if (!res.ok) throw new Error(`GET ${p} -> ${res.status}`);
    return res.json();
  };
  const choices = (await getGrowthGuilds()).slice(0, 25).map((name) => ({ name, value: name }));
  const app = await get('applications/@me');
  const servers = await get('users/@me/guilds');
  const scopes = [`applications/${app.id}/commands`, ...servers.map((s) => `applications/${app.id}/guilds/${s.id}/commands`)];
  let updated = 0;
  for (const scope of scopes) {
    const commands = await get(scope).catch(() => []);
    for (const cmd of commands) {
      if (cmd.name !== 'uniongr') continue;
      const res = await fetch(`${api}/${scope}/${cmd.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ options: withGuildChoices(cmd.options, choices) }),
      });
      if (!res.ok) throw new Error(`PATCH /uniongr -> ${res.status} ${await res.text().catch(() => '')}`);
      updated++;
    }
  }
  return { updated };
}

module.exports = { getGrowthGuilds, renameGuildEverywhere, syncDiscordGuildChoices };
