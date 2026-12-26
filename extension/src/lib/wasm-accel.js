// Zero-dependency ES module wrapper for PoE Engine's compiled Rust WASM accelerator (`poe2_accel.wasm`).
// Runs identically in Chrome MV3 Service Workers and Node.js 20+.

export const DEFAULT_BASELINE_SNAPSHOT = Object.freeze({
  life: 2500,
  energy_shield: 500,
  armour: 3000,
  evasion: 1500,
  spirit: 100,
  mana_regen: 35,
  total_dps: 50000,
  crit_chance: 20,
  crit_multiplier: 2.2,
  base_crit: 7,
  fire_res: 75,
  cold_res: 75,
  lightning_res: 75,
  is_attack: 1,
  is_spell: 0,
});

const MAX_WASM_OUT_BYTES = 16 * 1024 * 1024;
const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];

const TRADE_CLASS_HEADERS = new Set([
  "crossbow", "crossbows", "bow", "bows", "quarterstaff", "quarterstaves",
  "staff", "staves", "wand", "wands", "sceptre", "sceptres",
  "one hand mace", "one hand maces", "two hand mace", "two hand maces", "mace", "maces",
  "one hand sword", "one hand swords", "two hand sword", "two hand swords", "sword", "swords",
  "one hand axe", "one hand axes", "two hand axe", "two hand axes", "axe", "axes",
  "spear", "spears", "flail", "flails", "dagger", "daggers", "claw", "claws",
  "talisman", "talismans", "trap", "traps", "trap tool", "trap tools",
  "ring", "rings", "amulet", "amulets", "belt", "belts",
  "quiver", "quivers", "focus", "foci", "shield", "shields", "buckler", "bucklers",
  "helmet", "helmets", "body armour", "body armours", "gloves", "boots",
  "jewel", "jewels", "charm", "charms", "life flask", "life flasks", "mana flask", "mana flasks",
]);

const TRADE_TIER_LINE_RE = /^[PS]\d+(?:\s*\+\s*[PS]\d+)*$/i;
const TRADE_TIER_INLINE_PREFIX_RE = /^(?:[PS]\d+(?:\s*\+\s*[PS]\d+)*)\s+(?=\S)/i;
const TRADE_PRICE_LINE_RE = /^~(?:b\/o|price)\b/i;
const TRADE_DPS_FOOTER_RE = /^DPS:\s*[\d,.]+(?:\s+(?:Physical|Elemental|Chaos)\s+DPS:\s*[\d,.]+)*/i;
const TRADE_SUM_LINE_RE = /^Sum:\s*[\d.,+-]+$/i;

export const SLOT_ORDER = [
  "Weapon 1", "Weapon 2", "Weapon 1 Swap", "Weapon 2 Swap",
  "Helmet", "Body Armour", "Gloves", "Boots",
  "Amulet", "Ring 1", "Ring 2", "Ring 3", "Belt",
];

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

function nowMs() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

export function hasWasmMagic(bytes) {
  return (
    bytes != null &&
    bytes.byteLength >= 4 &&
    bytes[0] === WASM_MAGIC[0] &&
    bytes[1] === WASM_MAGIC[1] &&
    bytes[2] === WASM_MAGIC[2] &&
    bytes[3] === WASM_MAGIC[3]
  );
}

function toFiniteNumber(val) {
  if (val === null || val === undefined || val === "" || typeof val === "boolean") {
    return null;
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function pickNumber(fallback, ...candidates) {
  for (const c of candidates) {
    const n = toFiniteNumber(c);
    if (n !== null) return n;
  }
  return fallback;
}

function toFlagBit(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "boolean") return val ? 1 : 0;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return n !== 0 ? 1 : 0;
}

function sanitizeItemText(text) {
  return String(text ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");
}

function stripPoe2GlossaryMarkup(line) {
  return String(line ?? "")
    .replace(/\[([^|\]]+)\|([^\]]+)\]/g, "$2")
    .replace(/\[([^\]]+)\]/g, "$1")
    .replace(TRADE_TIER_INLINE_PREFIX_RE, "")
    .replace(/\s*\(explicit\)\s*$/i, "")
    .trim();
}

/**
 * Clean PoE2 Trade item text & glossary markup (`[Physical]`, `[Fire|Fire]`, `P4 + P5`,
 * `S3`, `~b/o 1 exalted`, `Sum: 87`, `DPS: 491.4 ...`, and bare item-class lines)
 * without stripping real item modifier lines.
 */
