// Weakest-slot upgrade headroom ranker & native PoE2 `/trade2` B64Gzip weighted-sum URL builder.
// Stat IDs and category slugs mirror `Pathofexile2BuildEngine/src/poe2_engine/trade_links.py`
// (verified against GGG's official `/api/trade2/data/stats` and `/api/trade2/data/filters`).

import { bytesToBase64Url } from "./pob-codec.js";

export const TRADE2_BASE_URL = "https://www.pathofexile.com/trade2/search/poe2";

export const DEFAULT_POE2_LEAGUES = [
  "Conquerors of Wraeclast",
  "HC Conquerors of Wraeclast",
  "Forbidden Rites",
  "HC Forbidden Rites",
  "Standard",
  "Hardcore",
];

export const SLOT_FALLBACK_CATEGORY = Object.freeze({
  "Body Armour": "armour.chest",
  Helmet: "armour.helmet",
  Gloves: "armour.gloves",
  Boots: "armour.boots",
  Amulet: "accessory.amulet",
  "Ring 1": "accessory.ring",
  "Ring 2": "accessory.ring",
  "Ring 3": "accessory.ring",
  Belt: "accessory.belt",
});

export const STAT_IDS = Object.freeze({
  pseudo_life: "pseudo.pseudo_total_life",
  pseudo_es: "pseudo.pseudo_total_energy_shield",
  pseudo_ele_res: "pseudo.pseudo_total_elemental_resistance",
  pseudo_chaos_res: "pseudo.pseudo_total_chaos_resistance",
  pseudo_attrs: "pseudo.pseudo_total_attributes",
  pseudo_ms: "pseudo.pseudo_increased_movement_speed",
  move_speed: "explicit.stat_2250533757",
  spirit_a: "explicit.stat_2704225257",
  spirit_b: "explicit.stat_3981240776",
  attack_speed: "explicit.stat_681332047",
  cast_speed: "explicit.stat_2891184298",
  spell_damage: "explicit.stat_2974417149",
  chaos_damage: "explicit.stat_736967255",
  lightning_damage: "explicit.stat_2231156303",
  cold_damage: "explicit.stat_3291658075",
  fire_damage: "explicit.stat_3962278098",
  phys_pct: "explicit.stat_1509134228",
  flat_phys_local: "explicit.stat_1940865751",
  flat_phys_attacks: "explicit.stat_3032590688",
  flat_light_attacks: "explicit.stat_1754445556",
  flat_cold_attacks: "explicit.stat_4067062424",
  flat_fire_attacks: "explicit.stat_1573130764",
  crit_chance: "explicit.stat_587431675",
  crit_chance_spells: "explicit.stat_737908626",
  crit_dmg: "explicit.stat_3556824919",
  mana_regen: "explicit.stat_789117908",
  max_es_pct: "explicit.stat_2482852589",
  lvl_all_skills: "explicit.stat_4283407333",
  lvl_spell: "explicit.stat_124131830",
  lvl_projectile: "explicit.stat_1202301673",
  lvl_melee: "explicit.stat_9187492",
  lvl_minion: "explicit.stat_2162097452",
});

export function inferTradeCategory(slotName, parsedItem) {
  if (SLOT_FALLBACK_CATEGORY[slotName]) return SLOT_FALLBACK_CATEGORY[slotName];
  if (/jewel/i.test(slotName || "")) return "jewel";
  const combined = `${parsedItem?.item_class || ""} ${parsedItem?.item_type || ""} ${parsedItem?.base_name || ""}`.toLowerCase();
  if (/buckler/.test(combined)) return "armour.buckler";
  if (/shield|\btarges?\b/.test(combined)) return "armour.shield";
  if (/quiver/.test(combined)) return "armour.quiver";
  if (/focus|foci/.test(combined)) return "armour.focus";
  if (/quarterstaff|quarterstaves/.test(combined)) return "weapon.warstaff";
  if (/crossbow/.test(combined)) return "weapon.crossbow";
  if (/\bbow\b|bows/.test(combined)) return "weapon.bow";
  if (/wand/.test(combined)) return "weapon.wand";
  if (/sceptre/.test(combined)) return "weapon.sceptre";
  if (/staff|staves/.test(combined)) return "weapon.staff";
  if (/spear/.test(combined)) return "weapon.spear";
  if (/flail/.test(combined)) return "weapon.flail";
  if (/talisman/.test(combined)) return "weapon.talisman";
  if (/\btrap(?:s|\s+tools?)?\b/.test(combined)) return "weapon.trap";
  if (/two hand mace/.test(combined)) return "weapon.twomace";
  if (/mace/.test(combined)) return "weapon.onemace";
  if (/two hand sword/.test(combined)) return "weapon.twosword";
  if (/sword/.test(combined)) return "weapon.onesword";
  if (/two hand axe/.test(combined)) return "weapon.twoaxe";
  if (/axe/.test(combined)) return "weapon.oneaxe";
  if (/dagger/.test(combined)) return "weapon.dagger";
  if (/claw/.test(combined)) return "weapon.claw";
  return null;
}

