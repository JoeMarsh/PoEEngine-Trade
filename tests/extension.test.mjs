import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { instantiateWasmAccel } from "../extension/src/lib/wasm-accel.js";
import {
  buildProfileFromPob,
  classifyImportInput,
  encodeXmlToPobCode,
  extractPobCodeFromNinjaHtml,
} from "../extension/src/lib/pob-codec.js";
import {
  attachCombatSimBatch,
  computeDealScore,
  computeDivinePrice,
  evaluateListingForBuild,
  resolveCombatTier,
  tradeApiItemToText,
} from "../extension/src/lib/item-analyzer.js";
import {
  buildUpgradeSearchUrl,
  decodeTrade2Query,
  inferTradeCategory,
  rankSlotsForUpgrade,
} from "../extension/src/lib/trade-search.js";
import {
  extractTargetGuideFromPoeEngine,
  matchListingToGuide,
  selectGuideStageForLevel,
} from "../extension/src/lib/guide-matcher.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const EXT_DIR = path.join(REPO_ROOT, "extension");

const SAMPLE_POB_XML = `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding2>
  <Build level="92" className="Mercenary" ascendClassName="Witchhunter" mainSocketGroup="1">
    <PlayerStat stat="Life" value="2850"/>
    <PlayerStat stat="EnergyShield" value="420"/>
    <PlayerStat stat="Armour" value="3200"/>
    <PlayerStat stat="Evasion" value="6400"/>
    <PlayerStat stat="Spirit" value="120"/>
    <PlayerStat stat="ManaRegenRecovery" value="44"/>
    <PlayerStat stat="FullDPS" value="245000"/>
    <PlayerStat stat="CritChance" value="34"/>
    <PlayerStat stat="CritMultiplier" value="2.85"/>
    <PlayerStat stat="FireResist" value="75"/>
    <PlayerStat stat="FireResistOverCap" value="12"/>
    <PlayerStat stat="ColdResist" value="75"/>
    <PlayerStat stat="ColdResistOverCap" value="0"/>
    <PlayerStat stat="LightningResist" value="75"/>
    <PlayerStat stat="LightningResistOverCap" value="4"/>
    <PlayerStat stat="ChaosResist" value="28"/>
    <PlayerStat stat="Str" value="110"/>
    <PlayerStat stat="Dex" value="160"/>
    <PlayerStat stat="Int" value="75"/>
    <PlayerStat stat="ReqDex" value="152"/>
  </Build>
  <Skills>
    <Skill enabled="true" label="">
      <Gem nameSpec="Galvanic Shards" enabled="true"/>
    </Skill>
  </Skills>
  <Items activeItemSet="1">
    <Item id="1">
Item Class: Crossbows
Rarity: Rare
Storm Bite
Dyad Crossbow
--------
Quality: +20% (augmented)
Physical Damage: 85-175 (augmented)
Critical Hit Chance: 5.00%
Attacks per Second: 1.65 (augmented)
--------
Item Level: 81
--------
110% increased Physical Damage
Adds 18 to 32 Physical Damage
12% increased Attack Speed
    </Item>
    <Item id="2">
Item Class: Rings
Rarity: Rare
Ember Band
Ruby Ring
--------
+28% to Fire Resistance (implicit)
--------
+84 to maximum Life
+34% to Cold Resistance
+30% to Lightning Resistance
+24 to Dexterity
    </Item>
    <Item id="3">
Item Class: Rings
Rarity: Rare
Rust Coil
Iron Ring
--------
+24 to maximum Life
+14% to Fire Resistance
    </Item>
    <Item id="4">
Item Class: Boots
Rarity: Rare
Worn Treads
Lizardscale Boots
--------
Evasion Rating: 165
--------
15% increased Movement Speed
+32 to maximum Life
+18% to Fire Resistance
    </Item>
    <ItemSet id="1">
      <Slot name="Weapon 1" itemId="1"/>
      <Slot name="Ring 1" itemId="2"/>
      <Slot name="Ring 2" itemId="3"/>
      <Slot name="Boots" itemId="4"/>
    </ItemSet>
  </Items>
</PathOfBuilding2>`;

let sharedAccel = null;
async function getAccel() {
  if (!sharedAccel) {
    const bytes = fs.readFileSync(path.join(EXT_DIR, "wasm", "poe2_accel.wasm"));
    sharedAccel = await instantiateWasmAccel(bytes);
  }
  return sharedAccel;
}

test("manifest.json passes MV3, CSP, file existence, and zero-cookie privacy checks", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.name.length <= 75, `manifest.name exceeds Chrome Web Store 75-char limit (${manifest.name.length})`);
  assert.ok(
    manifest.description.length <= 132,
    `manifest.description exceeds Chrome Web Store 132-char limit (${manifest.description.length})`
  );
  assert.ok(!manifest.permissions.includes("cookies"), "Extension must never request cookies permission");
  assert.ok(!manifest.host_permissions.includes("<all_urls>"), "Extension must never request <all_urls>");
  assert.match(manifest.content_security_policy.extension_pages, /wasm-unsafe-eval/);

  // Verify every referenced file exists inside extension/
  const filesToCheck = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    ...Object.values(manifest.icons),
    ...manifest.content_scripts.flatMap((cs) => [...(cs.js || []), ...(cs.css || [])]),
  ];
  for (const rel of filesToCheck) {
    assert.ok(fs.existsSync(path.join(EXT_DIR, rel)), `Missing file referenced in manifest: ${rel}`);
  }

  // Verify bundled WASM matches wasm-manifest.json SHA-256 and engine metadata
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(manifest.version, pkg.version);
  const wasmBytes = fs.readFileSync(path.join(EXT_DIR, "wasm", "poe2_accel.wasm"));
  const wasmManifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "wasm", "wasm-manifest.json"), "utf8"));
  const actualSha = crypto.createHash("sha256").update(wasmBytes).digest("hex");
  assert.equal(actualSha, wasmManifest.accelSha256);
  assert.equal(wasmBytes.length, wasmManifest.accelBytes);
  assert.equal(wasmManifest.engineVersion, "3.4.0");
  assert.ok(wasmManifest.templateCount >= 5335, `Expected >= 5335 WASM templates, got ${wasmManifest.templateCount}`);
});

test("PoB2 share code round-trip extracts ascendancy, skills, overcap resists, attributes, and slots", async () => {
  const code = await encodeXmlToPobCode(SAMPLE_POB_XML);
  assert.ok(code.length > 80);
  assert.equal(classifyImportInput(code).kind, "pobcode");

  const profile = await buildProfileFromPob(code, { source: "test" });
  assert.equal(profile.ascendancy, "Witchhunter");
  assert.equal(profile.mainSkill, "Galvanic Shards");
  assert.equal(profile.level, 92);
  assert.equal(profile.stats.life, 2850);
  assert.equal(profile.stats.total_dps, 245000);
  assert.equal(profile.attributes.dex, 160);
  assert.equal(profile.attributes.reqDex, 152);
  assert.equal(profile.resistances.fireOvercap, 12);
  assert.equal(profile.equippedSlots.length, 4);
});

test("poe2_accel.wasm picks the better ring slot, scores value/Divine, and flags build-breakers", async () => {
  const accel = await getAccel();
  assert.ok(accel.templateCount >= 5000);

  const profile = await buildProfileFromPob(SAMPLE_POB_XML);

  // Strong upgrade ring: should auto-pick Ring 2 (the weak Rust Coil) instead of Ring 1!
  const goodRing = {
    id: "ring_good",
    listing: { price: { amount: 2, currency: "divine" } },
    item: {
      frameType: 2,
      name: "Vortex Grip",
      typeLine: "Prismatic Ring",
      baseType: "Prismatic Ring",
      ilvl: 82,
      implicitMods: ["+10% to all Elemental Resistances"],
      explicitMods: [
        "+98 to maximum Life",
        "+38% to Fire Resistance",
        "+35% to Cold Resistance",
        "+24% to Chaos Resistance",
      ],
    },
  };

  const resGood = evaluateListingForBuild(accel, goodRing, profile, { exPerDivine: 150 });
  assert.equal(resGood.ok, true);
  assert.equal(resGood.matchedSlot, "Ring 2");
  assert.ok(resGood.ehpPct > 0, `Expected positive EHP gain, got ${resGood.ehpPct}`);
  assert.ok(resGood.compositePct > 0, `Expected positive composite upgrade, got ${resGood.compositePct}`);
  assert.ok(resGood.valuePerDivine > 0, `Expected positive value/Divine, got ${resGood.valuePerDivine}`);
  assert.equal(resGood.buildBreakers.length, 0);

  // Force swap against Ring 1 (which carries +34% Cold Res and +24 Dex): must flag Cold Res drop + Dex gem req!
  const badRing = {
    id: "ring_bad",
    listing: { price: { amount: 50, currency: "exalted" } },
    itemText: `Item Class: Rings
Rarity: Rare
Empty Loop
Iron Ring
--------
+20 to maximum Life`,
  };
  const resBad = evaluateListingForBuild(accel, badRing, profile, { forcedSlot: "Ring 1" });
  assert.equal(resBad.ok, true);
  const codes = resBad.buildBreakers.map((w) => w.code);
  assert.ok(codes.includes("res_cold"), `Expected Cold Res drop warning, got ${codes.join(",")}`);
  assert.ok(codes.includes("gem_req_dex"), `Expected Dex requirement warning, got ${codes.join(",")}`);
});