export function normalizeTradeItemText(rawText) {
  const cleaned = sanitizeItemText(rawText).replace(/\r\n?/g, "\n");
  const rawLines = cleaned
    .split("\n")
    .map((l) => stripPoe2GlossaryMarkup(l))
    .filter((l) => l.length > 0);
  if (!rawLines.length) return "";

  const hasExplicitHeader = rawLines.some(
    (l) => /^Item Class:/i.test(l) || /^Rarity:/i.test(l) || l === "--------"
  );
  const hasItemClassLine = rawLines.some((l) => /^Item Class:/i.test(l));

  const out = [];
  let classLineInserted = false;
  let seenSeparator = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (line === "--------") {
      seenSeparator = true;
      out.push(line);
      continue;
    }
    if (TRADE_TIER_LINE_RE.test(line)) continue;
    if (TRADE_PRICE_LINE_RE.test(line)) continue;
    if (TRADE_DPS_FOOTER_RE.test(line)) continue;
    if (TRADE_SUM_LINE_RE.test(line)) continue;

    const low = line.toLowerCase();
    // Skip bare weapon/item-class lines after the first separator (e.g. "Two Hand Mace")
    // that GGG puts in properties[] / extended.text so PoB2 never flags them as unrecognized mods.
    if (seenSeparator && TRADE_CLASS_HEADERS.has(low)) {
      if (!hasItemClassLine && !classLineInserted) {
        out.unshift(`Item Class: ${line}`);
        classLineInserted = true;
      }
      continue;
    }

    if (!hasExplicitHeader && !classLineInserted && i >= 1 && i <= 2) {
      if (TRADE_CLASS_HEADERS.has(low)) {
        out.unshift(`Item Class: ${line}`);
        classLineInserted = true;
        continue;
      }
    }

    out.push(line);
  }

  return out.join("\n");
}

function decodeXmlEntities(s) {
  return String(s ?? "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

function parseXmlAttrs(tagAttrs) {
  const attrs = {};
  const rx = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = rx.exec(tagAttrs)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2] !== undefined ? m[2] : m[3]);
  }
  return attrs;
}

