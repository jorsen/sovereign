// What the 115 Boss (Turga, Gillaot and Frezam, level 115 Unique monsters)
// drops: their drop lists on nightcrows.th.gl/db/bestiary (monster_turga,
// monster_gillaot, monster_frezam), read 2026-12-26. The three share
// everything but their gear. Arcane scrolls: Superior only.
const SHARED = [
  ...['Discipline', 'Escalation', 'Wisdom', 'Prosperity'].map((k) => `Superior Arcane Scroll of ${k}`),
  "Aldebaran's Escalation", "Toliman's Flash", "Regulus' Justice", "Kraz's Courage", "Polis' Wit", "Altair's Combat Spirit",
  "Antares' Perseverance", "Deneb's Authority", "Spica's Wish", "Capella's Serenity", "Canopus' Scrutiny",
  "Aldebaran's Perseverance", "Toliman's Dispassion", "Regulus' Resolution", "Kraz's Intention", "Polis' Resolve",
  "Altair's Prayer", "Antares' Sagacity", "Deneb's Truth", "Spica's Sincerity", "Capella's Principle", "Canopus' Tuning",
  "Sirius' Prayer", "Alioth's Endurance", "Procyon's Conviction", "Polaris' Honesty", "Castor's Progress", "Markab's Honor",
  "Bellatrix's Heart", "Bellatrix's Faith", "Bellatrix's Oath", "Bellatrix's Blessing", "Betelgeuse's Promise",
  "Betelgeuse's Veneration", "Arcturus' Fortitude", "Arcturus' Humility",
  'Blessing Stone of the Sun', 'Blessing Stone of Dawn', 'Golden Inner Armor Insignia Fragment',
  ...['Frenzy: Gush of Blades', 'Spiral Strike', 'Judgment of Protection', 'Double Slash', 'Piercing Arrow', 'Blade Surge',
    'Piercing Barrage', 'Frost Crystal', 'Fetters of Stigma', 'Moonlight: Flip Side', 'Wave of Flames', 'Siphon'].map((s) => `Skill Book - ${s} I`),
];
const GEAR = [
  // Turga
  "House of Capet's Chest Armor", 'Earrings of Exaltation', "House of Nemanji's Chest Armor", "House of Arpad's Chest Armor",
  "House of Alpin's Spellbook", "House of Capet's Gloves",
  // Gillaot
  "House of Burgundy's Boots", "House of Nemanji's Dagger", 'Belt of Exaltation', "House of Arpad's Wand",
  "House of Alpin's Claw Ring", "House of Alpin's Orb",
  // Frezam
  "House of Arpad's Shoes", "House of Burgundy's Greatsword", "House of Burgundy's Shield", "House of Capet's Helmet",
  "House of Arpad's Orb", "House of Nemanji's Bow",
];
const BOSS_115_DROPS = [...SHARED, ...GEAR];

module.exports = { BOSS_115_DROPS };