test("Trade2 API crossbow JSON triggers weapon-swap DPS + empty-socket rune & quality craft simulation", async () => {
  const accel = await getAccel();
  const profile = await buildProfileFromPob(SAMPLE_POB_XML);

  const apiCrossbow = {
    id: "xbow_craft",
    listing: { price: { amount: 3, currency: "divine" } },
    item: {
      frameType: 2,
      name: "Doom String",
      typeLine: "Dyad Crossbow",
      baseType: "Dyad Crossbow",
      ilvl: 82,
      sockets: [{ group: 0 }, { group: 0 }],
      properties: [
        { name: "Crossbow", values: [] },
        { name: "Physical Damage", values: [["120-240", 1]] },
        { name: "Critical Hit Chance", values: [["5.00%", 0]] },
        { name: "Attacks per Second", values: [["1.75", 1]] },
      ],
      explicitMods: [
        "140% increased Physical Damage",
        "Adds 28 to 52 Physical Damage",
        "18% increased Attack Speed",
      ],
      extended: {
        mods: {
          explicit: [
            { tier: "P2" },
            { tier: "P3" },
            { tier: "S2" },
          ],
        },
      },
    },
  };

  const txt = tradeApiItemToText(apiCrossbow.item);
  assert.match(txt, /Item Class: Crossbow/i);
  assert.match(txt, /Sockets: S S/);

  const res = evaluateListingForBuild(accel, apiCrossbow, profile, { mode: "dps" });
  assert.equal(res.ok, true);
  assert.equal(res.matchedSlot, "Weapon 1");
  assert.equal(res.weaponPreview.active, true);
  assert.ok(res.dpsPct > 15, `Expected substantial weapon DPS upgrade, got ${res.dpsPct}%`);
  assert.ok(res.craftPotential, "Expected craft potential for 0% quality + 2 empty sockets");
  assert.ok(
    res.craftPotential.gainOverListed > 5,
    `Expected >5% real WASM craft potential gain from 20%Q + 2x Greater Iron Rune, got ${res.craftPotential.gainOverListed}%`
  );
  assert.ok(
    res.craftPotential.notes.some((n) => /20% Quality/i.test(n)),
    `Expected 20% Quality note, got ${res.craftPotential.notes.join(", ")}`
  );
  assert.ok(
    res.craftPotential.notes.some((n) => /Iron Rune/i.test(n)),
    `Expected Iron Rune note, got ${res.craftPotential.notes.join(", ")}`
  );
  assert.ok(
    res.craftPotential.notes.some((n) => /open prefix/i.test(n)),
    `Expected open prefix note, got ${res.craftPotential.notes.join(", ")}`
  );
});