function summarizeItemRaw(rawText, slotName) {
  const lines = String(rawText || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let idx = 0;
  if (idx < lines.length && /^Item Class:/i.test(lines[idx])) idx++;
  if (idx < lines.length && /^Rarity:/i.test(lines[idx])) idx++;
  if (idx < lines.length && lines[idx] === "--------") idx++;
  const name = lines[idx] || slotName;
  const next = lines[idx + 1] || "";
  const isSpec = !next || next === "--------" || /^(?:Quality|Sockets|Item Level|LevelReq|Implicits|Unique ID|Variant|Selected|Requires|Armour|Evasion|Energy Shield|Physical Damage|Elemental Damage|Critical|Attacks per Second|Radius|Crafted|Prefix|Suffix|Catalyst|Rune):/i.test(next);
  const base = isSpec ? "" : next;
  const label = base && base !== name ? `${slotName}: ${name} (${base})` : `${slotName}: ${name}`;
  return { name, base, label };
}

/**
 * Extract baseline stats, attributes, resistances (including overcap), main skill,
 * and all equipped items directly from a decoded PoB2 XML document.
 */
export function extractPobBuildContext(xmlText, fallbackMeta = null) {
  const xml = String(xmlText || "");
  const meta = fallbackMeta && typeof fallbackMeta === "object" ? fallbackMeta : {};

  let ascendancy = meta.ascendancy || "";
  let className = meta.className || "";
  let level = toFiniteNumber(meta.charLevel ?? meta.level) || 95;
  let mainSocketGroup = 1;

  const buildMatch = /<Build\b([^>]*)>/i.exec(xml);
  if (buildMatch) {
    const ba = parseXmlAttrs(buildMatch[1]);
    if (ba.ascendClassName && ba.ascendClassName !== "None") ascendancy = ba.ascendClassName;
    if (ba.className) className = ba.className;
    if (toFiniteNumber(ba.level)) level = Number(ba.level);
    if (toFiniteNumber(ba.mainSocketGroup)) mainSocketGroup = Number(ba.mainSocketGroup);
  }

  // Extract main skill name from <Skills> if available
  let mainSkill = meta.mainSkill || "";
  if (!mainSkill) {
    const skillsMatch = /<Skills\b[^>]*>([\s\S]*?)<\/Skills>/i.exec(xml);
    if (skillsMatch) {
      const skillGroups = [];
      const sgRe = /<Skill\b([^>]*)>([\s\S]*?)<\/Skill>/gi;
      let sgm;
      while ((sgm = sgRe.exec(skillsMatch[1])) !== null) {
        const sga = parseXmlAttrs(sgm[1]);
        const gems = [];
        const gemRe = /<Gem\b([^>]*)\/?>/gi;
        let gm;
        while ((gm = gemRe.exec(sgm[2])) !== null) {
          const ga = parseXmlAttrs(gm[1]);
          if (ga.nameSpec && ga.enabled !== "false") gems.push(ga.nameSpec);
        }
        skillGroups.push({ attrs: sga, gems });
      }
      const chosenGroup = skillGroups[Math.max(0, mainSocketGroup - 1)] || skillGroups[0];
      if (chosenGroup) {
        mainSkill = chosenGroup.attrs.label || chosenGroup.gems[0] || "";
      }
    }
  }

  const pstats = {};
  const psRe = /<PlayerStat\b([^>]*)\/?>/gi;
  let pm;
  while ((pm = psRe.exec(xml)) !== null) {
    const a = parseXmlAttrs(pm[1]);
    const val = toFiniteNumber(a.value);
    if (a.stat && val !== null) {
      pstats[a.stat] = val;
    }
  }

  const hasXmlStats = Object.keys(pstats).length > 0;
  const hasMetaStats = Boolean(
    toFiniteNumber(meta.life) !== null ||
    toFiniteNumber(meta.es) !== null ||
    toFiniteNumber(meta.dps) !== null ||
    toFiniteNumber(meta.pobDps) !== null
  );

  let isAttack = toFlagBit(meta.is_attack);
  let isSpell = toFlagBit(meta.is_spell);
  if (isAttack === null && isSpell === null) {
    const spellHit = toFiniteNumber(pstats.SpellDamage) ?? toFiniteNumber(pstats.CastSpeed);
    const atkHit = toFiniteNumber(pstats.HitChance);
    const wpn = String(meta.weaponType || "").toLowerCase();
    if (wpn && /(wand|staff|sceptre|focus)/.test(wpn) && !wpn.includes("quarterstaff")) {
      isAttack = 0;
      isSpell = 1;
    } else if (wpn && /(bow|crossbow|sword|mace|axe|spear|flail|dagger|claw|quarterstaff|talisman|trap)/.test(wpn)) {
      isAttack = 1;
      isSpell = 0;
    } else if (spellHit !== null && atkHit === null) {
      isAttack = 0;
      isSpell = 1;
    }
  }

  const fullDps = pickNumber(
    null,
    pstats.FullDPS > 0 ? pstats.FullDPS : null,
    pstats.CombinedDPS > 0 ? pstats.CombinedDPS : null,
    pstats.TotalDPS > 0 ? pstats.TotalDPS : null,
    meta.pobDps > 0 ? meta.pobDps : null,
    meta.dps > 0 ? meta.dps : null
  );

  const rawStats = {
    life: pickNumber(null, pstats.Life, meta.life),
    energy_shield: pickNumber(null, pstats.EnergyShield, meta.es, meta.energyShield),
    armour: pickNumber(null, pstats.Armour, meta.armour),
    evasion: pickNumber(null, pstats.Evasion, meta.evasion),
    spirit: pickNumber(null, pstats.Spirit, meta.spirit),
    mana_regen: pickNumber(null, pstats.ManaRegenRecovery, pstats.ManaRegen, meta.manaRegen),
    total_dps: fullDps,
    crit_chance: pickNumber(null, pstats.CritChance, pstats.PreEffectiveCritChance, meta.critChance),
    crit_multiplier: pickNumber(null, pstats.CritMultiplier, meta.critMult),
    fire_res: pickNumber(null, pstats.FireResist, meta.fireRes),
    cold_res: pickNumber(null, pstats.ColdResist, meta.coldRes),
    lightning_res: pickNumber(null, pstats.LightningResist, meta.lightningRes),
    chaos_res: pickNumber(null, pstats.ChaosResist, meta.chaosRes),
    is_attack: isAttack,
    is_spell: isSpell,
  };

  const attributes = {
    str: pickNumber(null, pstats.Str, meta.str),
    dex: pickNumber(null, pstats.Dex, meta.dex),
    int: pickNumber(null, pstats.Int, meta.int),
    reqStr: pickNumber(null, pstats.ReqStr),
    reqDex: pickNumber(null, pstats.ReqDex),
    reqInt: pickNumber(null, pstats.ReqInt),
  };

  const resistances = {
    fire: pickNumber(75, pstats.FireResist, meta.fireRes),
    cold: pickNumber(75, pstats.ColdResist, meta.coldRes),
    lightning: pickNumber(75, pstats.LightningResist, meta.lightningRes),
    chaos: pickNumber(0, pstats.ChaosResist, meta.chaosRes),
    fireOvercap: pickNumber(0, pstats.FireResistOverCap),
    coldOvercap: pickNumber(0, pstats.ColdResistOverCap),
    lightningOvercap: pickNumber(0, pstats.LightningResistOverCap),
    chaosOvercap: pickNumber(0, pstats.ChaosResistOverCap),
  };

  // Parse <Item id="...">...</Item>
  const itemsById = new Map();
  const itemRe = /<Item\b([^>]*)>([\s\S]*?)<\/Item>/gi;
  let im;
  while ((im = itemRe.exec(xml)) !== null) {
    const ia = parseXmlAttrs(im[1]);
    const id = String(ia.id || "").trim();
    if (!id) continue;
    const raw = decodeXmlEntities(im[2]).trim();
    if (raw) itemsById.set(id, raw);
  }

  const itemsBlockMatch = /<Items\b([^>]*)>([\s\S]*?)<\/Items>/i.exec(xml);
  const equippedSlots = [];
  const seenSlots = new Set();

  if (itemsBlockMatch) {
    const itemsAttrs = parseXmlAttrs(itemsBlockMatch[1]);
    const activeItemSetId = itemsAttrs.activeItemSet || "1";
    const itemsBody = itemsBlockMatch[2];

    let slotScope = itemsBody;
    const itemSets = [];
    const setRe = /<ItemSet\b([^>]*)>([\s\S]*?)<\/ItemSet>/gi;
    let sm;
    while ((sm = setRe.exec(itemsBody)) !== null) {
      itemSets.push({ attrs: parseXmlAttrs(sm[1]), body: sm[2] });
    }
    if (itemSets.length) {
      const chosen = itemSets.find((s) => String(s.attrs.id) === String(activeItemSetId)) || itemSets[0];
      slotScope = chosen.body;
    }

    const slotRe = /<Slot\b([^>]*)\/?>/gi;
    let slm;
    while ((slm = slotRe.exec(slotScope)) !== null) {
      const sa = parseXmlAttrs(slm[1]);
      const slot = String(sa.name || "").trim();
      const itemId = String(sa.itemId || "").trim();
      if (!slot || !itemId || itemId === "0" || seenSlots.has(slot)) continue;
      if (/Abyssal Socket|Set 3/i.test(slot)) continue;
      const raw = itemsById.get(itemId);
      if (!raw) continue;
      seenSlots.add(slot);
      const summary = summarizeItemRaw(raw, slot);
      equippedSlots.push({
        slot,
        itemId,
        name: summary.name,
        base: summary.base,
        label: summary.label,
        raw,
      });
    }
  }

  equippedSlots.sort((a, b) => {
    const ia = SLOT_ORDER.indexOf(a.slot);
    const ib = SLOT_ORDER.indexOf(b.slot);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.slot.localeCompare(b.slot);
  });

  if (rawStats.is_attack === null && rawStats.is_spell === null) {
    const w1 = equippedSlots.find((s) => s.slot === "Weapon 1");
    if (w1) {
      const wtxt = `${w1.base} ${w1.raw}`.toLowerCase();
      if (/\b(?:wand|staff|sceptre)\b/.test(wtxt) && !wtxt.includes("quarterstaff")) {
        rawStats.is_attack = 0;
        rawStats.is_spell = 1;
      } else if (/\b(?:bow|crossbow|sword|mace|axe|spear|flail|dagger|claw|quarterstaff|talisman|trap|greathammer)\b/.test(wtxt)) {
        rawStats.is_attack = 1;
        rawStats.is_spell = 0;
      }
    }
  }

  return {
    hasStats: hasXmlStats || hasMetaStats,
    ascendancy,
    className,
    level,
    mainSkill,
    stats: buildBaselineSnapshot({ stats: rawStats }),
    rawStats,
    attributes,
    resistances,
    equippedSlots,
  };
}

/**
 * Return ALL candidate equipped slots a parsed trade item could equip into
 * (e.g. ["Ring 1", "Ring 2"] for a ring, so Trade Copilot picks the bigger upgrade).
 */
export function inferCandidateSlots(parsedItem, equippedSlots = []) {
  if (!parsedItem || !Array.isArray(equippedSlots) || !equippedSlots.length) return [];
  const slotNames = new Set(equippedSlots.map((s) => s.slot));
  const cls = String(parsedItem.item_class || "").toLowerCase();
  const itype = String(parsedItem.item_type || "").toLowerCase();
  const base = String(parsedItem.base_name || "").toLowerCase();
  const combined = `${cls} ${itype} ${base}`;

  const pickAll = (...names) => names.filter((n) => slotNames.has(n));

  if (/\b(?:ring|rings)\b/.test(combined)) return pickAll("Ring 1", "Ring 2", "Ring 3");
  if (/\b(?:amulet|amulets)\b/.test(combined)) return pickAll("Amulet");
  if (/\b(?:belt|belts)\b/.test(combined)) return pickAll("Belt");
  if (/\b(?:helmet|helmets)\b/.test(combined)) return pickAll("Helmet");
  if (/\b(?:body armour|body armours)\b/.test(combined)) return pickAll("Body Armour");
  if (/\bgloves\b/.test(combined)) return pickAll("Gloves");
  if (/\bboots\b/.test(combined)) return pickAll("Boots");
  if (/\b(?:shield|shields|buckler|bucklers|focus|foci|quiver|quivers)\b/.test(combined)) {
    return pickAll("Weapon 2", "Weapon 2 Swap");
  }
  if (/\bjewel\b/.test(combined)) {
    return equippedSlots.filter((s) => /jewel/i.test(s.slot)).map((s) => s.slot);
  }
  if (parsedItem.weapon_data || /\b(?:bow|crossbow|sword|mace|axe|spear|flail|dagger|claw|quarterstaff|staff|wand|sceptre|talisman|trap)\b/.test(combined)) {
    // Only offer Weapon 2 if Weapon 2 is actually a weapon (not a shield/quiver/focus)
    const w2 = equippedSlots.find((s) => s.slot === "Weapon 2");
    const w2IsOffhand = w2 && /\b(?:shield|buckler|quiver|focus)\b/i.test(`${w2.base} ${w2.raw}`);
    return w2IsOffhand ? pickAll("Weapon 1") : pickAll("Weapon 1", "Weapon 2");
  }
  return [];
}

export function inferMatchingSlot(parsedItem, equippedSlots = []) {
  return inferCandidateSlots(parsedItem, equippedSlots)[0] || "";
}

export function computeWeaponSwapPreview(evalRes, oldParsed, isAttack = true) {
  const candWd = evalRes?.candidate?.weapon_data;
  const oldWd = oldParsed?.weapon_data;
  const candDps = Number(candWd?.total_dps || 0);
  const oldDps = Number(oldWd?.total_dps || 0);
  if (!candWd || candDps <= 0) {
    return { isWeapon: false, active: false };
  }
  if (!isAttack || !oldWd || oldDps <= 0) {
    return {
      isWeapon: true,
      active: false,
      candDps,
      oldDps,
      missingOldWeapon: isAttack && (!oldWd || oldDps <= 0),
    };
  }
  const weaponRatio = candDps / oldDps;
  const dagMult = Math.exp(Number(evalRes?.d_log_dps || 0));
  const combinedPct = (weaponRatio * dagMult - 1) * 100;
  return {
    isWeapon: true,
    active: true,
    candDps,
    oldDps,
    ratioPct: (weaponRatio - 1) * 100,
    combinedDpsPct: combinedPct,
  };
}

function extractStatsContainer(optResult) {
  if (!optResult || typeof optResult !== "object") return {};
  if (optResult.optimized && typeof optResult.optimized.stats === "object" && optResult.optimized.stats) {
    return optResult.optimized.stats;
  }
  if (optResult.baseline && typeof optResult.baseline.stats === "object" && optResult.baseline.stats) {
    return optResult.baseline.stats;
  }
  if (optResult.stats && typeof optResult.stats === "object") {
    return optResult.stats;
  }
  return {};
}

export function buildBaselineSnapshot(optResult = null, fallbackOverrides = {}) {
  const stats = extractStatsContainer(optResult);
  const fb = fallbackOverrides && typeof fallbackOverrides === "object" ? fallbackOverrides : {};
  const def = DEFAULT_BASELINE_SNAPSHOT;

  let isAttack = toFlagBit(stats.is_attack);
  let isSpell = toFlagBit(stats.is_spell);

  const fbAttack = toFlagBit(fb.is_attack);
  const fbSpell = toFlagBit(fb.is_spell);
  if (isAttack === null && isSpell === null) {
    if (fbAttack !== null || fbSpell !== null) {
      isAttack = fbAttack !== null ? fbAttack : (fbSpell ? 0 : 1);
      isSpell = fbSpell !== null ? fbSpell : (fbAttack ? 0 : 1);
    } else if (fb.damage_mode === "spell") {
      isAttack = 0;
      isSpell = 1;
    } else if (fb.damage_mode === "attack") {
      isAttack = 1;
      isSpell = 0;
    } else {
      isAttack = def.is_attack;
      isSpell = def.is_spell;
    }
  } else {
    isAttack = isAttack !== null ? isAttack : (isSpell ? 0 : 1);
    isSpell = isSpell !== null ? isSpell : (isAttack ? 0 : 1);
  }

  return {
    life: Math.max(1, pickNumber(def.life, stats.life, fb.life)),
    energy_shield: Math.max(0, pickNumber(def.energy_shield, stats.energy_shield, stats.es, fb.energy_shield, fb.es)),
    armour: Math.max(0, pickNumber(def.armour, stats.armour, fb.armour)),
    evasion: Math.max(0, pickNumber(def.evasion, stats.evasion, fb.evasion)),
    spirit: pickNumber(def.spirit, stats.spirit, fb.spirit),
    mana_regen: Math.max(0, pickNumber(def.mana_regen, stats.mana_regen, stats.mana_regen_recovery, fb.mana_regen)),
    total_dps: Math.max(1, pickNumber(def.total_dps, stats.total_dps, stats.dps, fb.total_dps, fb.dps)),
    crit_chance: Math.max(0, pickNumber(def.crit_chance, stats.crit_chance, fb.crit_chance)),
    crit_multiplier: Math.max(1, pickNumber(def.crit_multiplier, stats.crit_multiplier, fb.crit_multiplier)),
    base_crit: Math.max(0, pickNumber(def.base_crit, stats.base_crit, fb.base_crit)),
    fire_res: pickNumber(def.fire_res, stats.fire_res, fb.fire_res),
    cold_res: pickNumber(def.cold_res, stats.cold_res, fb.cold_res),
    lightning_res: pickNumber(def.lightning_res, stats.lightning_res, fb.lightning_res),
    is_attack: isAttack,
    is_spell: isSpell,
  };
}

function serializeUpgradeRequest(reqObj) {
  if (!reqObj || typeof reqObj !== "object") {
    throw new TypeError("evaluateUpgrade requires a request object with candidate_item.");
  }
  const cand = normalizeTradeItemText(reqObj.candidate_item ?? "");
  if (!cand.trim()) {
    throw new Error("Item text is empty.");
  }
  const old = reqObj.old_item != null ? normalizeTradeItemText(reqObj.old_item) : "";
  const snap = buildBaselineSnapshot(null, reqObj);

  const ordered = {
    life: snap.life,
    energy_shield: snap.energy_shield,
    armour: snap.armour,
    evasion: snap.evasion,
    spirit: snap.spirit,
    mana_regen: snap.mana_regen,
    total_dps: snap.total_dps,
    crit_chance: snap.crit_chance,
    crit_multiplier: snap.crit_multiplier,
    base_crit: snap.base_crit,
    fire_res: snap.fire_res,
    cold_res: snap.cold_res,
    lightning_res: snap.lightning_res,
    is_attack: snap.is_attack,
    is_spell: snap.is_spell,
  };

  for (const extraKey of ["ward", "hit_chance", "enemy_phys_hit"]) {
    const val = toFiniteNumber(reqObj[extraKey]);
    if (val !== null) ordered[extraKey] = val;
  }

  ordered.candidate_item = cand;
  if (old.trim()) {
    ordered.old_item = old;
  }
  return JSON.stringify(ordered);
}

/**
 * Instantiate `poe2_accel.wasm` from bytes (`Uint8Array` / `ArrayBuffer` / `WebAssembly.Module`).
 */
export async function instantiateWasmAccel(bytes) {
  if (!bytes) {
    throw new TypeError("instantiateWasmAccel requires WASM bytes or a WebAssembly.Module.");
  }
  const instantiated = await WebAssembly.instantiate(bytes, {});
  const instance = instantiated && instantiated.instance ? instantiated.instance : instantiated;
  const ex = instance && instance.exports ? instance.exports : null;

  const required = [
    "memory",
    "wasm_alloc",
    "wasm_free",
    "poe2_wasm_version",
    "poe2_wasm_template_count",
    "poe2_wasm_paste_parse_item",
    "poe2_wasm_paste_evaluate_upgrade",
  ];
  for (const sym of required) {
    if (!ex || !ex[sym]) {
      throw new Error(`poe2_accel.wasm is missing required export "${sym}".`);
    }
  }

  const version = Number(ex.poe2_wasm_version());
  const templateCount = Number(ex.poe2_wasm_template_count());

  function invokeUtf8Json(wasmFn, fnName, inputText, initialOutCap = 16384) {
    const inBytes = textEncoder.encode(inputText);
    const inLen = inBytes.byteLength;
    let inPtr = 0;

    if (inLen > 0) {
      inPtr = ex.wasm_alloc(inLen) >>> 0;
      if (inPtr === 0) {
        throw new Error(`${fnName}: wasm_alloc failed for ${inLen} input bytes.`);
      }
      new Uint8Array(ex.memory.buffer, inPtr, inLen).set(inBytes);
    }

    try {
      let outCap = Math.max(256, initialOutCap | 0);
      let outPtr = ex.wasm_alloc(outCap) >>> 0;
      if (outPtr === 0) {
        throw new Error(`${fnName}: wasm_alloc failed for ${outCap} output bytes.`);
      }

      try {
        let rc = wasmFn(inPtr, inLen, outPtr, outCap) | 0;
        if (rc < 0) {
          const needed = -rc;
          if (needed > outCap && needed <= MAX_WASM_OUT_BYTES) {
            ex.wasm_free(outPtr, outCap);
            outPtr = 0;
            outCap = needed + 64;
            outPtr = ex.wasm_alloc(outCap) >>> 0;
            if (outPtr === 0) {
              throw new Error(`${fnName}: wasm_alloc failed on resize to ${outCap} bytes.`);
            }
            rc = wasmFn(inPtr, inLen, outPtr, outCap) | 0;
          }
        }
        if (rc < 0) {
          throw new Error(`${fnName} failed with WASM error code ${rc}.`);
        }
        const outBytes = new Uint8Array(ex.memory.buffer, outPtr, rc);
        const jsonStr = textDecoder.decode(outBytes);
        return JSON.parse(jsonStr);
      } finally {
        if (outPtr !== 0) {
          ex.wasm_free(outPtr, outCap);
        }
      }
    } finally {
      if (inPtr !== 0) {
        ex.wasm_free(inPtr, inLen);
      }
    }
  }

  function parseItem(rawText) {
    const t0 = nowMs();
    const parsed = invokeUtf8Json(
      ex.poe2_wasm_paste_parse_item,
      "poe2_wasm_paste_parse_item",
      normalizeTradeItemText(rawText),
      16384
    );
    const elapsedMs = Number((nowMs() - t0).toFixed(3));
    return { ...parsed, elapsedMs };
  }

  function evaluateUpgrade(reqObj) {
    const payload = serializeUpgradeRequest(reqObj);
    const t0 = nowMs();
    const evaluated = invokeUtf8Json(
      ex.poe2_wasm_paste_evaluate_upgrade,
      "poe2_wasm_paste_evaluate_upgrade",
      payload,
      32768
    );
    const elapsedMs = Number((nowMs() - t0).toFixed(3));
    return { ...evaluated, elapsedMs };
  }

  return {
    version,
    templateCount,
    parseItem,
    evaluateUpgrade,
    exports: ex,
  };
}
