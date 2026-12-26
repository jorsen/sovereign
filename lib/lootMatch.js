// Completes item names read off the loot list. The game cuts long names off
// at the edges ("al of Advancement", "illiant Blessing Stone", "r Seal of
// Advanceme"), so each fragment is matched against the item names the site
// already has, anywhere inside them, allowing a couple of OCR slips.
//
// Pure functions: the caller passes the known items in (see
// loadKnownItems in attendanceRecords.js).

const norm = (s) => String(s || '').toLowerCase().normalize('NFKC').replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();

// substringDistance: edit distance between a fragment and the best-matching
// stretch of a name -- skipping the start or end of the name is free, since
// the game cuts names off there.
const { textLang, keyFor, substringDistance } = require('./gameText');

// A loot list from a game in Thai or Chinese: its names are matched against
// the items' names in that language (itemNamesThai.js, itemNamesChinese.js)
// and saved under the English one.
const { THAI_ITEM_NAMES } = require('./itemNamesThai');
const { BOSS_DROPS } = require('./nightCrowsItems');
const { CHINESE_ITEM_NAMES } = require('./itemNamesChinese');

// A fragment's first and last characters are often a cut-off letter or a
// misread one ("Advancemel"), so a match needs ~85% of it to line up.
const MIN_SCORE = 0.85;
// Long fragments (10+ letters) may be off a little more: a stray "ent" in
// "scendent'sRemnant" for Forgotten Transcend's Remnant.
const LONG_MIN_SCORE = 0.8;

// Spaces don't count: the loot list's tight columns often drop or add them.
// Thai or Chinese text keeps its own letters (gameText.js), so the trainer
// can learn those names too; English text is unchanged.
const squash = (s) => {
  const lang = textLang(s);
  return lang ? keyFor(lang)(s) : norm(s).replace(/ /g, '');
};
// Each English item's names in each language, as keys (by the item's
// squashed English name, so "Pitch-black ..." finds "Pitch Black ...").
const foreignKeys = (table, lang) => new Map(Object.entries(table).map(([en, names]) => [norm(en).replace(/ /g, ''), names.map(keyFor(lang))]));
const FOREIGN_KEYS = { th: foreignKeys(THAI_ITEM_NAMES, 'th'), zh: foreignKeys(CHINESE_ITEM_NAMES, 'zh') };
// Chinese names are short and each character is read right or wrong whole:
// "冰凍之淚" with one character off is 75% alike. Names under 4 characters
// must be read exactly.
const ZH_MIN_SCORE = 0.75;
// Key the trainer stores a loot fragment under.
const lootKey = (fragment) => squash(fragment);

/**
 * @param {string} fragment  item name as read, possibly cut off
 * @param {string} bossName  the boss that dropped it
 * @param {Array<{ name: string, boss: string, count: number }>} known
 *   item names on the site, with how often each boss has dropped them
 * @param {Map<string, string>} [learned]  trainer: fragments confirmed before
 *   (lootKey -> item name), from loadLearnedItems
 * @param {{ icon?: string, icons?: Map<string, string[]> }} [look]  the row's
 *   icon fingerprint (lootOcr) and the icons learned per item name
 * @returns {{ name: string, confident: boolean, matched: boolean, byText: boolean, candidates?: string[] }}
 *   byText: the text alone named the item (so its icon can be learned);
 *   candidates: the items a cut-off name fits equally, when it couldn't be
 *   settled (not matched then -- shown with ❓, not saved)
 */
