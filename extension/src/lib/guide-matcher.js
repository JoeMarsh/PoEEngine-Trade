// Target Build & Leveling Stage Guide matcher for PoE Engine Trade Copilot.
// Lets players pair their live character with a poeengine.com leveling guide (up to 9 stages)
// or any saved PoB2 build so Trade2 cards & Weakest-Slot searches guide them toward their target build.

import { inferTradeCategory } from "./trade-search.js";

function normalizeName(s) {
  return String(s || "")
    .replace(/^Foulborn\s+/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function inferAttackVsSpellFromSlots(gearSlots, meta = {}) {
  const w1 = (gearSlots || []).find((g) => g.slot === "Weapon 1");
  const txt = `${w1?.base || ""} ${w1?.name || ""} ${(w1?.mods || []).join(" ")} ${meta.weaponType || ""}`.toLowerCase();
  if (/\b(?:wand|staff|sceptre)\b/.test(txt) && !txt.includes("quarterstaff")) {
    return { isAttack: false, isSpell: true };
  }
  if (/\b(?:bow|crossbow|sword|mace|axe|spear|flail|dagger|claw|quarterstaff|talisman|trap|greathammer|greatclub|maul)\b/.test(txt)) {
    return { isAttack: true, isSpell: false };
  }
  return { isAttack: true, isSpell: false };
}

/**
 * Convert a `poeengine.com` saved snapshot (`poeengine_saved_builds_v1`) into a compact Target Guide
 * preserving all leveling stages, target gear slots, weapon categories, and early uniques.
 */
export function extractTargetGuideFromPoeEngine(rec) {
  if (!rec || !rec.exportData) return null;
  const b = rec.build || {};
  const exp = rec.exportData || {};
  const id = `guide_pe_${String(rec.savedId || b.id || Date.now().toString(36))}`;
  const name = String(b.title || b.name || `${b.ascendancy || "PoE2"} ${b.mainSkill || ""}`).trim() || "PoE Engine Guide";

  const rawStages = Array.isArray(exp.levelingStages) ? exp.levelingStages : [];
  const stages = [];

  for (const st of rawStages) {
    const slots = Array.isArray(st.gearSlots) ? st.gearSlots : [];
    const mappedSlots = slots.map((g) => ({
      slot: String(g.slot || ""),
      name: String(g.name || ""),
      base: String(g.base || ""),
      rarity: String(g.rarity || "RARE").toUpperCase(),
      category: inferTradeCategory(g.slot, { base_name: g.base, item_type: g.base }) || "",
      mods: Array.isArray(g.mods) ? g.mods.slice(0, 8).map(String) : [],
      tradeSlug: String(g.tradeSlug || ""),
      tradeSummary: String(g.tradeSummary || ""),
    }));
    const { isAttack, isSpell } = inferAttackVsSpellFromSlots(mappedSlots, b);
    const isEsHeavy = Number(st.es || 0) > Number(st.life || 0) * 0.45;
    stages.push({
      stage: Number(st.stage || stages.length + 1),
      level: Number(st.level || 95),
      label: String(st.label || `Stage ${stages.length + 1} (Lv ${st.level || 95})`),
      skill: String(st.skill || b.mainSkill || ""),
      isAttack,
      isSpell,
      isEsHeavy,
      gearSlots: mappedSlots,
      tradeEarlyUniques: Array.isArray(st.tradeEarlyUniques)
        ? st.tradeEarlyUniques.map((u) => ({
            name: String(u.name || ""),
            slot: String(u.slot || ""),
            reqLevel: Number(u.reqLevel || 0),
            divines: Number(u.divines || 0),
          }))
        : [],
    });
  }

  // Fallback endgame stage from top-level exportData.gearSlots if levelingStages is empty
  if (!stages.length && Array.isArray(exp.gearSlots) && exp.gearSlots.length) {
    const mappedSlots = exp.gearSlots.map((g) => ({
      slot: String(g.slot || ""),
      name: String(g.name || ""),
      base: String(g.base || ""),
      rarity: String(g.rarity || "RARE").toUpperCase(),
      category: inferTradeCategory(g.slot, { base_name: g.base, item_type: g.base }) || "",
      mods: Array.isArray(g.mods) ? g.mods.slice(0, 8).map(String) : [],
      tradeSlug: String(g.tradeSlug || ""),
      tradeSummary: String(g.tradeSummary || ""),
    }));
    const { isAttack, isSpell } = inferAttackVsSpellFromSlots(mappedSlots, b);
    stages.push({
      stage: 1,
      level: Number(b.charLevel || 95),
      label: `Endgame (Lv ${Number(b.charLevel || 95)})`,
      skill: String(b.mainSkill || ""),
      isAttack,
      isSpell,
      isEsHeavy: Number(b.es || 0) > Number(b.life || 0) * 0.45,
      gearSlots: mappedSlots,
      tradeEarlyUniques: [],
    });
  }

  if (!stages.length) return null;
  stages.sort((a, b2) => a.level - b2.level);

  return {
    id,
    name,
    ascendancy: String(b.ascendancy || ""),
    mainSkill: String(b.mainSkill || ""),
    source: "poeengine",
    updatedAt: new Date().toISOString(),
    stages,
  };
}

/**
 * Turn any saved PoB2 character profile into a 1-stage Target Guide so users can also shop
 * toward a streamer's PoB2 share code or their own endgame plan.
 */
export function extractTargetGuideFromBuild(profile, accel) {
  if (!profile || !Array.isArray(profile.equippedSlots) || !profile.equippedSlots.length) return null;
  const slots = [];
  for (const eq of profile.equippedSlots) {
    if (/Flask|Charm|Swap/i.test(eq.slot)) continue;
    const parsed = accel ? accel.parseItem(eq.raw) : null;
    const category = inferTradeCategory(eq.slot, parsed || { base_name: eq.base }) || "";
    slots.push({
      slot: eq.slot,
      name: eq.name || "",
      base: eq.base || "",
      rarity: parsed?.rarity || "RARE",
      category,
      mods: (parsed?.matched_lines || []).map((m) => m.line).slice(0, 8),
      tradeSlug: "",
      tradeSummary: "",
    });
  }
  const stats = profile.stats || {};
  return {
    id: `guide_build_${profile.id}`,
    name: `${profile.name} (Target)`,
    ascendancy: profile.ascendancy || "",
    mainSkill: profile.mainSkill || "",
    source: profile.source || "pob",
    updatedAt: profile.updatedAt || new Date().toISOString(),
    stages: [
      {
        stage: 1,
        level: Number(profile.level || 95),
        label: `Target Build (Lv ${Number(profile.level || 95)})`,
        skill: profile.mainSkill || "",
        isAttack: Number(stats.is_attack ?? 1) !== 0,
        isSpell: Number(stats.is_spell ?? 0) !== 0,
        isEsHeavy: Number(stats.energy_shield || 0) > Number(stats.life || 0) * 0.45,
        gearSlots: slots,
        tradeEarlyUniques: [],
      },
    ],
  };
}

/**
 * Pick the guide stage best matching the player's current character level.
 * Returns the first stage with `stage.level >= charLevel`, or the final stage if higher.
 */
export function selectGuideStageForLevel(guide, charLevel = 95, explicitStageIdx = null) {
  const stages = Array.isArray(guide?.stages) ? guide.stages : [];
  if (!stages.length) return null;
  if (explicitStageIdx !== null && explicitStageIdx !== undefined && explicitStageIdx >= 0 && explicitStageIdx < stages.length) {
    return { stage: stages[explicitStageIdx], index: explicitStageIdx };
  }
  const lvl = Number(charLevel || 95);
  const idx = stages.findIndex((s) => Number(s.level || 0) >= lvl);
  const chosen = idx >= 0 ? idx : stages.length - 1;
  return { stage: stages[chosen], index: chosen };
}

/**
 * Check how well a listed trade item fits the active Target Guide stage.
 */
export function matchListingToGuide(evalRes, candParsed, guideStage) {
  if (!guideStage || !candParsed) return null;

  const itemNameNorm = normalizeName(candParsed.name || evalRes?.itemName);
  const candCategory = inferTradeCategory(evalRes?.matchedSlot || "", candParsed) || "";
  const slots = Array.isArray(guideStage.gearSlots) ? guideStage.gearSlots : [];

  // 1. Direct match against a stage Unique or recommended early leveling unique!
  if (candParsed.rarity === "UNIQUE" && itemNameNorm) {
    const stageUniq = slots.find(
      (g) => g.rarity === "UNIQUE" && normalizeName(g.name) === itemNameNorm
    );
    if (stageUniq) {
      return {
        status: "unique_match",
        label: `🎯 Guide Unique (${stageUniq.slot})`,
        detail: `Core unique for ${guideStage.label}.`,
      };
    }
    const earlyUniq = (guideStage.tradeEarlyUniques || []).find(
      (u) => normalizeName(u.name) === itemNameNorm
    );
    if (earlyUniq) {
      return {
        status: "unique_match",
        label: `🎯 Leveling Unique (${earlyUniq.slot})`,
        detail: `Recommended leveling unique for ${guideStage.label}.`,
      };
    }
  }

  // 2. Weapon / Offhand category alignment check
  const isWeaponOrOffhand = candCategory.startsWith("weapon.") || ["armour.shield", "armour.buckler", "armour.quiver", "armour.focus"].includes(candCategory);
  if (isWeaponOrOffhand) {
    const targetW1 = slots.find((g) => g.slot === "Weapon 1");
    const targetW2 = slots.find((g) => g.slot === "Weapon 2");
    const allowedCats = new Set([targetW1?.category, targetW2?.category].filter(Boolean));
    if (allowedCats.size > 0) {
      if (allowedCats.has(candCategory)) {
        return {
          status: "fit",
          label: "🎯 Fits Guide",
          detail: `Matches your target guide's ${guideStage.label} weapon/offhand setup.`,
        };
      }
      const targetNames = [targetW1?.base || targetW1?.category, targetW2?.base || targetW2?.category].filter(Boolean).join(" / ");
      return {
        status: "off_weapon",
        label: "⚠ Off-Guide Type",
        detail: `Your target guide (${guideStage.label}) uses ${targetNames}.`,
      };
    }
  }

  // 3. Defense / Stat profile alignment for armour & jewellery
  const mods = Array.isArray(candParsed.mods) ? candParsed.mods : [];
  const hasLife = mods.some((m) => m.stat === "Life" && m.value >= 25);
  const hasEs = Boolean(candParsed.armour_data?.energy_shield > 30) || mods.some((m) => m.stat === "EnergyShield" && m.value >= 20);
  const hasRes = mods.some((m) => /Resist/.test(m.stat || "") && m.value >= 12);
  const hasSpellMod = mods.some((m) => /Spell|Cast/.test(m.stat || "")) || (candParsed.matched_lines || []).some((l) => /spell|cast speed/i.test(l.line));
  const hasAtkMod = (candParsed.matched_lines || []).some((l) => /to attacks|attack speed|physical damage/i.test(l.line));

  const defenseMatch = guideStage.isEsHeavy ? hasEs : hasLife;
  const offenseMatch = guideStage.isSpell ? hasSpellMod : hasAtkMod;

  if ((defenseMatch && hasRes) || (defenseMatch && offenseMatch)) {
    return {
      status: "fit",
      label: "🎯 Fits Guide",
      detail: `Aligns with ${guideStage.label} (${guideStage.isEsHeavy ? "ES" : "Life"} · ${guideStage.isSpell ? "Spell" : "Attack"}).`,
    };
  }

  return null;
}