test("Weakest-slot ranker and native PoE2 /trade2 B64Gzip weighted search URL work end-to-end", async () => {
  const accel = await getAccel();
  const profile = await buildProfileFromPob(SAMPLE_POB_XML);

  const ranked = rankSlotsForUpgrade(accel, profile);
  assert.equal(ranked.length, 4);

  const boots = ranked.find((r) => r.slot === "Boots");
  const ring2 = ranked.find((r) => r.slot === "Ring 2");
  const ring1 = ranked.find((r) => r.slot === "Ring 1");
  assert.ok(boots && ring2 && ring1);
  assert.ok(ring2.headroom > ring1.headroom, "Weak 2-mod Ring 2 should have higher headroom than strong Ring 1");
  assert.ok(boots.headroom > ring1.headroom, "15% MS Boots should have higher headroom than strong Ring 1");

  const search = await buildUpgradeSearchUrl(boots, profile, {
    league: "Forbidden Rites",
    maxDivines: 5,
    mode: "balanced",
  });
  assert.match(search.url, /^https:\/\/www\.pathofexile\.com\/trade2\/search\/poe2\/Forbidden%20Rites\//);

  const decoded = await decodeTrade2Query(search.slug);
  assert.equal(decoded.filters.type_filters.filters.category.option, "armour.boots");
  assert.equal(decoded.filters.trade_filters.filters.price.option, "divine");
  assert.equal(decoded.filters.trade_filters.filters.price.max, 5);
  assert.ok(decoded.stats.some((g) => g.type === "weight" && g.filters.length >= 2));
});

test("Import input classifier, currency math, and poe.ninja HTML extractor behave cleanly", () => {
  assert.deepEqual(classifyImportInput("https://pobb.in/AbCd_1234"), {
    kind: "pobbin",
    id: "AbCd_1234",
    url: "https://pobb.in/AbCd_1234",
  });
  const ninja = classifyImportInput("https://poe.ninja/poe2/builds/standard/character/Exile123/MySpark");
  assert.equal(ninja.kind, "poeninja");
  assert.equal(ninja.character, "MySpark");

  const ninjaProfile = classifyImportInput("https://poe.ninja/poe2/profile/Exile-1234/conquerorsofwraeclast/character/MyWarrior");
  assert.equal(ninjaProfile.kind, "poeninja");
  assert.equal(ninjaProfile.account, "Exile-1234");
  assert.equal(ninjaProfile.character, "MyWarrior");

  const hit = extractPobCodeFromNinjaHtml(`<a href="https://pobb.in/XyZ98765">PoB</a>`);
  assert.deepEqual(hit, { kind: "pobbin", id: "XyZ98765" });

  const exPrice = computeDivinePrice(75, "exalted", 150);
  assert.equal(exPrice.divineValue, 0.5);
  assert.equal(exPrice.label, "75 Ex");
});

test("Leveling character search caps max level, scales floors, and respects already-socketed runes", async () => {
  const accel = await getAccel();
  const lvl10Profile = await buildProfileFromPob(
    SAMPLE_POB_XML.replace('level="92"', 'level="10"')
  );
  assert.equal(lvl10Profile.level, 10);

  const ranked = rankSlotsForUpgrade(accel, lvl10Profile);
  const boots = ranked.find((r) => r.slot === "Boots");
  const search = await buildUpgradeSearchUrl(boots, lvl10Profile, {
    league: "Conquerors of Wraeclast",
    maxDivines: 5 / 150,
    exPerDivine: 150,
    enforceMaxLevel: true,
  });
  const decoded = await decodeTrade2Query(search.slug);
  assert.equal(decoded.filters.req_filters.filters.lvl.max, 10);
  assert.equal(decoded.filters.trade_filters.filters.price.option, "exalted");
  assert.equal(decoded.filters.trade_filters.filters.price.max, 5);

  // Item with 20% quality AND 2 already-socketed Iron Runes (collapsed into one "36% increased Physical Damage" runeMod)
  // must NOT claim empty-socket rune craft potential!
  const filledMaul = {
    id: "maul_filled",
    listing: { price: { amount: 1, currency: "divine" } },
    item: {
      frameType: 2,
      name: "Annealed Giant Maul",
      typeLine: "Giant Maul",
      baseType: "Giant Maul",
      ilvl: 62,
      sockets: [{ group: 0 }, { group: 0 }],
      socketedItems: [{ typeLine: "Greater Iron Rune" }, { typeLine: "Greater Iron Rune" }],
      properties: [
        { name: "Two Hand Mace", values: [] },
        { name: "Quality", values: [["+20%", 1]] },
        { name: "Physical Damage", values: [["202-312", 1]] },
        { name: "Critical Hit Chance", values: [["5.00%", 0]] },
        { name: "Attacks per Second", values: [["1.00", 0]] },
      ],
      runeMods: ["36% increased Physical Damage"],
      explicitMods: ["Adds 20 to 35 Physical Damage"],
    },
  };
  const evalFilled = evaluateListingForBuild(accel, filledMaul, lvl10Profile);
  assert.equal(evalFilled.ok, true);
  assert.ok(
    !evalFilled.craftPotential || evalFilled.craftPotential.gainOverListed === 0,
    `Expected 0 socket/quality craft gain on 20%Q + 2 filled runes maul, got ${JSON.stringify(evalFilled.craftPotential)}`
  );
});

test("PoE2 Trade extended.text glossary brackets ([Physical], [Fire|Fire]) parse cleanly into real weapon DPS", async () => {
  const accel = await getAccel();
  const lvl10Profile = await buildProfileFromPob(
    SAMPLE_POB_XML
      .replace('level="92"', 'level="10"')
      .replace("Physical Damage: 85-175 (augmented)", "Physical Damage: 14-20")
      .replace("Dyad Crossbow", "Felled Greatclub")
      .replace("Item Class: Crossbows", "Item Class: Two Hand Maces")
      .replace("110% increased Physical Damage", "10% increased Physical Damage")
      .replace("Adds 18 to 32 Physical Damage", "")
      .replace("12% increased Attack Speed", "")
  );

  // Exact PoE2 /api/trade2/fetch extended.text format with glossary brackets & bare class property
  const rawExtendedText = [
    "Item Class: Two Hand Maces",
    "Rarity: Rare",
    "Demon Crack",
    "Felled Greatclub",
    "--------",
    "[Two Hand Mace]",
    "Physical Damage: 17-24 (augmented)",
    "Elemental Damage: 3-7 (augmented), 1-6 (augmented)",
    "Critical Hit Chance: 5.80% (augmented)",
    "Attacks per Second: 1.20",
    "--------",
    "Item Level: 14",
    "--------",
    "58% increased [Physical] Damage",
    "Adds 3 to 7 [Fire|Fire] Damage",
    "Adds 1 to 6 [Lightning] Damage",
    "16% increased [Critical|Critical Hit Chance]",
  ].join("\n");

  const apiListing = {
    id: "demon_crack_test",
    listing: { price: { amount: 1, currency: "exalted" } },
    item: {
      frameType: 2,
      name: "Demon Crack",
      typeLine: "Felled Greatclub",
      extended: {
        text: Buffer.from(rawExtendedText, "utf8").toString("base64"),
      },
    },
  };

  const res = evaluateListingForBuild(accel, apiListing, lvl10Profile);
  assert.equal(res.ok, true);
  assert.equal(res.weaponPreview.active, true);
  assert.ok(res.weaponPreview.candDps > 30, `Expected >30 DPS after stripping glossary brackets, got ${res.weaponPreview.candDps}`);
  assert.ok(res.dpsPct > 50, `Expected strong positive DPS upgrade over 10% Felled Greatclub, got ${res.dpsPct}%`);
  assert.equal(res.unrecognizedLines.length, 0, `Expected 0 unrecognized lines, got ${JSON.stringify(res.unrecognizedLines)}`);
});

test("PoE2 1.0 /api/trade2/fetch object modLine ({ description, flags }) and Strength requirement parse with 0 unparsed lines", async () => {
  const accel = await getAccel();
  const lvl10Profile = await buildProfileFromPob(
    SAMPLE_POB_XML
      .replace('level="92"', 'level="10"')
      .replace("Dyad Crossbow", "Oak Greathammer")
      .replace("Item Class: Crossbows", "Item Class: Two Hand Maces")
      .replace("110% increased Physical Damage", "40% increased Physical Damage")
      .replace("Adds 18 to 32 Physical Damage", "")
      .replace("12% increased Attack Speed", "")
  );

  // Exact PoE2 1.0 /api/trade2/fetch structure observed on Hate Crusher
  const hateCrusher = {
    id: "hate_crusher_live_shape",
    listing: { price: { amount: 1, currency: "exalted" } },
    item: {
      frameType: 2,
      rarity: "Rare",
      name: "Hate Crusher",
      typeLine: "Oak Greathammer",
      baseType: "Oak Greathammer",
      ilvl: 6,
      properties: [
        { name: "[Two Hand Mace]", values: [] },
        { name: "Physical Damage", values: [["24-42", 1]] },
        { name: "Lightning Damage", values: [["1-8", 5]] },
        { name: "Critical Hit Chance", values: [["5.55%", 1]] },
        { name: "Attacks per Second", values: [["1.11", 1]] },
      ],
      requirements: [
        { name: "Strength", values: [["11", 0]] },
      ],
      implicitMods: [
        { description: "Causes 39% increased [Stun|Stun Buildup]", flags: {} },
      ],
      explicitMods: [
        { description: "40% increased [Physical] Damage", flags: {} },
        { description: "Adds 3 to 5 [Physical] Damage", flags: {} },
        { description: "Adds 1 to 8 [Lightning] Damage", flags: {} },
        { description: "6% increased Attack Speed", flags: {} },
        { description: "11% increased [Critical|Critical Hit Chance]", flags: {} },
      ],
    },
  };

  const res = evaluateListingForBuild(accel, hateCrusher, lvl10Profile);
  assert.equal(res.ok, true);
  assert.equal(res.weaponPreview.active, true);
  assert.equal(res.unrecognizedLines.length, 0, `Expected 0 unrecognized lines, got ${JSON.stringify(res.unrecognizedLines)}`);
  assert.ok(res.weaponPreview.candDps > 40, `Expected ~41.6 DPS for Hate Crusher, got ${res.weaponPreview.candDps}`);
  assert.ok(res.dpsPct > 15, `Expected clear positive DPS upgrade over plain 40% Oak Greathammer, got ${res.dpsPct}%`);
  assert.match(res.valueLabel, /% \/ Ex$/, `Expected human-readable % / Ex badge for 1 Exalted item, got "${res.valueLabel}"`);

  // Multi-currency Trade2 search options (Alch, Regal, Chaos, Exalted Eq. relative)
  const boots = rankSlotsForUpgrade(accel, lvl10Profile).find((r) => r.slot === "Boots");
  const alchSearch = await buildUpgradeSearchUrl(boots, lvl10Profile, {
    league: "Conquerors of Wraeclast",
    maxPrice: 2,
    priceCurrency: "alch",
  });
  const alchQ = await decodeTrade2Query(alchSearch.slug);
  assert.equal(alchQ.filters.trade_filters.filters.price.option, "alch");
  assert.equal(alchQ.filters.trade_filters.filters.price.max, 2);

  const relSearch = await buildUpgradeSearchUrl(boots, lvl10Profile, {
    league: "Conquerors of Wraeclast",
    maxPrice: 10,
    priceCurrency: "relative",
  });
  const relQ = await decodeTrade2Query(relSearch.slug);
  assert.equal(relQ.filters.trade_filters.filters.price.option, undefined);
  assert.equal(relQ.filters.trade_filters.filters.price.max, 10);

  // Cosmetic "5% increased Light Radius" should not pollute unrecognizedLines
  const withLightRadius = {
    ...hateCrusher,
    item: {
      ...hateCrusher.item,
      explicitMods: [
        ...hateCrusher.item.explicitMods,
        { description: "5% increased Light Radius", flags: {} },
      ],
    },
  };
  const resCosmetic = evaluateListingForBuild(accel, withLightRadius, lvl10Profile);
  assert.equal(resCosmetic.unrecognizedLines.length, 0);
});

test("Target Guide mode auto-selects leveling stage, flags Fits Guide / Guide Unique / Off-Guide Type, and steers searches", async () => {
  const accel = await getAccel();
  const lvl10Profile = await buildProfileFromPob(SAMPLE_POB_XML.replace('level="92"', 'level="10"'));

  const mockPoeEngineSaved = {
    savedId: "spark_stormweaver",
    build: { id: "spark_stormweaver", title: "Spark Stormweaver", ascendancy: "Stormweaver", mainSkill: "Spark" },
    exportData: {
      levelingStages: [
        {
          stage: 1,
          level: 15,
          label: "Act 1–2 (Lv 15)",
          skill: "Spark",
          life: 320,
          es: 280,
          gearSlots: [
            { slot: "Weapon 1", name: "Engine Wand", base: "Siphoning Wand", rarity: "RARE", mods: ["+1 to Level of all Lightning Spell Skills"] },
            { slot: "Weapon 2", name: "Engine Focus", base: "Antler Focus", rarity: "RARE", mods: ["+24 to maximum Energy Shield"] },
          ],
          tradeEarlyUniques: [
            { name: "Leopold's Applause", slot: "Gloves", reqLevel: 0, divines: 0.2 },
          ],
        },
        {
          stage: 2,
          level: 85,
          label: "Endgame (Lv 85)",
          skill: "Spark",
          life: 1600,
          es: 4500,
          gearSlots: [
            { slot: "Weapon 1", name: "Endgame Wand", base: "Dueling Wand", rarity: "RARE", mods: ["+3 to Level of all Lightning Spell Skills"] },
          ],
          tradeEarlyUniques: [],
        },
      ],
    },
  };

  const guide = extractTargetGuideFromPoeEngine(mockPoeEngineSaved);
  assert.equal(guide.stages.length, 2);

  // Lv 10 character should auto-pick Stage 1 (Lv 15), not Endgame (Lv 85)
  const picked = selectGuideStageForLevel(guide, 10);
  assert.equal(picked.index, 0);
  assert.equal(picked.stage.level, 15);

  // Wand listing matches guide; Two-Hand Mace listing flags Off-Guide Type; Leopold's Applause flags Leveling Unique
  const wandParsed = accel.parseItem("Item Class: Wands\nRarity: Rare\nSpark Rod\nSiphoning Wand\n--------\n15% increased Cast Speed\n");
  assert.equal(matchListingToGuide({ matchedSlot: "Weapon 1" }, wandParsed, picked.stage).status, "fit");

  const maceParsed = accel.parseItem("Item Class: Two Hand Maces\nRarity: Rare\nClub\nOak Greathammer\n--------\n40% increased Physical Damage\n");
  assert.equal(matchListingToGuide({ matchedSlot: "Weapon 1" }, maceParsed, picked.stage).status, "off_weapon");

  const uniqParsed = accel.parseItem("Item Class: Gloves\nRarity: Unique\nLeopold's Applause\nEmbroidered Gloves\n--------\n+30 to maximum Energy Shield\n");
  assert.equal(matchListingToGuide({ matchedSlot: "Gloves", itemName: "Leopold's Applause" }, uniqParsed, picked.stage).status, "unique_match");

  // Guide-aware Weapon 1 search should target weapon.wand instead of the character's currently equipped Crossbow!
  const w1Slot = rankSlotsForUpgrade(accel, lvl10Profile).find((s) => s.slot === "Weapon 1");
  const guidedSearch = await buildUpgradeSearchUrl(w1Slot, lvl10Profile, {
    league: "Conquerors of Wraeclast",
    maxPrice: 5,
    priceCurrency: "exalted",
    guideStage: picked.stage,
  });
  const q = await decodeTrade2Query(guidedSearch.slug);
  assert.equal(q.filters.type_filters.filters.category.option, "weapon.wand");
  assert.equal(q.filters.req_filters.filters.lvl.max, 10);
});

test("Boss time requires an actual kill on each side", () => {
  for (const [before, after] of [[0, 0], [0, 1 / 12], [1 / 12, 0], [1 / 12, 0.5]]) {
    const accel = {
      hasCombatSim: true,
      simCombatBatch: () => ({
        elapsedMs: 1,
        results: [before, after].map((rate) => ({ bossKillRate: rate, bossTtk: rate ? 45 : 90 })),
      }),
    };
    const item = { ok: true };
    attachCombatSimBatch(accel, { level: 90 }, [item], { combatSimTier: "t15" });
    assert.equal(item.combatSim.bossTtkValid, Boolean(before && after));
  }
});

test("Local poe2_sim combat batch scores Maps/hr on MS boots, T15 survival, OOM with real mana XML, and guards low levels", async () => {
  const accel = await getAccel();
  assert.equal(accel.hasCombatSim, true, "poe2_accel.wasm must export poe2_wasm_sim_combat_batch");

  // Campaign includes the first character level.
  for (const level of [1,15,23,39,40,64]) assert.equal(resolveCombatTier({level},"auto").key,"campaign");
  assert.equal(resolveCombatTier({ level: 52 }, "auto").key, "campaign");
  assert.equal(resolveCombatTier({ level: 72 }, "auto").key, "early");
  assert.equal(resolveCombatTier({ level: 92 }, "auto").key, "t15");
  assert.equal(resolveCombatTier({ level: 92 }, "off"), null);

  // Build XML with real Mana / ManaCost / Speed / EffectiveMovementSpeedMod stats
  const simXml = SAMPLE_POB_XML.replace(
    '<PlayerStat stat="ManaRegenRecovery" value="44"/>',
    [
      '<PlayerStat stat="Mana" value="750"/>',
      '<PlayerStat stat="ManaRegenRecovery" value="95"/>',
      '<PlayerStat stat="ManaCost" value="32"/>',
      '<PlayerStat stat="Speed" value="2.8"/>',
      '<PlayerStat stat="EffectiveMovementSpeedMod" value="1.15"/>',
      '<PlayerStat stat="LifeRegenRecovery" value="85"/>',
    ].join("\n    ")
  )
    .replace('<PlayerStat stat="FullDPS" value="245000"/>', '<PlayerStat stat="FullDPS" value="480000"/>')
    .replace('<PlayerStat stat="FireResist" value="75"/>', '<PlayerStat stat="FireResist" value="62"/>')
    .replace('<PlayerStat stat="FireResistOverCap" value="12"/>', '<PlayerStat stat="FireResistOverCap" value="0"/>');

  const profileWithMana = await buildProfileFromPob(simXml);
  assert.equal(profileWithMana.combat.hasRealMana, true);
  assert.equal(profileWithMana.combat.manaCost, 32);
  assert.equal(profileWithMana.combat.moveSpeedMod, 1.15);

  // 1) Faster boots (+35% MS vs equipped +15% MS => +20% MS) must raise Maps/hr
  const fastBoots = {
    id: "boots_35ms",
    listing: { price: { amount: 2, currency: "divine" } },
    itemText: [
      "Item Class: Boots",
      "Rarity: Rare",
      "Gale Stride",
      "Lizardscale Boots",
      "--------",
      "Evasion Rating: 240",
      "--------",
      "35% increased Movement Speed",
      "+72 to maximum Life",
      "+34% to Fire Resistance",
    ].join("\n"),
  };

  // 2) Tankier ring (caps Fire Res + huge Life) improves T15 survival/fitness
  const tankRing = {
    id: "ring_tank",
    listing: { price: { amount: 1, currency: "divine" } },
    itemText: [
      "Item Class: Rings",
      "Rarity: Rare",
      "Fortress Coil",
      "Ruby Ring",
      "--------",
      "+30% to Fire Resistance (implicit)",
      "--------",
      "+115 to maximum Life",
      "+38% to Cold Resistance",
      "+35% to Lightning Resistance",
      "+22% to Chaos Resistance",
    ].join("\n"),
  };

  // 3) Tanky build near its mana sustain ceiling: replacing a Mana Regen ring or spiking speed
  //    pushes mana drain past regen + flask capacity -> triggers real sim_oom warning!
  const tightManaXml = SAMPLE_POB_XML.replace(
    '<PlayerStat stat="ManaRegenRecovery" value="44"/>',
    [
      '<PlayerStat stat="Mana" value="420"/>',
      '<PlayerStat stat="ManaRegenRecovery" value="180"/>',
      '<PlayerStat stat="ManaCost" value="95"/>',
      '<PlayerStat stat="Speed" value="3.2"/>',
      '<PlayerStat stat="EffectiveMovementSpeedMod" value="1.15"/>',
      '<PlayerStat stat="LifeRegenRecovery" value="220"/>',
    ].join("\n    ")
  )
    .replace('<PlayerStat stat="Life" value="2850"/>', '<PlayerStat stat="Life" value="5200"/>')
    .replace('<PlayerStat stat="EnergyShield" value="420"/>', '<PlayerStat stat="EnergyShield" value="1400"/>')
    .replace('<PlayerStat stat="Armour" value="3200"/>', '<PlayerStat stat="Armour" value="9000"/>')
    .replace('<PlayerStat stat="FullDPS" value="245000"/>', '<PlayerStat stat="FullDPS" value="210000"/>');
  const tightManaProfile = await buildProfileFromPob(tightManaXml);

  const hyperSpeedXbow = {
    id: "xbow_oom",
    listing: { price: { amount: 4, currency: "divine" } },
    itemText: [
      "Item Class: Crossbows",
      "Rarity: Rare",
      "Mana Eater",
      "Dyad Crossbow",
      "--------",
      "Quality: +20% (augmented)",
      "Physical Damage: 85-175 (augmented)",
      "Critical Hit Chance: 5.00%",
      "Attacks per Second: 2.40 (augmented)",
      "--------",
      "Item Level: 82",
      "--------",
      "110% increased Physical Damage",
      "Adds 18 to 32 Physical Damage",
      "55% increased Attack Speed",
    ].join("\n"),
  };

  const evals = [fastBoots, tankRing].map((l) =>
    evaluateListingForBuild(accel, l, profileWithMana, { deferCombatSim: true })
  );
  const paperBefore = evals.map((e) => e.compositePct);

  const batchInfo = attachCombatSimBatch(accel, profileWithMana, evals, {
    mode: "balanced",
    combatSimTier: "t15",
  });
  assert.equal(batchInfo.ran, true);
  assert.ok(batchInfo.elapsedMs < 50, `Expected fast WASM batch (<50 ms), got ${batchInfo.elapsedMs} ms`);

  // Paper compositePct must NEVER be mutated by combatSim
  assert.deepEqual(evals.map((e) => e.compositePct), paperBefore);

  const [evBoots, evTank] = evals;
  assert.equal(evBoots.deltas.moveSpeed, 20);
  assert.ok(
    evBoots.combatSim.deltas.mapsPerHour > 0.3,
    `Expected +20% MS boots to boost Maps/hr, got ${evBoots.combatSim.deltas.mapsPerHour}`
  );
  assert.ok(
    evTank.combatSim.deltas.simFitness > 0,
    `Expected tankier Fire-capping ring to improve simFitness, got ${evTank.combatSim.deltas.simFitness}`
  );

  const evOom = evaluateListingForBuild(accel, hyperSpeedXbow, tightManaProfile, {
    includeCombatSim: true,
    combatSimTier: "t15",
  });
  assert.equal(evOom.combatSim.hasRealMana, true);
  assert.ok(
    evOom.combatSim.deltas.manaUptimePct <= -6,
    `Expected hyper-APS weapon to drop mana uptime, got ${evOom.combatSim.deltas.manaUptimePct}%`
  );
  assert.ok(
    evOom.combatSim.simWarnings.some((w) => w.code === "sim_oom"),
    `Expected sim_oom warning, got ${JSON.stringify(evOom.combatSim.simWarnings)}`
  );

  // Without ManaCost in PoB2 XML: ZERO false OOM warnings even on the exact same hyper-APS crossbow!
  const profileNoManaCost = await buildProfileFromPob(SAMPLE_POB_XML);
  assert.equal(profileNoManaCost.combat.hasRealMana, false);
  const evNoMana = evaluateListingForBuild(accel, hyperSpeedXbow, profileNoManaCost, {
    includeCombatSim: true,
    combatSimTier: "t15",
  });
  assert.equal(evNoMana.combatSim.hasRealMana, false);
  assert.equal(evNoMana.combatSim.candidate.manaUptimePct, 100);
  assert.ok(!evNoMana.combatSim.simWarnings.some((w) => w.code === "sim_oom"));

  // Low-level characters get paired campaign trials.
  const lvl10Profile = await buildProfileFromPob(SAMPLE_POB_XML.replace('level="92"', 'level="10"'));
  const evLvl10 = evaluateListingForBuild(accel, fastBoots, lvl10Profile, {
    includeCombatSim: true,
    combatSimTier: "auto",
  });
  assert.equal(evLvl10.combatSim.tierKey, "campaign");
});

test("Unique Gloomform (poe.ninja Grants Skill + -------- format) vs Damnation Shroud preserves ES/Fire Res and flags Fire Res breaker", async () => {
  const accel = await getAccel();

  const gloomformCopy = [
    "Item Class: Body Armours",
    "Rarity: Unique",
    "Gloomform",
    "Waxed Jacket",
    "--------",
    "Evasion Rating: 120 (augmented)",
    "Energy Shield: 57 (augmented)",
    "--------",
    "Requirements:",
    "Level: 16",
    "Dex: 20",
    "Int: 20",
    "--------",
    "Item Level: 75",
    "--------",
    "Grants Skill: Level 16 Shadow Illusion",
    "--------",
    "127% increased Evasion and Energy Shield",
    "+11 to Dexterity",
    "+13% to Fire Resistance",
    "20% of Damage is taken from Mana before Life",
    "--------",
    "Fear is not the darkness itself,",
    "but the shape it wears when you blink.",
    "--------",
    "Corrupted",
  ].join("\n");

  const damnationShroud = {
    id: "damnation_shroud_test",
    listing: { price: { amount: 20, currency: "exalted" } },
    itemText: [
      "Item Class: Body Armours",
      "Rarity: Rare",
      "Damnation Shroud",
      "Clandestine Jacket",
      "--------",
      "Evasion Rating: 358 (augmented)",
      "Energy Shield: 112 (augmented)",
      "--------",
      "Item Level: 78",
      "--------",
      "72% increased Evasion and Energy Shield",
      "+6% to Lightning Resistance",
    ].join("\n"),
  };

  // Equip Gloomform in Body Armour on a character with exactly 75% Fire Res (0% overcap)
  const xmlWithGloomform = SAMPLE_POB_XML
    .replace('<PlayerStat stat="FireResistOverCap" value="12"/>', '<PlayerStat stat="FireResistOverCap" value="0"/>')
    .replace(
      '    <ItemSet id="1">',
      `    <Item id="5">\n${gloomformCopy}\n    </Item>\n    <ItemSet id="1">`
    )
    .replace(
      '      <Slot name="Boots" itemId="4"/>',
      '      <Slot name="Boots" itemId="4"/>\n      <Slot name="Body Armour" itemId="5"/>'
    );

  const profile = await buildProfileFromPob(xmlWithGloomform);
  const res = evaluateListingForBuild(accel, damnationShroud, profile, { mode: "balanced" });

  assert.equal(res.ok, true);
  assert.equal(res.matchedSlot, "Body Armour");
  assert.equal(res.unrecognizedLines.length, 0);
  assert.equal(res.deltas.es, 55);
  assert.equal(res.deltas.fireRes, -13);
  assert.equal(res.deltas.lightningRes, 6);

  const fireBreaker = res.buildBreakers.find((w) => w.code === "res_fire");
  assert.ok(fireBreaker, `Expected Fire Res build-breaker warning, got ${JSON.stringify(res.buildBreakers)}`);
  assert.match(fireBreaker.label, /62%/);
});

test("Deal Score prefers +40%/1Ex over +45%/5Ex and +4%/1Transmute, and Weakest-Slot floors tighten + relax cleanly", async () => {
  const exPerDiv = 150;
  const deal40For1Ex = computeDealScore(40, 1 / exPerDiv, exPerDiv);
  const deal45For5Ex = computeDealScore(45, 5 / exPerDiv, exPerDiv);
  const deal4For1Trans = computeDealScore(4, 1 / 2000, exPerDiv);
  const deal62For1Regal = computeDealScore(62.2, 1 / 300, exPerDiv);
  const dealNeg = computeDealScore(-3.6, 1 / 300, exPerDiv);

  assert.equal(dealNeg, null);
  assert.ok(deal62For1Regal > deal40For1Ex, `Expected +62%/1Regal (${deal62For1Regal}) > +40%/1Ex (${deal40For1Ex})`);
  assert.ok(deal40For1Ex > deal45For5Ex * 2, `Expected +40%/1Ex (${deal40For1Ex}) >> +45%/5Ex (${deal45For5Ex})`);
  assert.ok(deal40For1Ex > deal4For1Trans * 5, `Expected +40%/1Ex (${deal40For1Ex}) >> +4%/1Transmute (${deal4For1Trans})`);

  // Leveling mace (37 DPS) should raise DPS floor above 41 DPS sidegrades and use local weapon phys stat
  const accel = await getAccel();
  const lvl14Xml = SAMPLE_POB_XML
    .replace('level="92"', 'level="14"')
    .replace("Item Class: Crossbows", "Item Class: Two Hand Maces")
    .replace("Storm Bite", "Dire Roar")
    .replace("Dyad Crossbow", "Forge Maul")
    .replace("Quality: +20% (augmented)", "Quality: +0%")
    .replace("Physical Damage: 85-175 (augmented)", "Physical Damage: 25-39")
    .replace("Attacks per Second: 1.65 (augmented)", "Attacks per Second: 1.15")
    .replace("110% increased Physical Damage", "30% increased Physical Damage")
    .replace("Adds 18 to 32 Physical Damage", "")
    .replace("12% increased Attack Speed", "");

  const lvl14Profile = await buildProfileFromPob(lvl14Xml);
  const ranked = rankSlotsForUpgrade(accel, lvl14Profile);

  // Check grammar & no em dashes in Weakest Slot reasons
  for (const r of ranked) {
    assert.ok(!/Only 0 explicit mods/i.test(r.reason), `Should not print 'Only 0 explicit mods': ${r.reason}`);
    assert.ok(!/Only 1 explicit mods/i.test(r.reason), `Plural grammar bug in reason: ${r.reason}`);
    assert.ok(!r.reason.includes("—"), `Unexpected em dash in reason: ${r.reason}`);
  }

  const w1 = ranked.find((r) => r.slot === "Weapon 1");
  assert.ok(w1, "Expected Weapon 1 in rankings");
  const wSearch = await buildUpgradeSearchUrl(w1, lvl14Profile, {
    league: "Conquerors of Wraeclast",
    maxPrice: 1,
    priceCurrency: "exalted",
    searchGoal: "deals",
  });
  const fractional = await buildUpgradeSearchUrl(w1, lvl14Profile, {
    league: "Conquerors of Wraeclast",
    maxPrice: 0.5,
    priceCurrency: "divine",
    enforceMaxLevel: false,
  });
  const { filters } = await decodeTrade2Query(fractional.slug);
  assert.deepEqual(filters.trade_filters.filters.price, { max: 0.5, option: "divine" });
  assert.equal(filters.req_filters, undefined);

  const wDecoded = await decodeTrade2Query(wSearch.slug);
  assert.equal(wSearch.recommendedGggSort, "dps");
  const expectedFloor = Math.round(w1.metrics.weaponDps * 1.2);
  assert.ok(
    wDecoded.filters.equipment_filters.filters.dps.min >= expectedFloor,
    `Expected leveling weapon DPS floor >=${expectedFloor} (1.2x of ${w1.metrics.weaponDps}), got ${wDecoded.filters.equipment_filters.filters.dps.min}`
  );
  const wWeightGroup = wDecoded.stats.find((s) => s.type === "weight");
  assert.ok(wWeightGroup, "Expected weight group on weapon search");
  assert.equal(wWeightGroup.value, undefined, "Attack weapon weight group must not set a hard min that excludes elemental weapons");
  assert.ok(
    wWeightGroup.filters.some((f) => f.id === "explicit.stat_1940865751"),
    "Expected local weapon flat phys stat ID explicit.stat_1940865751"
  );

  // Relaxing the search (Loosen Filter) drops the DPS floor cleanly
  const wRelaxed = await buildUpgradeSearchUrl(w1, lvl14Profile, {
    league: "Conquerors of Wraeclast",
    maxPrice: 1,
    priceCurrency: "exalted",
    relaxFactor: 0.72,
  });
  const wRelaxedDecoded = await decodeTrade2Query(wRelaxed.slug);
  assert.ok(
    wRelaxedDecoded.filters.equipment_filters.filters.dps.min < wDecoded.filters.equipment_filters.filters.dps.min,
    "Expected relaxFactor=0.72 to lower DPS floor"
  );

  // Ring search should set a meaningful weighted sum floor (>1) instead of min: 1
  const ring1 = ranked.find((r) => r.slot === "Ring 1");
  const rSearch = await buildUpgradeSearchUrl(ring1, lvl14Profile, {
    league: "Conquerors of Wraeclast",
    maxPrice: 1,
    priceCurrency: "exalted",
  });
  const rDecoded = await decodeTrade2Query(rSearch.slug);
  const rWeight = rDecoded.stats.find((s) => s.type === "weight");
  assert.ok(rWeight?.value?.min >= 20, `Expected meaningful weighted sum floor >=20 on Ring 1, got ${rWeight?.value?.min}`);
});

test("PoB2 XML {range:...}(min-max) + <ModRange> parses exact DPS/mods, and Weapon Set II matches by weapon class", async () => {
  const accel = await getAccel();
  const maulRaw = [
    "Rarity: RARE",
    "Test Knell",
    "Forge Maul",
    "Crafted: true",
    "Item Level: 15",
    "Quality: 12",
    "LevelReq: 11",
    "Implicits: 1",
    "{tags:physical}Crushes Enemies on Hit",
    "{tags:physical_damage,damage,physical,attack}{prefix}{range:0.571429}(50-64)% increased Physical Damage",
    "{tags:elemental_damage,damage,elemental,fire,attack}{prefix}Adds 4 to 5 Fire Damage",
    "{tags:elemental_damage,damage,elemental,cold,attack}{prefix}{range:1}Adds (5-8) to (8-13) Cold Damage",
    "{tags:attack,speed}{suffix}{range:0}(5-7)% increased Attack Speed",
    "{tags:attribute}{suffix}{range:0.666667}+(9-12) to Strength",
    '\t\t<ModRange id="1" range="0.5"/>',
    '\t\t<ModRange id="2" range="0.571429"/>',
    '\t\t<ModRange id="3" range="0.5"/>',
    '\t\t<ModRange id="4" range="1"/>',
    '\t\t<ModRange id="5" range="0"/>',
    '\t\t<ModRange id="6" range="0.666667"/>',
  ].join("\n");

  const swapHammerRaw = [
    "Rarity: RARE",
    "Test Hammer",
    "Smithing Hammer",
    "Item Level: 7",
    "Quality: 0",
    "LevelReq: 4",
    "Implicits: 0",
    "{tags:physical_damage}{prefix}{range:0.666667}(40-49)% increased Physical Damage",
    "{tags:elemental_damage}{prefix}Adds 1 to 4 Cold Damage",
    "{tags:attack,speed}{suffix}{range:0.5}(5-7)% increased Attack Speed",
    '\t\t<ModRange id="1" range="0.666667"/>',
  ].join("\n");

  const swapShieldRaw = [
    "Rarity: NORMAL",
    "Painted Tower Shield",
    "Armour: 33",
    "Item Level: 13",
    "Quality: 0",
    "LevelReq: 6",
    "Implicits: 1",
    "Grants Skill: Raise Shield",
    '\t\t<ModRange id="1" range="0.5"/>',
  ].join("\n");

  const bootsRaw = [
    "Rarity: RARE",
    "Test Boots",
    "Mail Sabatons",
    "Item Level: 11",
    "Quality: 0",
    "LevelReq: 6",
    "Implicits: 0",
    "{tags:resource,life}{prefix}{range:0.111111}+(20-29) to maximum Life",
    "{tags:elemental_resistance,fire_resistance}{suffix}{range:0.75}+(6-10)% to Fire Resistance",
    "{tags:elemental_resistance,lightning_resistance}{suffix}{range:0.75}+(6-10)% to Lightning Resistance",
    '\t\t<ModRange id="1" range="0.111111"/>',
    '\t\t<ModRange id="2" range="0.75"/>',
    '\t\t<ModRange id="3" range="0.75"/>',
  ].join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding2>
  <Build level="15" className="Warrior" ascendClassName="" mainSocketGroup="1">
    <PlayerStat stat="Life" value="320"/>
    <PlayerStat stat="EnergyShield" value="6"/>
    <PlayerStat stat="FireResist" value="25"/>
    <PlayerStat stat="ColdResist" value="35"/>
    <PlayerStat stat="LightningResist" value="18"/>
  </Build>
  <Items activeItemSet="1">
    <Item id="1">${maulRaw}</Item>
    <Item id="2">${swapHammerRaw}</Item>
    <Item id="3">${swapShieldRaw}</Item>
    <Item id="4">${bootsRaw}</Item>
    <ItemSet id="1">
      <Slot name="Weapon 1" itemId="1"/>
      <Slot name="Weapon 1 Swap" itemId="2"/>
      <Slot name="Weapon 2 Swap" itemId="3"/>
      <Slot name="Boots" itemId="4"/>
    </ItemSet>
  </Items>
</PathOfBuilding2>`;

  const profile = await buildProfileFromPob(xml);
  const ranked = rankSlotsForUpgrade(accel, profile);

  const w1 = ranked.find((r) => r.slot === "Weapon 1");
  const w1Swap = ranked.find((r) => r.slot === "Weapon 1 Swap");
  const w2Swap = ranked.find((r) => r.slot === "Weapon 2 Swap");
  const boots = ranked.find((r) => r.slot === "Boots");

  assert.ok(w1 && w1Swap && w2Swap && boots, `Expected Set I, Set II, and Boots in Weakest Slots, got ${ranked.map((r) => r.slot)}`);
  assert.equal(w1.metrics.modCount, 5, `Expected 5 explicit mods on Forge Maul, got ${w1.metrics.modCount}`);
  assert.ok(Math.abs(w1.metrics.weaponDps - 71) <= 1, `Expected ~71 DPS on Forge Maul, got ${w1.metrics.weaponDps}`);
  assert.equal(w1Swap.displaySlot, "Set II Weapon");
  assert.equal(w2Swap.displaySlot, "Set II Offhand");
  assert.equal(w1Swap.metrics.modCount, 3, `Expected 3 explicit mods on Set II Smithing Hammer, got ${w1Swap.metrics.modCount}`);
  assert.equal(boots.metrics.modCount, 3);
  assert.equal(boots.metrics.life, 21);
  assert.equal(boots.metrics.eleRes, 18);

  // Auto-compare: a 1H Mace compares against Set II Weapon (Smithing Hammer), NOT Set I 2H Maul!
  const cand1h = {
    id: "cand_1h_mace",
    listing: { price: { amount: 1, currency: "regal" } },
    itemText: [
      "Item Class: One Hand Maces",
      "Rarity: Rare",
      "Strong Club",
      "Smithing Hammer",
      "--------",
      "Item Level: 15",
      "--------",
      "85% increased Physical Damage",
      "Adds 4 to 8 Fire Damage",
      "10% increased Attack Speed",
    ].join("\n"),
  };
  const eval1h = evaluateListingForBuild(accel, cand1h, profile);
  assert.equal(eval1h.ok, true);
  assert.equal(eval1h.matchedSlot, "Weapon 1 Swap", `Expected 1H Mace to match Weapon 1 Swap, got ${eval1h.matchedSlot}`);
  assert.ok(eval1h.dpsPct > 15, `Expected strong upgrade over Set II hammer, got ${eval1h.dpsPct}%`);

  // Auto-compare: a 2H Mace compares against Set I Weapon 1 (71 DPS Forge Maul)!
  const cand2h = {
    id: "cand_2h_mace",
    listing: { price: { amount: 1, currency: "regal" } },
    itemText: [
      "Item Class: Two Hand Maces",
      "Rarity: Rare",
      "Weak Maul",
      "Forge Maul",
      "--------",
      "Item Level: 15",
      "--------",
      "20% increased Physical Damage",
    ].join("\n"),
  };
  const eval2h = evaluateListingForBuild(accel, cand2h, profile);
  assert.equal(eval2h.ok, true);
  assert.equal(eval2h.matchedSlot, "Weapon 1", `Expected 2H Mace to match Weapon 1, got ${eval2h.matchedSlot}`);
  assert.ok(eval2h.dpsPct < -20, `Expected downgrade vs 71 DPS Forge Maul, got ${eval2h.dpsPct}%`);
});

test("PoE2 1.0 Trap / Trap Tool maps to weapon.trap, infers Traps item class, and evaluates Trap upgrades", async () => {
  // Category mapping for Trap / Trap Tool variants + non-trap negative checks
  assert.equal(
    inferTradeCategory("Weapon 1", { item_class: "Traps", item_type: "Trap", base_name: "Heavy Trap" }),
    "weapon.trap"
  );
  assert.equal(
    inferTradeCategory("Weapon 1", { item_class: "Trap Tools", item_type: "Trap Tool", base_name: "Basket Trap" }),
    "weapon.trap"
  );
  assert.equal(inferTradeCategory("Weapon 1", { base_name: "Clay Trap" }), "weapon.trap");
  assert.equal(inferTradeCategory("Weapon 1", { base_name: "Leather Strap" }), null);
  assert.equal(inferTradeCategory("Boots", { base_name: "Strapped Boots" }), "armour.boots");

  // inferItemClassFromApi fallback when PoE2 API properties omit the bare item-class header
  const apiTrap = {
    id: "trap_upgrade",
    listing: { price: { amount: 2, currency: "divine" } },
    item: {
      frameType: 2,
      name: "Fang Snare",
      typeLine: "Heavy Trap",
      baseType: "Heavy Trap",
      ilvl: 82,
      properties: [
        { name: "Physical Damage", values: [["95-175", 1]] },
        { name: "Critical Hit Chance", values: [["10.00%", 0]] },
        { name: "Attacks per Second", values: [["1.90", 1]] },
      ],
      explicitMods: [
        "120% increased Physical Damage",
        "Adds 18 to 34 Physical Damage",
        "14% increased Attack Speed",
      ],
    },
  };
  const trapText = tradeApiItemToText(apiTrap.item);
  assert.match(trapText, /^Item Class: Traps/m);

  // Full WASM ranking, Trade2 search URL encoding, and listing evaluation for a Trap build
  const accel = await getAccel();
  assert.ok(accel.templateCount >= 5335, `Expected >= 5335 templates, got ${accel.templateCount}`);

  const trapXml = SAMPLE_POB_XML
    .replace("Item Class: Crossbows", "Item Class: Traps")
    .replace("Storm Bite", "Old Snare")
    .replace("Dyad Crossbow", "Heavy Trap")
    .replace("Physical Damage: 85-175 (augmented)", "Physical Damage: 55-95 (augmented)")
    .replace("Critical Hit Chance: 5.00%", "Critical Hit Chance: 10.00%")
    .replace("Attacks per Second: 1.65 (augmented)", "Attacks per Second: 1.65 (augmented)")
    .replace("110% increased Physical Damage", "50% increased Physical Damage")
    .replace("Adds 18 to 32 Physical Damage", "")
    .replace("12% increased Attack Speed", "");

  const trapProfile = await buildProfileFromPob(trapXml);
  const ranked = rankSlotsForUpgrade(accel, trapProfile);
  const w1 = ranked.find((r) => r.slot === "Weapon 1");
  assert.ok(w1, "Expected Trap Weapon 1 in slot rankings");
  assert.equal(w1.category, "weapon.trap");

  const search = await buildUpgradeSearchUrl(w1, trapProfile, {
    league: "Conquerors of Wraeclast",
    maxPrice: 3,
    priceCurrency: "divine",
  });
  const decoded = await decodeTrade2Query(search.slug);
  assert.equal(decoded.filters.type_filters.filters.category.option, "weapon.trap");

  const evalTrap = evaluateListingForBuild(accel, apiTrap, trapProfile, { mode: "dps" });
  assert.equal(evalTrap.ok, true);
  assert.equal(evalTrap.matchedSlot, "Weapon 1");
  assert.equal(evalTrap.weaponPreview.active, true);
  assert.ok(evalTrap.dpsPct > 25, `Expected clear DPS upgrade for stronger Heavy Trap, got ${evalTrap.dpsPct}%`);
  assert.equal(evalTrap.unrecognizedLines.length, 0);
});

test("poeengine.com Saved Build sync resolves real variants, routes, 1b partnerVariants, and top-level fallbacks", () => {
  const scriptSrc = fs.readFileSync(path.join(EXT_DIR, "src", "content-poeengine.js"), "utf8");
  let exported = null;
  const sandbox = {
    URLSearchParams,
    __PE_TEST_HOOK__: (api) => {
      exported = api;
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(scriptSrc, sandbox, { filename: "content-poeengine.js" });
  assert.ok(exported?.resolvePoeEngineSavedExport && exported?.buildSyncPayloadItem);
  const { resolvePoeEngineSavedExport, buildSyncPayloadItem } = exported;

  // 1. Standard top-level export with real variants metadata flags (`hc_viable`, `hcEvidenceVariant`)
  const topLevelRec = {
    savedId: "1b_abyssal_lich_arc",
    build: { id: "1b_abyssal_lich_arc", title: "Abyssal Lich Arc", ascendancy: "Abyssal Lich", mainSkill: "Arc", life: 1900, es: 4200 },
    exportData: {
      pobCode: "TOP_LEVEL_POB",
      gearSlots: [{ slot: "Weapon 1", name: "Top Wand", base: "Dueling Wand", rarity: "RARE" }],
      levelingStages: [{ stage: 1, level: 85, label: "Endgame", skill: "Arc", gearSlots: [] }],
      variants: {
        softcore: { pobCode: "SC_VARIANT_POB", life: 1900, es: 4200 },
        balanced: { pobCode: "BAL_VARIANT_POB", life: 1900, es: 4200 },
        hardcore: { pobCode: "HC_VARIANT_POB", life: 2400, es: 5400 },
        hc_viable: true,
        hcEvidenceVariant: "hardcore",
      },
    },
  };
  const topResolved = resolvePoeEngineSavedExport(topLevelRec);
  assert.equal(topResolved.pobCode, "TOP_LEVEL_POB");
  assert.equal(topResolved.gearSlots[0].name, "Top Wand");
  assert.equal(topResolved.levelingStages.length, 1);

  // Explicit hardcore activeVariant switches to variants.hardcore.pobCode and hardcore life/es
  const hcExplicitItem = buildSyncPayloadItem({ ...topLevelRec, activeVariant: "hardcore" }, "https://poeengine.com");
  assert.equal(hcExplicitItem.pobCode, "HC_VARIANT_POB");
  assert.equal(hcExplicitItem.savedRecord.activeVariant, "hardcore");
  assert.equal(hcExplicitItem.savedRecord.build.life, 2400);
  assert.equal(hcExplicitItem.savedRecord.build.es, 5400);

  // 2. Variant-only exports (no top-level pobCode, no nonexistent variants.endgame)
  const balOnly = resolvePoeEngineSavedExport({
    savedId: "bal_only",
    build: { id: "bal_only", ascendancy: "Stormweaver", mainSkill: "Spark" },
    exportData: {
      variants: {
        balanced: { pobCode: "BALANCED_ONLY_CODE" },
        softcore: { pobCode: "SOFTCORE_CODE" },
        hardcore: { pobCode: "HARDCORE_CODE" },
      },
    },
  });
  assert.equal(balOnly.pobCode, "BALANCED_ONLY_CODE");

  const scOnly = resolvePoeEngineSavedExport({
    savedId: "sc_only",
    build: { id: "sc_only" },
    exportData: {
      variants: {
        softcore: { pobCode: "SOFTCORE_ONLY_CODE" },
        hardcore: { pobCode: "HARDCORE_CODE" },
      },
    },
  });
  assert.equal(scOnly.pobCode, "SOFTCORE_ONLY_CODE");

  const hcOnly = resolvePoeEngineSavedExport({
    savedId: "hc_only",
    build: { id: "hc_only" },
    exportData: {
      variants: {
        hardcore: { pobCode: "HARDCORE_ONLY_CODE" },
      },
    },
  });
  assert.equal(hcOnly.pobCode, "HARDCORE_ONLY_CODE");

  // 3. Route-keyed exports (`routes.softcore` / `routes.hardcore`)
  const routedRec = {
    savedId: "routed_build",
    build: { id: "routed_build", title: "Routed Titan", ascendancy: "Titan", mainSkill: "Earthquake" },
    exportData: {
      pobCode: "BASE_POB",
      gearSlots: [{ slot: "Weapon 1", name: "Base Maul", base: "Forge Maul", rarity: "RARE" }],
      levelingStages: [{ stage: 1, level: 20, label: "Base Stage", skill: "Earthquake", gearSlots: [] }],
      routes: {
        softcore: {
          pobCode: "ROUTE_SC_POB",
          gearSlots: [{ slot: "Weapon 1", name: "SC Route Maul", base: "Forge Maul", rarity: "RARE" }],
          levelingStages: [{ stage: 1, level: 30, label: "SC Route Stage", skill: "Earthquake", gearSlots: [] }],
        },
        hardcore: {
          pobCode: "ROUTE_HC_POB",
          gearSlots: [{ slot: "Weapon 1", name: "HC Route Shield", base: "Tower Shield", rarity: "RARE" }],
          levelingStages: [{ stage: 1, level: 30, label: "HC Route Stage", skill: "Earthquake", gearSlots: [] }],
        },
      },
    },
  };
  const scRoute = resolvePoeEngineSavedExport(routedRec);
  assert.equal(scRoute.pobCode, "ROUTE_SC_POB");
  assert.equal(scRoute.gearSlots[0].name, "SC Route Maul");
  assert.equal(scRoute.levelingStages[0].label, "SC Route Stage");

  const hcRoute = resolvePoeEngineSavedExport({ ...routedRec, activeVariant: "hardcore" });
  assert.equal(hcRoute.pobCode, "ROUTE_HC_POB");
  assert.equal(hcRoute.gearSlots[0].name, "HC Route Shield");
  assert.equal(hcRoute.levelingStages[0].label, "HC Route Stage");

  // 4. `1b` / combo `partnerVariants[mode][partner]` extraction + guide handoff
  const partnerRec = {
    savedId: "smith_of_kitava_shield_wall",
    activeVariant: "balanced",
    activePartner: "sunder",
    build: {
      id: "smith_of_kitava_shield_wall",
      title: "Smith of Kitava Shield Wall",
      ascendancy: "Smith of Kitava",
      mainSkill: "Shield Wall",
    },
    exportData: {
      pobCode: "EQ_CODE_SC",
      gearSlots: [{ slot: "Weapon 2", name: "EQ Shield", base: "Tower Shield", rarity: "RARE" }],
      levelingStages: [{ stage: 1, level: 65, label: "EQ Stage 1", skill: "Shield Wall", gearSlots: [] }],
      variants: {
        balanced: { comboPartner: "Earthquake", pobCode: "EQ_CODE_SC" },
        softcore: { comboPartner: "Earthquake", pobCode: "EQ_CODE_SC" },
        hardcore: { comboPartner: "Earthquake", pobCode: "EQ_CODE_HC" },
      },
      partnerVariants: {
        softcore: {
          Sunder: {
            comboPartner: "Sunder",
            pobCode: "SUNDER_CODE_SC",
            gearSlots: [{ slot: "Weapon 2", name: "Sunder SC Shield", base: "Tower Shield", rarity: "RARE" }],
            levelingStages: [
              {
                stage: 1,
                level: 70,
                label: "Sunder SC Stage 1",
                skill: "Shield Wall",
                gearSlots: [{ slot: "Weapon 1", name: "Sunder Trap", base: "Heavy Trap", rarity: "RARE" }],
              },
            ],
          },
        },
        hardcore: {
          Sunder: {
            comboPartner: "Sunder",
            pobCode: "SUNDER_CODE_HC",
            life: 4800,
          },
        },
      },
    },
  };

  const scPartnerItem = buildSyncPayloadItem(partnerRec, "https://poeengine.com");
  assert.equal(scPartnerItem.pobCode, "SUNDER_CODE_SC");
  assert.equal(scPartnerItem.name, "Smith of Kitava Shield Wall (Sunder)");
  assert.equal(scPartnerItem.savedRecord.activePartner, "Sunder");
  assert.equal(scPartnerItem.savedRecord.exportData.gearSlots[0].name, "Sunder SC Shield");
  assert.equal(scPartnerItem.savedRecord.exportData.levelingStages[0].label, "Sunder SC Stage 1");

  // Verify the synced savedRecord cleanly builds a Target Guide (including weapon.trap stage slot)
  const guide = extractTargetGuideFromPoeEngine(scPartnerItem.savedRecord);
  assert.equal(guide.stages.length, 1);
  assert.equal(guide.stages[0].label, "Sunder SC Stage 1");
  assert.equal(guide.stages[0].gearSlots[0].category, "weapon.trap");

  // Hardcore partner variant with only pobCode/life overrides keeps graceful fallback to top-level gearSlots & levelingStages
  const hcPartnerItem = buildSyncPayloadItem(
    { ...partnerRec, activeVariant: "hardcore", activePartner: "Sunder" },
    "https://poeengine.com"
  );
  assert.equal(hcPartnerItem.pobCode, "SUNDER_CODE_HC");
  assert.equal(hcPartnerItem.savedRecord.activeVariant, "hardcore");
  assert.equal(hcPartnerItem.savedRecord.build.life, 4800);
  assert.equal(hcPartnerItem.savedRecord.exportData.gearSlots[0].name, "EQ Shield");
  assert.equal(hcPartnerItem.savedRecord.exportData.levelingStages[0].label, "EQ Stage 1");
});

test("Trade counts only equippable upgrades, including after rescoring", () => {
  const script = fs.readFileSync(path.join(EXT_DIR, "src", "content-trade.js"), "utf8");
  const summary = { classList: { remove() {} } };
  const sandbox = {
    window: { addEventListener() {} },
    document: { getElementById: () => summary, addEventListener() {} },
    MutationObserver: class { observe() {} },
  };
  vm.runInNewContext(script.replace("restoreView().then(() => initState(false));",
    "window.test = { evalCache, updateDrawerSummary };"), sandbox);
  const { evalCache, updateDrawerSummary } = sandbox.window.test;
  const good = { ok: true, compositePct: 3 };
  evalCache.set("usable", good);
  for (const code of ["req_level", "req_str", "req_dex", "req_int"]) {
    evalCache.set(code, { ...good, compositePct: 100, buildBreakers: [{ severity: "high", code }] });
  }
  updateDrawerSummary();
  assert.match(summary.textContent, /^5 scored · 1 upgrade/);
  evalCache.set("req_level", good);
  updateDrawerSummary();
  assert.match(summary.textContent, /^5 scored · 2 upgrades/);
});

test("Popup transfers only the active build code and only on a click", async () => {
  const script = fs.readFileSync(path.join(EXT_DIR, "src", "popup.js"), "utf8");
  const nodes = new Map();
  function getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, { addEventListener(event, fn) { this[event] = fn; } });
    return nodes.get(id);
  }
  const copies = [];
  const sandbox = {
    document: { getElementById, querySelectorAll: () => [] },
    chrome: {
      storage: { local: { get: async () => ({}) } },
      runtime: { sendMessage: async () => ({ ok: true, activeBuild: { name: "Example", pobCode: "sample-code" } }) },
    },
    navigator: { clipboard: { writeText: async code => copies.push(code) } },
  };
  await vm.runInNewContext(script, sandbox);
  assert.match(getElementById("activeBuildCard").innerHTML, /Copy PoB2 for overlay/);
  assert.deepEqual(copies, []);
  await getElementById("copyOverlayBuild").click();
  assert.deepEqual(copies, ["sample-code"]);
});