// A boss whose whole drop list is known (BOSS_DROPS): read against that
// list first, and only when nothing on it fits against everything.
function completeItemName(fragment, bossName, known, learned, look = {}) {
  const own = BOSS_DROPS[bossName];
  if (own) {
    const allowed = new Set(own.map((n) => n.toLowerCase()));
    const ownKnown = known.filter((k) => allowed.has(k.name.toLowerCase()));
    const done = ownKnown.length ? completeFrom(fragment, bossName, ownKnown, learned, look) : null;
    if (done?.matched) return done;
  }
  return completeFrom(fragment, bossName, known, learned, look);
}
function completeFrom(fragment, bossName, known, learned, look = {}) {
  const f = squash(fragment);
  const lang = textLang(fragment); // 'th' / 'zh', or null for English
  if (f.length < (lang === 'zh' ? 2 : 4)) return { name: fragment, confident: false, matched: false };
  const minScore = lang === 'zh' ? (f.length >= 4 ? ZH_MIN_SCORE : 1) : f.length >= 10 ? LONG_MIN_SCORE : MIN_SCORE;

  // One entry per distinct item name: how often it dropped at all, and from
  // this boss.
  const byName = new Map();
  for (const k of known) {
    const e = byName.get(k.name) || { name: k.name, total: 0, fromBoss: 0 };
    e.total += k.count;
    if (k.boss === bossName) e.fromBoss += k.count;
    byName.set(k.name, e);
  }

  // Thai or Chinese text: what the trainer learned that exact text to be
  // first (a name named by its icon, or fixed by an admin, on an earlier list).
  if (lang) {
    const learnedName = learned?.get(f);
    if (learnedName && byName.has(learnedName)) return { name: learnedName, confident: true, matched: true, byText: true };
  }
  // What the text is compared with: the item's English name, or for Thai or
  // Chinese text its names in that language (an item with none is left to
  // its icon).
  const keysOf = lang ? (name) => FOREIGN_KEYS[lang].get(norm(name).replace(/ /g, '')) || [] : (name) => [squash(name)];

  const scored = [...byName.values()]
    .map((e) => {
      const keys = keysOf(e.name);
      if (!keys.length) return null;
      // Chinese: the icon's edge is often read as one extra character in
      // front ("了冰凍之滬" for 冰凍之淚), so the name without it counts too.
      const scoreOf = (k) => Math.max(1 - substringDistance(f, k) / f.length, lang === 'zh' && f.length >= 5 ? 1 - substringDistance(f.slice(1), k) / (f.length - 1) : 0);
      return { ...e, exact: keys.includes(f), score: Math.max(...keys.map(scoreOf)) };
    })
    .filter((e) => e && e.score >= minScore)
    // A full name read whole ("Blessing Stone") is that item, not a longer
    // one containing it. Otherwise the best text match; among equally good
    // ones, what this boss drops, then what drops most overall (the usual
    // spelling over a one-off typo).
    .sort((a, b) => b.exact - a.exact || b.score - a.score || b.fromBoss - a.fromBoss || b.total - a.total || a.name.length - b.name.length);

  if (!scored.length) {
    const garbled = lang ? null : clearWinner(f, byName) || garbledScroll(f, look, [...byName.keys()]);
    if (garbled) return garbled;
    // Garbled beyond reading: the icon may still say which item it is.
    const seen = iconMatch(look, [...byName.keys()]);
    return seen ? { name: seen, confident: true, matched: true, byText: false } : { name: fragment, confident: false, matched: false };
  }
  const best = scored[0];
  if (best.exact) return { name: best.name, confident: true, matched: true, byText: true };
  // Every item the text fits as well as the best one. One: that's it.
  const tied = scored.filter((e) => best.score - e.score < 0.001);
  if (tied.length === 1) {
    const learnedName = learned?.get(f);
    return { name: learnedName && byName.has(learnedName) ? learnedName : best.name, confident: true, matched: true, byText: true };
  }
  // A cut-off name several items end with ("Enhancement Scroll": Brilliant
  // Armor, Pitch Black Accessory, ...): the text can't tell. The icon can,
  // once this item's icon has been seen before. Reference pictures first:
  // they compare the symbol's shape too, while learned icons are colors only
  // -- and the four Brilliant (or Pitch Black) scrolls share their colors
  // (3-7 apart), so a learned Brilliant Armor icon took a Brilliant Weapon
  // scroll (crossed swords) on a Ducas list.
  const names = tied.map((e) => e.name);
  const seen = sealMatch(look, names) || referenceMatch(look, names) || iconMatch(look, names);
  if (seen) return { name: seen, confident: true, matched: true, byText: false };
  // No icon to go by yet: the best guess from what this boss (then any boss)
  // dropped before -- only a guess (it picked Pitch Black Accessory for a
  // Brilliant Armor scroll once). `candidates` stays on it so the icon is
  // learned from the record: whichever candidate is on it after admins'
  // fixes, and from then on the icon decides.
  return { name: best.name, confident: false, matched: true, byText: false, candidates: names };
}