export async function encodeTrade2Query(queryObj) {
  const raw = new TextEncoder().encode(JSON.stringify(queryObj));
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream("gzip"));
  const gz = new Uint8Array(await new Response(stream).arrayBuffer());
  return bytesToBase64Url(gz);
}

export async function decodeTrade2Query(slug) {
  let clean = String(slug || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4;
  if (pad) clean += "=".repeat(4 - pad);
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const raw = new Uint8Array(await new Response(stream).arrayBuffer());
  return JSON.parse(new TextDecoder("utf-8").decode(raw));
}

function sumStat(parsed, statNames) {
  const set = new Set(statNames);
  let total = 0;
  for (const m of parsed?.mods || []) {
    if (m.type === "BASE" && set.has(m.stat)) {
      total += Number(m.value || 0);
    }
  }
  return total;
}

function findMovementSpeed(parsed) {
  for (const m of parsed?.mods || []) {
    if (m.stat === "MovementSpeed" && m.type === "INC") return Number(m.value || 0);
  }
  for (const ml of parsed?.matched_lines || []) {
    const hit = /(\d+)% increased Movement Speed/i.exec(ml.line || "");
    if (hit) return Number(hit[1]);
  }
  return 0;
}

/**
 * Rank all tradeable equipped gear slots in a build by Upgrade Headroom (highest first).
 */
export function rankSlotsForUpgrade(accel, buildProfile) {
  const equippedSlots = Array.isArray(buildProfile?.equippedSlots) ? buildProfile.equippedSlots : [];
  const stats = buildProfile?.stats || {};
  const isEsHeavy = Number(stats.energy_shield || 0) > Number(stats.life || 0) * 0.45;
  const isAttack = Number(stats.is_attack ?? 1) !== 0;

  const ranked = [];

  for (const eq of equippedSlots) {
    if (/Flask|Charm/i.test(eq.slot)) continue;
    const isSwapSlot = /Swap/i.test(eq.slot);
    const parsed = accel.parseItem(eq.raw);
    const category = inferTradeCategory(eq.slot, parsed);
    if (!category || category === "jewel") continue;
    const displaySlot = eq.slot === "Weapon 1 Swap"
      ? "Set II Weapon"
      : (eq.slot === "Weapon 2 Swap"
          ? (category.startsWith("weapon.") ? "Set II Weapon 2" : "Set II Offhand")
          : eq.slot);

    const isUnique = parsed.rarity === "UNIQUE";
    const explicitMatched = (parsed.matched_lines || []).filter(
      (l) => !["implicit", "enchant", "rune"].includes(l.source)
    ).length;
    const unrecCount = Array.isArray(parsed.unrecognized_lines) ? parsed.unrecognized_lines.length : 0;
    const modCount = explicitMatched > 0
      ? explicitMatched
      : ((parsed.rarity === "RARE" || parsed.rarity === "MAGIC") ? unrecCount : 0);
    const life = sumStat(parsed, ["Life"]);
    const eleRes = sumStat(parsed, ["FireResist", "ColdResist", "LightningResist"]) + sumStat(parsed, ["ElementalResist"]) * 3;
    const chaosRes = sumStat(parsed, ["ChaosResist"]);
    const ms = findMovementSpeed(parsed);
    const weaponDps = Number(parsed.weapon_data?.total_dps || 0);
    const armourEs = Number(parsed.armour_data?.energy_shield || 0);
    const armourEv = Number(parsed.armour_data?.evasion || 0);
    const armourAr = Number(parsed.armour_data?.armour || 0);

    let headroom = 30;
    const reasons = [];

    if (isUnique) {
      headroom = 18;
      reasons.push("Unique slot (check higher roll / corruption)");
    } else {
      if (modCount <= 3) {
        headroom += 28;
        if (modCount === 0) {
          reasons.push(parsed.rarity === "NORMAL" ? "White base (no explicit mods)" : "Low mod count");
        } else if (modCount === 1) {
          reasons.push("1 mod");
        } else {
          reasons.push(`${modCount} mods`);
        }
      } else if (modCount === 4) {
        headroom += 15;
        reasons.push("4 mods · aim for 5–6");
      }

      if (eq.slot === "Boots") {
        if (ms < 25) {
          headroom += 30;
          reasons.push(`${ms || 0}% move speed`);
        } else if (ms < 30) {
          headroom += 14;
          reasons.push(`${ms}% MS (30-35% MS available)`);
        }
      }

      if (eq.slot === "Weapon 1" || eq.slot === "Weapon 1 Swap") {
        if (isAttack && weaponDps > 0 && weaponDps < 550) {
          headroom += 26;
          reasons.push(`${Math.round(weaponDps)} DPS`);
        } else if (isAttack && weaponDps > 0 && weaponDps < 750) {
          headroom += 14;
          reasons.push(`${Math.round(weaponDps)} Weapon DPS`);
        } else if (!isAttack) {
          const hasPlusLvl = (parsed.matched_lines || []).some((l) => /level of all .* skills/i.test(l.line));
          if (!hasPlusLvl) {
            headroom += 28;
            reasons.push("No +Skill Levels on caster weapon");
          }
        }
      } else if (/Ring|Belt|Amulet|Helmet|Gloves|Boots|Body Armour/.test(eq.slot)) {
        if (!isEsHeavy && life < 65 && eq.slot !== "Amulet") {
          headroom += 18;
          reasons.push(life > 0 ? `Low Life (+${Math.round(life)})` : "Missing Life roll");
        }
        if (isEsHeavy && /Helmet|Body Armour|Gloves|Boots/.test(eq.slot) && armourEs < 200) {
          headroom += 20;
          reasons.push(`Low ES (${Math.round(armourEs)})`);
        }
        if (/Ring|Belt|Boots|Gloves|Helmet/.test(eq.slot) && eleRes < 45) {
          headroom += 14;
          reasons.push(`Low Ele Res (${Math.round(eleRes)}%)`);
        }
      }

      if (Number(parsed.quality || 0) < 15 && (parsed.weapon_data || parsed.armour_data)) {
        headroom += 6;
      }
      if (chaosRes === 0 && Number(buildProfile?.resistances?.chaos ?? 0) < 50 && /Ring|Belt|Amulet/.test(eq.slot)) {
        headroom += 8;
        reasons.push("Open room for Chaos Res");
      }
    }

    if (!reasons.length) {
      reasons.push(
        weaponDps > 0
          ? `${Math.round(weaponDps)} DPS · ${modCount} mods`
          : `${Math.round(life)} Life · ${Math.round(eleRes)}% Ele Res · ${modCount} mods`
      );
    }

    // Keep Set I / core armour slightly ahead of secondary Set II swaps on close ties
    if (isSwapSlot) {
      headroom -= 8;
    }

    ranked.push({
      slot: eq.slot,
      displaySlot,
      isSwap: isSwapSlot,
      name: eq.name,
      base: eq.base,
      rarity: parsed.rarity,
      category,
      headroom: Math.min(99, Math.max(10, Math.round(headroom))),
      reason: reasons.slice(0, 2).join(" · "),
      metrics: {
        modCount,
        life: Math.round(life),
        eleRes: Math.round(eleRes),
        chaosRes: Math.round(chaosRes),
        ms,
        weaponDps: Math.round(weaponDps),
        armourEs: Math.round(armourEs),
        armourEv: Math.round(armourEv),
        armourAr: Math.round(armourAr),
      },
    });
  }

  ranked.sort((a, b) => b.headroom - a.headroom);
  return ranked;
}

export const TRADE2_CURRENCIES = Object.freeze([
  { id: "relative", label: "Exalted Eq." },
  { id: "exalted", label: "Exalted" },
  { id: "divine", label: "Divine" },
  { id: "chaos", label: "Chaos" },
  { id: "alch", label: "Alch" },
  { id: "regal", label: "Regal" },
  { id: "vaal", label: "Vaal" },
  { id: "annul", label: "Annul" },
  { id: "aug", label: "Aug" },
  { id: "transmute", label: "Transmute" },
]);

function buildPriceFilter(options) {
  // Support explicit `{ maxPrice, priceCurrency }` (e.g. 5 Exalted, 2 Chaos, 3 Regal, 10 Exalted Eq.)
  // while keeping backward compatibility with `maxDivines`.
  const exPerDiv = Math.max(1, Number(options.exPerDivine) || 150);
  const explicitAmount = Number(options.maxPrice || 0);
  const explicitCurrency = String(options.priceCurrency || "").trim().toLowerCase();

  if (explicitAmount > 0 && explicitCurrency && explicitCurrency !== "any") {
    const price = { max: explicitAmount };
    if (explicitCurrency !== "relative") {
      price.option = explicitCurrency;
    }
    const labelMap = {
      relative: "Ex Eq.",
      exalted: "Ex",
      divine: "Div",
      chaos: "Chaos",
      alch: "Alch",
      regal: "Regal",
      vaal: "Vaal",
      annul: "Annul",
      aug: "Aug",
      transmute: "Transmute",
    };
    return {
      filter: { disabled: false, filters: { price } },
      label: `≤ ${explicitAmount} ${labelMap[explicitCurrency] || explicitCurrency}`,
    };
  }

  const maxDivines = Number(options.maxDivines || 0);
  if (maxDivines > 0) {
    if (maxDivines >= 1) {
      return {
        filter: { disabled: false, filters: { price: { option: "divine", max: maxDivines } } },
        label: `≤ ${maxDivines} Div`,
      };
    }
    const exAmt = Math.max(1, Math.round(maxDivines * exPerDiv));
    return {
      filter: { disabled: false, filters: { price: { option: "exalted", max: exAmt } } },
      label: `≤ ${exAmt} Ex`,
    };
  }
  return { filter: null, label: "" };
}

/**
 * Build a native PoE2 `/trade2` weighted-sum search URL tailored to a specific slot & currency budget.
 */
export async function buildUpgradeSearchUrl(slotInfo, buildProfile, options = {}) {
  const status = { option: options.instantBuyout === true ? "securable" : "available" };
  const league = String(options.league || DEFAULT_POE2_LEAGUES[0]).trim() || "Standard";
  const priceSpec = buildPriceFilter(options);
  const mode = options.mode || "balanced";
  const rawRelax = Number(options.relaxFactor);
  const relaxFactor = Number.isFinite(rawRelax) && rawRelax > 0
    ? Math.min(1.25, Math.max(0.5, rawRelax))
    : 1.0;
  const guideStage = options.guideStage || null;
  const guideSlot = guideStage?.gearSlots?.find((g) => g.slot === slotInfo.slot) || null;
  const charLevel = Number(buildProfile?.level || 0);
  const enforceMaxLevel = options.enforceMaxLevel !== false;
  const maxLevel = Number.isFinite(Number(options.maxLevel)) && Number(options.maxLevel) > 0
    ? Number(options.maxLevel)
    : (enforceMaxLevel && charLevel > 0 && charLevel < 90 ? charLevel : 0);

  const isEarlyLeveling = maxLevel > 0 && maxLevel <= 35;
  const isLeveling = maxLevel > 0 && maxLevel <= 75;

  const stats = buildProfile?.stats || {};
  const isAttack = guideStage ? Boolean(guideStage.isAttack) : (Number(stats.is_attack ?? 1) !== 0);
  const isEsHeavy = guideStage
    ? Boolean(guideStage.isEsHeavy)
    : (Number(stats.energy_shield || 0) > Number(stats.life || 0) * 0.45);
  const isCrit = Number(stats.crit_chance || 0) >= 25;
  const needsChaosRes = !isEarlyLeveling && Number(buildProfile?.resistances?.chaos ?? 0) < 60;

  // Target Guide Unique override (or equipped Unique slot): search exact unique name within budget & level
  const targetUniqueName = (guideSlot?.rarity === "UNIQUE" && guideSlot.name)
    ? guideSlot.name
    : (!options.measured && slotInfo.rarity === "UNIQUE" && slotInfo.name ? slotInfo.name : "");

  if (targetUniqueName) {
    const query = {
      status,
      name: targetUniqueName.replace(/^Foulborn\s+/i, "").trim(),
      filters: {},
      stats: [{ type: "and", filters: [] }],
    };
    if (maxLevel > 0) {
      query.filters.req_filters = {
        disabled: false,
        filters: { lvl: { max: maxLevel } },
      };
    }
    if (priceSpec.filter) {
      query.filters.trade_filters = priceSpec.filter;
    }
    const slug = await encodeTrade2Query(query);
    return {
      url: `${TRADE2_BASE_URL}/${encodeURIComponent(league)}/${slug}`,
      slug,
      summary: `Unique: ${targetUniqueName}${maxLevel > 0 ? ` (≤ Lv ${maxLevel})` : ""}${priceSpec.label ? ` (${priceSpec.label})` : ""}`,
      recommendedGggSort: null,
      relaxFactor,
      query,
    };
  }

  // If Target Guide specifies a weapon/offhand category for this stage, search that target category!
  const effectiveCategory = (guideSlot?.category && (slotInfo.slot === "Weapon 1" || slotInfo.slot === "Weapon 2"))
    ? guideSlot.category
    : slotInfo.category;

  const filters = {
    type_filters: {
      filters: {
        category: { option: effectiveCategory },
        rarity: { option: "nonunique" },
      },
    },
  };

  // Avoid pages of identical cheap uniques ahead of verifiable upgrades.
  // A named guide target is handled above. Loosening includes uniques again.
  if (options.measured && (slotInfo.rarity === "UNIQUE" || relaxFactor < 1)) {
    delete filters.type_filters.filters.rarity;
  }
  if (maxLevel > 0) {
    filters.req_filters = {
      disabled: false,
      filters: { lvl: { max: maxLevel } },
    };
  }

  if (priceSpec.filter) {
    filters.trade_filters = priceSpec.filter;
  }

  const andFilters = [];
  const weightFilters = [];
  const equipFilters = {};
  const summaryParts = [slotInfo.slot];
  if (maxLevel > 0) summaryParts.push(`≤ Lv ${maxLevel}`);

  const m = slotInfo.metrics || {};
  let weightMin = null;
  let recommendedGggSort = "sum";

  // Slot-specific practical floor filters scaled to character level so leveling searches return real equippable upgrades
  if (!options.measured && effectiveCategory === "armour.boots") {
    const levelMsCap = maxLevel > 0 && maxLevel <= 20
      ? 10
      : (isEarlyLeveling ? 15 : (maxLevel > 0 && maxLevel <= 55 ? 20 : 25));
    const baseMsFloor = Math.min(35, Math.max(levelMsCap, m.ms || 0));
    const msFloor = relaxFactor < 0.9 ? Math.max(0, Math.floor((baseMsFloor * relaxFactor) / 5) * 5) : baseMsFloor;
    if (msFloor >= 10) {
      andFilters.push({ id: STAT_IDS.move_speed, value: { min: msFloor } });
      summaryParts.push(`${msFloor}%+ MS`);
    }
  }

  if (options.measured) {
    const {gains,resistanceMinimums} = options.measured;
    for (const {id,min,element} of resistanceMinimums) {
      andFilters.push({id,value:{min}});
      summaryParts.push(min+"%+ "+element+" Res");
    }
    const sameType = effectiveCategory === slotInfo.category;
    const values = {ar:m.armourAr, ev:m.armourEv, es:m.armourEs, dps:m.weaponDps};
    // A defence can be the main source of damage. Search the final item
    // property so a stronger base qualifies even without a specific affix.
    const primary = sameType && gains.find(g => g.equipment && g.dps > 0 &&
      g.gain >= gains[0].gain * 0.5 && values[g.equipment] > 0);
    if (primary) {
      const field = primary.equipment;
      const current = values[field];
      const floor = Math.max(1,Math.ceil(current * (isEarlyLeveling ? 1.2 : 1.05) * relaxFactor));
      equipFilters[field] = {min:floor};
      const label = {ar:"Armour",ev:"Evasion",es:"Energy Shield",dps:"DPS"}[field];
      summaryParts.push("≥"+floor+" "+label);
      recommendedGggSort = field === "dps" ? "dps" : null;
    } else {
      // Ten points per percent of measured improvement. Limit the group to
      // the most useful rolls to keep trade URLs and filter counts bounded.
      for (const g of gains.slice(0,16)) {
        const weight = Math.max(0.01,Number((10*g.gain/g.units).toFixed(2)));
        weightFilters.push({id:g.id,value:{weight}});
      }
      if (weightFilters.length) {
        const target = Math.min(4, gains[0].gain * 0.8);
        weightMin = Math.max(1,Math.round(10 * target * relaxFactor));
        summaryParts.push("Sum ≥"+weightMin);
      } else {
        recommendedGggSort = null;
      }
    }
    summaryParts.push("PoB2");
  } else if (effectiveCategory.startsWith("weapon.")) {
    if (isAttack && !["weapon.wand", "weapon.staff", "weapon.sceptre"].includes(effectiveCategory)) {
      recommendedGggSort = "dps";
      if (m.weaponDps > 20 && effectiveCategory === slotInfo.category) {
        const baseMult = (isEarlyLeveling || m.weaponDps < 120)
          ? 1.22
          : (m.weaponDps < 400 ? 1.14 : 1.08);
        const dpsFloor = Math.max(15, Math.round(m.weaponDps * baseMult * relaxFactor));
        equipFilters.dps = { min: dpsFloor };
        summaryParts.push(`≥${dpsFloor} DPS`);
      }
      // Show helpful local-DPS weights without excluding high-elemental weapons via a hard weight min
      weightFilters.push(
        { id: STAT_IDS.phys_pct, value: { weight: 1.5 } },
        { id: STAT_IDS.flat_phys_local, value: { weight: 2.5 } },
        { id: STAT_IDS.attack_speed, value: { weight: 2.0 } }
      );
      weightMin = null;
    } else if (!isAttack) {
      recommendedGggSort = "sum";
      weightFilters.push(
        { id: STAT_IDS.lvl_spell, value: { weight: 35 } },
        { id: STAT_IDS.spell_damage, value: { weight: 1.0 } },
        { id: STAT_IDS.cast_speed, value: { weight: 2.5 } },
        { id: STAT_IDS.crit_chance_spells, value: { weight: isCrit ? 1.5 : 0.4 } },
        { id: STAT_IDS.mana_regen, value: { weight: 0.6 } }
      );
      weightMin = relaxFactor < 0.8 ? 1 : Math.max(1, Math.round((isEarlyLeveling ? 18 : 45) * relaxFactor));
      summaryParts.push("Weighted Caster");
    }
  } else {
    // Armour / Jewellery / Offhand weighted-sum scoring tailored to the character
    const ehpBoost = mode === "hc" ? 1.6 : (mode === "dps" ? 0.7 : 1.0);
    const dpsBoost = mode === "dps" ? 1.5 : (mode === "hc" ? 0.6 : 1.0);

    const lifeW = Number((1.2 * ehpBoost).toFixed(2));
    const esW = Number((1.1 * ehpBoost).toFixed(2));
    const eleResW = Number((1.0 * ehpBoost).toFixed(2));
    const chaosResW = Number((1.6 * ehpBoost).toFixed(2));

    let equippedWeightSum = 0;

    if (!isEsHeavy) {
      weightFilters.push({ id: STAT_IDS.pseudo_life, value: { weight: lifeW } });
      equippedWeightSum += Math.max(0, Number(m.life || 0)) * lifeW;
    } else {
      weightFilters.push({ id: STAT_IDS.pseudo_es, value: { weight: esW } });
      equippedWeightSum += Math.max(0, Number(m.armourEs || 0)) * esW * 0.45;
      if (!isEarlyLeveling && /Helmet|Body Armour|Gloves|Boots/.test(slotInfo.slot) && m.armourEs >= 80) {
        const esFloor = Math.max(40, Math.round(m.armourEs * 0.95 * relaxFactor));
        equipFilters.es = { min: esFloor };
        summaryParts.push(`≥${esFloor} ES`);
      }
    }

    // Preserve needed resistances if the equipped item already carries substantial res
    if (!isEarlyLeveling && m.eleRes >= 35) {
      const resFloor = Math.max(15, Math.round(m.eleRes * (isLeveling ? 0.55 : 0.65) * relaxFactor));
      andFilters.push({ id: STAT_IDS.pseudo_ele_res, value: { min: resFloor } });
      summaryParts.push(`${resFloor}%+ Ele Res`);
    }
    weightFilters.push({ id: STAT_IDS.pseudo_ele_res, value: { weight: eleResW } });
    equippedWeightSum += Math.max(0, Number(m.eleRes || 0)) * eleResW;

    if (needsChaosRes) {
      weightFilters.push({ id: STAT_IDS.pseudo_chaos_res, value: { weight: chaosResW } });
      equippedWeightSum += Math.max(0, Number(m.chaosRes || 0)) * chaosResW;
    }
    weightFilters.push({ id: STAT_IDS.pseudo_attrs, value: { weight: 0.45 } });

    if (slotInfo.category === "accessory.ring" || slotInfo.category === "armour.gloves") {
      if (isAttack) {
        weightFilters.push(
          { id: STAT_IDS.flat_phys_attacks, value: { weight: Number((2.8 * dpsBoost).toFixed(2)) } },
          { id: STAT_IDS.flat_light_attacks, value: { weight: Number((2.2 * dpsBoost).toFixed(2)) } },
          { id: STAT_IDS.flat_cold_attacks, value: { weight: Number((2.2 * dpsBoost).toFixed(2)) } },
          { id: STAT_IDS.flat_fire_attacks, value: { weight: Number((2.2 * dpsBoost).toFixed(2)) } },
          { id: STAT_IDS.attack_speed, value: { weight: Number((3.5 * dpsBoost).toFixed(2)) } }
        );
      } else {
        weightFilters.push(
          { id: STAT_IDS.cast_speed, value: { weight: Number((3.5 * dpsBoost).toFixed(2)) } },
          { id: STAT_IDS.mana_regen, value: { weight: Number((0.9 * dpsBoost).toFixed(2)) } }
        );
      }
      if (isCrit) {
        weightFilters.push({ id: STAT_IDS.crit_dmg, value: { weight: Number((1.8 * dpsBoost).toFixed(2)) } });
      }
    }

    if (slotInfo.category === "accessory.amulet") {
      weightFilters.push(
        { id: STAT_IDS.lvl_all_skills, value: { weight: Number((45 * dpsBoost).toFixed(1)) } },
        { id: STAT_IDS.spirit_a, value: { weight: 1.5 } },
        { id: STAT_IDS.crit_dmg, value: { weight: Number((1.5 * dpsBoost).toFixed(2)) } }
      );
    }

    // Floor weighted sum near the equipped item's own score (or a gentle level baseline for white/empty slots)
    const levelWeightFloor = isEarlyLeveling ? 20 : (isLeveling ? 45 : 75);
    const targetWeightMin = Math.max(levelWeightFloor, equippedWeightSum * 0.85);
    weightMin = relaxFactor < 0.78 ? 1 : Math.max(1, Math.round(targetWeightMin * relaxFactor));
    if (weightMin > 1) {
      summaryParts.push(`Sum ≥${weightMin}`);
    }
  }

  if (Object.keys(equipFilters).length) {
    filters.equipment_filters = { disabled: false, filters: equipFilters };
  }

  const statGroups = [{ type: "and", filters: andFilters }];
  if (weightFilters.length) {
    const wGroup = {
      type: "weight",
      filters: weightFilters,
    };
    if (weightMin !== null && weightMin > 0) {
      wGroup.value = { min: weightMin };
    }
    statGroups.push(wGroup);
  }

  if (priceSpec.label) {
    summaryParts.push(priceSpec.label);
  }

  const query = {
    status,
    filters,
    stats: statGroups,
  };

  const slug = await encodeTrade2Query(query);
  return {
    url: `${TRADE2_BASE_URL}/${encodeURIComponent(league)}/${slug}`,
    slug,
    summary: summaryParts.join(" · "),
    category: effectiveCategory,
    recommendedGggSort,
    relaxFactor,
    query,
  };
}
