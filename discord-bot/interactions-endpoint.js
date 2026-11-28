// Chooses who answers Discord buttons, forms and /uniongr:
//   node interactions-endpoint.js pc       this PC's bot (no Vercel needed;
//                                          nothing answers while the PC is off)
//   node interactions-endpoint.js vercel   the website (needs Vercel up)
//   node interactions-endpoint.js          show the current setting
// Discord sends interactions to the "Interactions Endpoint URL" when the app
// has one, and over the bot's gateway connection when it doesn't.
require('dotenv').config();

const VERCEL_URL = `${(process.env.SITE_URL || 'https://sovereign-nightcrows.vercel.app').replace(/\/+$/, '')}/api/discord-interactions`;
const api = (method, body) => fetch('https://discord.com/api/v10/applications/@me', {
  method,
  headers: { Authorization: `Bot ${process.env.DISCORD_TOKEN}`, 'Content-Type': 'application/json' },
  ...(body ? { body: JSON.stringify(body) } : {}),
}).then(async (res) => {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Discord answered ${res.status}: ${JSON.stringify(data)}`);
  return data;
});
const describe = (app) => (app.interactions_endpoint_url ? `the website (${app.interactions_endpoint_url})` : 'this PC\'s bot');

(async () => {
  const mode = process.argv[2];
  if (!mode) return console.log(`Interactions are answered by ${describe(await api('GET'))}.`);
  if (!['pc', 'vercel'].includes(mode)) throw new Error('usage: node interactions-endpoint.js [pc | vercel]');
  // Discord checks a new URL by calling it, so "vercel" fails while the site is down.
  const app = await api('PATCH', { interactions_endpoint_url: mode === 'pc' ? '' : VERCEL_URL });
  console.log(`Interactions are now answered by ${describe(app)}.`);
})().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exitCode = 1;
});