// The item among `names` whose learned icon this row's icon matches: the
// same item's icon differs by ~0-9 between screenshots (size, JPEG), other
// items' by 12+.
const ICON_SAME_ITEM = 10;
const ICON_MIN_LEAD = 4;
// Reference icons (lib/itemIcons.json, from in-game pictures of the items):
// the 8 enhancement scrolls are "... Enhancement Scroll" on a cut-off loot
// row. Brilliant vs Pitch Black differ in color (6x6 fingerprint, ~31
// apart); Weapon / Armor / Accessory / Artifact only in the symbol (shape
// fingerprint: ~0.3 same symbol, 0.5+ different). Score = shape + color/100.
const REFERENCE_ICONS = require('./itemIcons.json');
const REF_MAX_SCORE = 0.5;
const REF_MIN_LEAD = 0.12;
function referenceMatch({ icon, shape } = {}, names) {
  if (!icon || !shape) return null;
  const { iconDistance, shapeDistance } = require('./lootOcr');
  const lower = names.map((n) => n.toLowerCase());
  const ranked = REFERENCE_ICONS
    .filter((r) => lower.includes(r.name.toLowerCase()))
    .map((r) => ({ name: names[lower.indexOf(r.name.toLowerCase())], score: shapeDistance(shape, r.shape) + iconDistance(icon, r.color) / 100 }))
    .sort((a, b) => a.score - b.score);
  const [best, next] = ranked;
  if (!best) return null;
  // When the color leaves no doubt which family it is (Brilliant vs Pitch
  // Black: ~4-12 from its own, 30+ from the other), a blurrier symbol may
  // score worse and still be told apart: Tandallon's second Pitch Black
  // Weapon scroll scored 0.75 (its twin on the same list 0.47) and was
  // guessed as Brilliant Weapon.
  const family = (name) => name.toLowerCase().split(' ').slice(0, name.toLowerCase().startsWith('pitch black') ? 2 : 1).join(' ');
  const colorOf = (name) => iconDistance(icon, REFERENCE_ICONS.find((r) => r.name.toLowerCase() === name.toLowerCase()).color);
  const own = colorOf(best.name);
  const others = ranked.filter((r) => family(r.name) !== family(best.name)).map((r) => colorOf(r.name));
  const clearFamily = own <= REF_FAMILY_COLOR && others.length && Math.min(...others) >= REF_OTHER_FAMILY_COLOR;
  if (best.score > (clearFamily ? REF_MAX_SCORE_CLEAR_FAMILY : REF_MAX_SCORE)) return null;
  if (next && next.score - best.score < REF_MIN_LEAD) return null;
  return best.name;
}
// The Arcane Scrolls (plain, Higher, Superior) share one picture and differ
// only in the seal's color (lootOcr's symbolHue, measured on the game's own
// icons from nightcrows.th.gl): a cut-off "Higher Arcane Scroll o" is told
// apart by it. Stormid 12.10: a purple seal was guessed as Wisdom.
const SEAL_HUES = { Discipline: 356, Escalation: 34, Wisdom: 205, Prosperity: 276 };
const SEAL_MAX_OFF = 30;
function sealMatch({ hue } = {}, names) {
  if (hue == null) return null;
  const off = (a, b) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
  const kinds = Object.keys(SEAL_HUES).filter((k) => off(hue, SEAL_HUES[k]) <= SEAL_MAX_OFF);
  if (kinds.length !== 1) return null;
  const fits = names.filter((n) => /arcane scroll of/i.test(n) && n.toLowerCase().endsWith(kinds[0].toLowerCase()));
  // Only when the scroll's kind is all that's in doubt: one name left.
  return fits.length === 1 && names.every((n) => /arcane scroll of/i.test(n)) ? fits[0] : null;
}
// An Arcane Scroll name read as junk ("ieiscnollofiEuospetity" for Superior
// Arcane Scroll of Prosperity, 115 Boss 12.25): the seal's color names the
// kind, and the text has to end like that kind too. Only when one scroll of
// that kind is among `names` (a boss with one scroll tier).
function garbledScroll(f, look, names) {
  if (look.hue == null) return null;
  const off = (a, b) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
  const kinds = Object.keys(SEAL_HUES).filter((k) => off(look.hue, SEAL_HUES[k]) <= SEAL_MAX_OFF);
  if (kinds.length !== 1) return null;
  const kind = kinds[0].toLowerCase();
  if (levenshtein(f.slice(-kind.length), kind) > kind.length * 0.45) return null;
  const fits = names.filter((n) => /arcane scroll of/i.test(n) && n.toLowerCase().endsWith(kind));
  return fits.length === 1 ? { name: fits[0], confident: true, matched: true, byText: false } : null;
}
function levenshtein(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
const REF_FAMILY_COLOR = 15;
const REF_OTHER_FAMILY_COLOR = 25;
const REF_MAX_SCORE_CLEAR_FAMILY = 0.85;

// A loot row with no readable name (greyed out, blurred): named by its icon
// alone -- first from icons learned off past records (any item), then from
// the reference pictures (lib/itemIcons.json). Null if neither is clear.
function itemFromIcon({ icon, shape, icons } = {}) {
  if (!icon) return null;
  // References first (color + shape); learned icons are colors only.
  const byReference = referenceMatch({ icon, shape }, REFERENCE_ICONS.map((r) => r.name));
  if (byReference) return byReference;
  return icons?.size ? iconMatch({ icon, icons }, [...icons.keys()]) : null;
}

function iconMatch({ icon, icons } = {}, names) {
  if (!icon || !icons?.size) return null;
  const { iconDistance } = require('./lootOcr');
  const ranked = names
    .map((name) => ({ name, d: Math.min(Infinity, ...(icons.get(name) || []).map((x) => iconDistance(icon, x))) }))
    .sort((a, b) => a.d - b.d);
  const [best, next] = ranked;
  if (!best || best.d > ICON_SAME_ITEM) return null;
  if (next && next.d - best.d < ICON_MIN_LEAD) return null;
  return best.name;
}

// A long row read badly all through ("EaeencelniEurses" for Essence of
// Curses: 63% alike, nothing else above 44%) still names an item when one
// item is far ahead of every other -- a garbled read of a real item, not an
// item missing from the site's list.
const GARBLED_MIN_LENGTH = 12;
const GARBLED_MIN_SCORE = 0.55;
const GARBLED_MIN_LEAD = 0.15;
function clearWinner(f, byName) {
  if (f.length < GARBLED_MIN_LENGTH) return null;
  const [best, next] = [...byName.values()]
    .map((e) => ({ name: e.name, score: 1 - substringDistance(f, squash(e.name)) / f.length }))
    .sort((a, b) => b.score - a.score);
  if (!best || best.score < GARBLED_MIN_SCORE || best.score - (next?.score ?? 0) < GARBLED_MIN_LEAD) return null;
  return { name: best.name, confident: false, matched: true, byText: true };
}

module.exports = { completeItemName, lootKey, itemFromIcon };
