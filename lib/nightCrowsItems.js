// Night Crows item names, spelled as the game shows them -- seeded so the
// loot reader can complete cut-off names ("...vonia Knights Gloves") even
// for items no record on the site has yet. Source: the drop lists of
// every world boss the guild fights on https://nightcrows.th.gl/db (the
// game's own English text), read 2026-11-21 and 2026-12-10. Add new items
// here (or in extraItems.js) as they turn up. A name the site's records already use with other spacing or
// punctuation is skipped in favor of the records' spelling (loadKnownItems).
const NIGHT_CROWS_ITEMS = [
  // Insignia
  'Golden Inner Armor Insignia Fragment', 'Golden Inner Armor Insignia',
  'Red Cross Insignia Fragment', 'Red Cross Insignia',
  'Golden Cape Insignia Fragment', 'Golden Cape Insignia',
  // Every other insignia in the game (nightcrows.th.gl/db, 2026-12-08): a
  // cut-off "...ak Insignia Fragment" is Golden Daybreak, but with Daybreak
  // unknown it was completed as Black Hawk (Hakir 12.08).
  'Golden Daybreak Insignia Fragment', 'Golden Daybreak Insignia',
  'Black Hawk Insignia Fragment', 'Silver Shield Insignia Fragment', 'Silver Shield Insignia',
  ...['Belt', 'Bottoms', 'Cuirass', 'Earrings', 'Gloves', 'Helmet', 'Necklace', 'Ring', 'Shoes'].flatMap((k) => [`Golden ${k} Insignia Fragment`, `Golden ${k} Insignia`]),
  'Golden Bracelet Insignia', 'Golden Shoulder Strap Insignia', 'Distinction Insignia', "Lionheart's Sacred Insignia",
  // Remnants
  "Forgotten Ruler's Remnant", "Forgotten Immortal's Remnant", "Forgotten Transcendent's Remnant", "Forgotten Arbiter's Remnant",
  // Arcane scrolls
  ...['Discipline', 'Escalation', 'Wisdom', 'Prosperity'].flatMap((k) => [`Arcane Scroll of ${k}`, `Higher Arcane Scroll of ${k}`, `Superior Arcane Scroll of ${k}`]),
  'Higher Seal of Advancement',
  // Enhancement scrolls and refinement stones
  ...['Weapon', 'Armor', 'Accessory', 'Artifact'].flatMap((k) => [`Brilliant ${k} Enhancement Scroll`, `Pitch-black ${k} Enhancement Scroll`]),
  'Brilliant Weapon Refinement Stone', 'Brilliant Armor Refinement Stone', 'Brilliant Accessory Refinement Stone',
  // Blessing stones and other materials
  'Blessing Stone', 'Brilliant Blessing Stone', 'Blessing Stone of Dawn', 'Blessing Stone of the Sun',
  'Frozen Tear', 'Piece of the Sky', "Star's Soul", "Star's Soul Fragment",
  'Aura of Intense Manifestation', 'Aura of Silent Manifestation', 'Aura of Circulating Manifestation',
  "Ancient Master's Alloy", 'Source of Wisdom', 'Magical Rune Slate', 'Meticulous Aircraft Component', 'Essence of Curses',
  "Rootless Tree's Justice", "Night Crows Captain's Freedom", 'Initiative of Undaunted Sea Breeze', 'Faith of the Immutable Bond',
  'Time Recharger - Masarta Special Dungeon',
  // Star stones (Balthazard)
  "Aldebaran's Escalation", "Toliman's Flash", "Regulus' Justice", "Kraz's Courage", "Polis' Wit", "Altair's Combat Spirit",
  "Antares' Perseverance", "Deneb's Authority", "Spica's Wish", "Capella's Serenity", "Canopus' Scrutiny", "Aldebaran's Perseverance",
  "Toliman's Dispassion", "Regulus' Resolution", "Kraz's Intention", "Polis' Resolve", "Altair's Prayer", "Antares' Sagacity",
  "Deneb's Truth", "Spica's Sincerity", "Capella's Principle", "Canopus' Tuning", "Sirius' Prayer", "Alioth's Endurance",
  "Procyon's Conviction", "Polaris' Honesty", "Castor's Progress", "Markab's Honor", "Bellatrix's Heart", "Bellatrix's Faith",
  "Bellatrix's Oath", "Bellatrix's Blessing", "Betelgeuse's Promise", "Betelgeuse's Veneration", "Arcturus' Fortitude", "Arcturus' Humility",
  // Skill books (I) and appendices (II)
  ...['Frenzy: Gush of Blades', 'Spiral Strike', 'Judgment of Protection', 'Double Slash', 'Piercing Arrow', 'Blade Surge', 'Frost Crystal',
    'Fetters of Stigma', 'Piercing Barrage', 'Moonlight: Flip Side', 'Siphon', 'Erosion', 'Frenzy: Rupture', 'Mark of Pain'].map((s) => `Skill Book - ${s} I`),
  ...['Frenzy: Rupture', 'Mark of Pain', 'Frenzy: Gush of Blades', 'Spiral Strike', 'Judgment of Protection', 'Double Slash', 'Piercing Arrow',
    'Blade Surge', 'Piercing Barrage', 'Frost Crystal', 'Fetters of Stigma', 'Moonlight: Flip Side', 'Wave of Flames', 'Siphon'].map((s) => `Skill Book Appendix - ${s} II`),
  // Boss gear
  'Necklace of Honor', 'Necklace of Exaltation', 'Necklace of Acclaim', 'Belt of Honor', 'Belt of Exaltation', 'Belt of Glory',
  "House of Avis' Chest Armor", "House of Avis' Gloves", 'Avis Insignia Cape', "House of Burgundy's Gaiters", "House of Burgundy's Boots",
  "House of Burgundy's Gloves", "House of Merowinger's Boots", "House of Merowinger's Gloves", "House of Merowinger's Gaiters",
  "House of Babenberg's Decor Knot", "House of Babenberg's Scabbard", "House of Grimaldi's Wand", "House of Grimaldi's Rosary",
  "House of Grimaldi's Chest Armor", "House of Grimaldi's Gaiters", "House of Grimaldi's Gloves", "House of Nemanji's Gloves",
  "House of Nemanji's Shoes", "House of Capet's Gloves", "House of Capet's Boots", 'Capet Insignia Cape', "House of Arpad's Gloves",
  "House of Alpin's Gloves", "House of Alpin's Chest Armor",
  'Komo Longspear', 'Irletta Longbow', 'Sancona Staff', 'Fossa Rosary', 'Fossa Twin Sword', 'Fossa Wand', 'Alaine Sword',
  'Nervad Longbow', 'Colia Longspear', 'Kildebat Wand', 'Skanina Sword', 'Monteno Greatsword', 'Monteno Bow', 'Silvain Dagger',
  'Silvain Spear', 'Tronetel Rosary', 'Tronetel Twin Sword', 'Tronetel Wand', 'Celano Grimoire', 'Celano Staff', 'Daniphel Espada',
  "Endaimon's Twin Sword", "Hotura's Twin Sword", "Hotura's Dagger", "Maltanis' Two-handed Sword", "Kafka's Hook Staff",
  "Kafka's Hook Wand", "Kafka's Gauntlet",
  "Protector's Ring", "Protector's Necklace", "Protector's Belt", "Protector's Earrings", "Seeker's Necklace", "Watcher's Necklace",
  "Adventurer's Necklace",
  'Trieste Knights Vest', 'Trieste Knights Gloves', 'Malta Knights Chest Armor', 'Livonia Knights Gloves', 'Holy See Knights Boots',
  'Santiago Knights Gloves', 'Avitz Knights Gloves',
  'Night Crows Heavy Armored Helmet', 'Night Crows Iron Wall Cape', 'Night Crows Shield', 'Night Crows Heavy Armored Shoes',
  'Night Crows Dagger', 'Night Crows Rosary',
  // Drops of Stormid of Onrush, Hakir, Damiross, Melville, Ruined Knight,
  // Awakened Panderre, Ducas, Dergio and Aegis (nightcrows.th.gl/db/bestiary,
  // read 2026-12-10) not listed above.
  "House of Avis' Helmet", "House of Merowinger's Helmet", 'Skill Book - Bliss I', 'Skill Book Appendix - Bliss II',
  'Skill Book - Shield of Iron I', 'Skill Book Appendix - Extinction II', "Red Wolf's Savagery", "Strict Snare's Intention",
  "Knights Templar Captain's Creed", 'Soaring Ambition of Fulfillment', 'Blazing Fantasy of Ideals', "Usurper New King's Rule",
  "Permeating Wave's Protection", "House of Babenberg's Quiver", "House of Grimaldi's Staff", "House of Grimaldi's Spellbook",
  'Holy See Knights Helmet', 'Order of Elomete Helmet', 'Appius Knights Gaiters', 'Holy See Knights Cape',
  'Order of Elomete Boots', 'Daniphel Scabbard', "Fighter's Necklace", 'Santiago Knights Cape', 'Malta Knights Gloves',
  'Malta Knights Cape', 'Livonia Knights Helmet', 'Livonia Knights Vest', 'Alaine Staff', 'Colia Dagger', 'Nervad Greatsword',
  'Scylla Gauntlet', "Stormid's Two-handed Sword", "Stormid's Gauntlet", "House of Nemanji's Helmet",
  "House of Nemanji's Chest Armor", 'Alpin Insignia Cape', "House of Arpad's Shoes", "House of Capet's Helmet",
  'Skill Book - Thunderbolt I', 'Skill Book - Silence I', 'Skill Book Appendix - Thunderbolt II',
  'Skill Book Appendix - Silence II', 'Skill Book - Moonlight: Swamp of Decline I',
  'Skill Book Appendix - Moonlight: Swamp of Decline II', "House of Babenberg's Helmet", "House of Babenberg's Chest Armor",
  "House of Babenberg's Gaiters", 'Fossa Shortsword', 'Alaine Grimoire', 'Sancona Sword', 'Irletta Greatsword',
  'Eoren Claw Ring', 'Pharakel Bandoleer', "Watcher's Belt", 'Avilius Quiver', "Fighter's Belt", 'Bastium Decor Knot',
  'Silvain Shard', "Fighter's Ring", 'Gloria Shortsword', "Fighter's Earrings", 'Skanina Grimoire', 'Bastium Spear',
  'Gloria Rosary', 'Night Crows Quiver', 'Night Crows Twin Sword', 'Night Crows Heavy Armored Vest', "Adventurer's Belt",
  'Night Crows Vambrace', 'Night Crows Grimoire', 'Night Crows Decor Knot', 'Trieste Knights Helmet', 'Mountjoy Knights Helmet',
  'Alcantara Knights Helmet', 'Avitz Knights Chest Armor', 'Knights Templar Vest', 'Teutonic Knights Vest', 'Serva Bandoleer',
  'Arpad Insignia Cape', "House of Alpin's Helmet", "House of Arpad's Chest Armor", "House of Capet's Gaiters",
  "House of Nemanji's Gaiters", 'Skill Book Appendix - Erosion II', 'Skill Book - Blink Strike I',
  'Skill Book Appendix - Blink Strike II', "Flickering Comet's Wish", 'Grimaldi Insignia Cape', "House of Grimaldi's Helmet",
  "House of Babenberg's Gloves", "House of Babenberg's Espada", 'Komo Dagger', 'Kildebat Twin Sword', 'Kardale Orb',
  'Gloria Twin Sword', 'Skanina Staff', 'Gloria Wand', 'Skanina Shield', 'Avilius Vambrace', 'Celano Sword',
  'Avilius Greatsword', 'Bastium Dagger', "Watcher's Ring", "Melville's Cannon", "House of Capet's Chest Armor",
  "House of Alpin's Gaiters", "House of Alpin's Boots", "House of Merowinger's Shard", "House of Hauteville's Bandoleer",
  'Holy See Knights Chest Armor', 'Order of Elomete Gloves', 'Appius Knights Boots', 'Bastium Shard', 'Alcantara Knights Vest',
  'Zephyran Orb', "House of Arpad's Gaiters", "House of Arpad's Helmet", 'Nemanji Insignia Cape', 'Skill Book - Massacre I',
  'Skill Book Appendix - Massacre II', 'Skill Book - Extinction I', "House of Babenberg's Boots", 'Babenberg Insignia Cape',
  "House of Grimaldi's Boots", 'Alaine Shield', 'Nervad Vambrace', 'Nervad Quiver', 'Colia Decor Knot', 'Colia Shard',
  'Candellium Espada', 'Thalassion Gauntlet', "Seeker's Belt", "Seeker's Ring", "Seeker's Earrings", 'Tronetel Shortsword',
  "Watcher's Earrings", 'Monteno Quiver', 'Silvain Decor Knot', 'Celano Shield', 'Avilius Bow',
  "Knight of Death's Modified Lance", "Knight of Death's Lance", "Knight of Death's Gauntlet", "House of Burgundy's Chest Armor",
  'Burgundy Insignia Cape', 'Ring of Honor', 'Ring of Exaltation', 'Ring of Acclaim', "House of Merowinger's Chest Armor",
  'Necklace of Glory', "Panderre's Battle Ax", 'Delphia Scabbard', 'Brilliant Sacred Bell of Paradise Enhancement Scroll',
  'Forged Chain Plate', 'Skill Book - Prayer of the Sword I', 'Skill Book - Holy Spear Smite I', 'Skill Book - Steadfast Will I',
  'Skill Book - Oath of Blood I', 'Skill Book - Empyrean Anchor I', 'Skill Book - Killing Intent I',
  'Skill Book - Falling Blossom I', 'Skill Book - Spirit Training I', 'Skill Book - Repentance I', 'Skill Book - Waxing Moon I',
  'Skill Book - Smoke Shell I', 'Skill Book - Whirlwind Kick I', 'Skill Book Appendix - Prayer of the Sword II',
  'Skill Book Appendix - Holy Spear Smite II', 'Skill Book Appendix - Steadfast Will II',
  'Skill Book Appendix - Oath of Blood II', 'Skill Book Appendix - Empyrean Anchor II',
  'Skill Book Appendix - Killing Intent II', 'Skill Book Appendix - Falling Blossom II',
  'Skill Book Appendix - Spirit Training II', 'Skill Book Appendix - Repentance II', 'Skill Book Appendix - Waxing Moon II',
  'Skill Book Appendix - Smoke Shell II', 'Skill Book Appendix - Whirlwind Kick II',
  ...require('./nightCrowsItems115').BOSS_115_DROPS,
];

// Bosses whose whole drop list is known: their loot is matched against it
// first (lootMatch), so a name it could be read as from another boss's list
// isn't picked -- 115 Boss 12.24 got "Higher Arcane Scroll of Escalation"
// and "Skill Book Appendix - Wave of Flames II", neither of which it drops.
const BOSS_DROPS = { '115 Boss': require('./nightCrowsItems115').BOSS_115_DROPS };

module.exports = { NIGHT_CROWS_ITEMS, BOSS_DROPS };
