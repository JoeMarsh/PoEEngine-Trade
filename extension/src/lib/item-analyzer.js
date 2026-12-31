// Trade2 listing normalization, build-breaker checks, open-socket/rune craft simulation,
// and Divine-value upgrade ranking powered by poe2_accel.wasm.

import {
  computeWeaponSwapPreview,
  inferCandidateSlots,
  normalizeTradeItemText,
  SIM_FLAGS,
} from "./wasm-accel.js";
import { matchListingToGuide } from "./guide-matcher.js";

const FRAME_TYPE_RARITY = {
  0: "Normal",
  1: "Magic",
  2: "Rare",
  3: "Unique",
  4: "Gem",
  5: "Currency",
  9: "Unique", // Relic / Foil
};

export const DEFAULT_CURRENCY_RATES = Object.freeze({
  divine: 1,
  exalted: 1 / 150,
  chaos: 1 / 45,
  annul: 1 / 30,
  chance: 1 / 120,
  vaal: 1 / 200,
  regal: 1 / 300,
  alch: 1 / 400,
  aug: 1 / 1500,
  transmute: 1 / 2000,
  mirror: 750,
});

const CURRENCY_SHORT_LABEL = {
  divine: "Div",
  exalted: "Ex",
  chaos: "Chaos",
  annul: "Annul",
  chance: "Chance",
  regal: "Regal",
  alch: "Alch",
  vaal: "Vaal",
  aug: "Aug",
  transmute: "Transmute",
  mirror: "Mirror",
};

/**
 * Value-for-money Deal Score used by "Best Deals" sorting.
 * Prefers big cheap upgrades (+40% for 1 Ex beats +45% for 5 Ex) while a small
 * trade-friction floor (~0.5 Ex) prevents tiny +3% 1-Transmute sidegrades from
 * outranking major upgrades.
 */
export function computeDealScore(compositePct, divineValue, exPerDivine = 150) {
  const pct = Number(compositePct || 0);
  const div = Number(divineValue || 0);
  if (!Number.isFinite(pct) || pct <= 0) return null;
  if (!Number.isFinite(div) || div <= 0) return Number(pct.toFixed(2));
  const frictionDiv = 0.5 / Math.max(1, Number(exPerDivine) || 150);
  return Number((Math.pow(pct, 1.6) / (div + frictionDiv)).toFixed(2));
}

const COSMETIC_MOD_RE = /^\d+% increased Light Radius$/i;

const SCORE_MODES = {
  balanced: { dpsWeight: 0.65, ehpWeight: 0.35, playstyle: 1, label: "Balanced" },
  dps: { dpsWeight: 0.85, ehpWeight: 0.15, playstyle: 0, label: "Boss DPS" },
  hc: { dpsWeight: 0.35, ehpWeight: 0.65, playstyle: 2, label: "HC Survival" },
};

const COMBAT_TIER_META = {
  t15: { preset: 0, key: "t15", label: "T15", fullLabel: "T15 Juiced" },
  early: { preset: 1, key: "early", label: "Early Map", fullLabel: "Early Maps (T1-T5)" },
  campaign: { preset: 2, key: "campaign", label: "Campaign", fullLabel: "Campaign (Lv 1-64)" },
  uber: { preset: 3, key: "uber", label: "Uber", fullLabel: "Pinnacle Uber" },
};

const POE2_BASE_MOVE_MPS = 3.8;

export function resolveCombatTier(buildProfile, requestedTier = "auto") {
  const req = String(requestedTier || "auto").toLowerCase();
  if (req === "off") return null;
  if (COMBAT_TIER_META[req]) return COMBAT_TIER_META[req];
  const lvl = Number(buildProfile?.level || 0);
  if (lvl > 0 && lvl < 65) return COMBAT_TIER_META.campaign;
  if (lvl >= 65 && lvl < 80) return COMBAT_TIER_META.early;
  return COMBAT_TIER_META.t15;
}

function exactPhysMaxHit(pool, armour) {
  const p = Math.max(1, Number(pool || 1));
  const a = Math.max(0, Number(armour || 0));
  if (a <= 0) return p;
  const raw = 0.5 * (p + Math.sqrt(p * p + 0.4 * a * p));
  return Math.min(raw, p * 10);
}

/**
 * Extract movement speed, attack/cast speed, mana, life regen, and block stats from a parsed item
 * so the paired combat simulation responds to boots MS, speed-induced OOM, and shield block swaps.
 */
export function extractItemCombatExtras(parsedItem, isAttack = true, isSpell = false) {
  const out = {
    moveSpeedPct: 0,
    speedIncPct: 0,
    manaFlat: 0,
    manaIncPct: 0,
    manaRegenIncPct: 0,
    lifeRegenFlat: 0,
    lifeRegenIncPct: 0,
    blockFlat: 0,
  };
  if (!parsedItem) return out;
  if (parsedItem.armour_data) {
    out.blockFlat += Number(parsedItem.armour_data.block_chance || 0);
    out.moveSpeedPct -= Number(parsedItem.armour_data.movement_penalty || 0);
  }
  const mods = Array.isArray(parsedItem.mods) ? parsedItem.mods : [];
  for (const m of mods) {
    if (!m || m.tag_len > 0) continue;
    const v = Number(m.value || 0);
    if (!Number.isFinite(v) || v === 0) continue;
    const fl = Number(m.flags || 0);
    if (m.stat === "MovementSpeed" && (m.type === "INC" || m.type === "BASE")) {
      out.moveSpeedPct += v;
    } else if (m.stat === "Speed" && m.type === "INC") {
      // flags: 0=all, 1=Attack, 2=Spell, 16=Cast
      const applies =
        fl === 0 ||
        (isAttack && (fl & 1) !== 0) ||
        (isSpell && ((fl & 2) !== 0 || (fl & 16) !== 0));
      if (applies) out.speedIncPct += v;
    } else if (m.stat === "Mana") {
      if (m.type === "BASE") out.manaFlat += v;
      else if (m.type === "INC") out.manaIncPct += v;
    } else if (m.stat === "ManaRegen" || m.stat === "ManaRecoveryRate" || m.stat === "ManaRegenRecovery") {
      if (m.type === "INC") out.manaRegenIncPct += v;
    } else if (m.stat === "LifeRegen") {
      if (m.type === "BASE") out.lifeRegenFlat += v;
      else if (m.type === "INC") out.lifeRegenIncPct += v;
    } else if (m.stat === "BlockChance" && m.type === "BASE") {
      out.blockFlat += v;
    } else if (m.stat === "Int" && m.type === "BASE") {
      // PoE2: +2 maximum Mana per Intelligence
      out.manaFlat += v * 2;
    } else if (m.stat === "AllAttributes" && m.type === "BASE") {
      out.manaFlat += v * 2;
    }
  }
  return out;
}

/**
 * Construct baseline combat-sim row and mitigation scaling anchors from an imported build profile.
 */
export function buildCombatSimBaseline(buildProfile) {
  const s = buildProfile?.stats || {};
  const r = buildProfile?.resistances || {};
  const c = buildProfile?.combat || {};

  const life = Math.max(1, Number(s.life ?? 2500));
  const es = Math.max(0, Number(s.energy_shield ?? 0));
  const mana = Math.max(0, Number(c.mana ?? 500));
  const armour = Math.max(0, Number(s.armour ?? 0));
  const evasion = Math.max(0, Number(s.evasion ?? 0));
  const dps = Math.max(1, Number(s.total_dps ?? 50000));

  const fireCap = Math.max(75, Math.min(90, Number(r.fire ?? s.fire_res ?? 75)));
  const coldCap = Math.max(75, Math.min(90, Number(r.cold ?? s.cold_res ?? 75)));
  const lightCap = Math.max(75, Math.min(90, Number(r.lightning ?? s.lightning_res ?? 75)));
  const chaosCap = Math.max(75, Math.min(90, Number(r.chaos ?? 0)));

  const fireEff = Math.min(fireCap, Number(r.fire ?? s.fire_res ?? 75));
  const coldEff = Math.min(coldCap, Number(r.cold ?? s.cold_res ?? 75));
  const lightEff = Math.min(lightCap, Number(r.lightning ?? s.lightning_res ?? 75));
  const chaosEff = Math.min(chaosCap, Number(r.chaos ?? buildProfile?.rawStats?.chaos_res ?? 0));

  const chaosImmune = Boolean(c.chaosImmune || (life <= 1.5 && es > 100));
  const hasMom = Boolean(c.hasMom && !chaosImmune);
  const bloodMagic = Boolean(c.bloodMagic);
  const hasRealMana = Boolean(c.hasRealMana && !bloodMagic && Number(c.manaCost || 0) > 0 && Number(c.speed || 0) > 0 && mana > 0);

  const pool = Math.max(1, life + es + (hasMom ? mana : 0));
  const worstEle = Math.min(fireEff, coldEff, lightEff);
  const eleResMult = Math.max(0.05, 1 - worstEle / 100);
  const chaosResMult = Math.max(0.05, 1 - chaosEff / 100);

  const baseExactPhys = exactPhysMaxHit(pool, armour);
  const baseExactEle = pool / eleResMult;
  const baseExactChaos = pool / chaosResMult;

  const pobPhysMh = Number(c.physMaxHit || 0);
  const pobEleMh = Math.min(
    Number(c.fireMaxHit || Infinity),
    Number(c.coldMaxHit || Infinity),
    Number(c.lightningMaxHit || Infinity)
  );
  const pobChaosMh = Number(c.chaosMaxHit || 0);

  const physExtraFactor = pobPhysMh > 0 ? Math.max(0.5, Math.min(4.0, pobPhysMh / baseExactPhys)) : 1.0;
  const eleExtraFactor = Number.isFinite(pobEleMh) && pobEleMh > 0 ? Math.max(0.5, Math.min(4.0, pobEleMh / baseExactEle)) : 1.0;
  const chaosExtraFactor = !chaosImmune && pobChaosMh > 0 && pobChaosMh < 1e8 ? Math.max(0.5, Math.min(4.0, pobChaosMh / baseExactChaos)) : 1.0;

  const moveSpeedMod = Number(c.moveSpeedMod || 1.15);
  const moveMps = Math.max(2.0, POE2_BASE_MOVE_MPS * moveSpeedMod);
  const lifeRegen = Math.max(0, Number(c.lifeRegen ?? life * 0.02));
  const esRecharge = Math.max(0, Number(c.esRecharge ?? es * 0.125));
  const manaRegen = Math.max(0, Number(s.mana_regen ?? 35));
  const manaCost = hasRealMana ? Number(c.manaCost) : 0;
  const speed = Math.max(0.25, Number(c.speed ?? 2.0));
  const blockChance = Math.max(0, Math.min(90, Number(c.blockChance ?? 0)));
  const spellBlockChance = Math.max(0, Math.min(90, Number(c.spellBlockChance ?? 0)));
  const evadeChance = c.evadeChance !== null && c.evadeChance !== undefined ? Math.max(0, Math.min(95, Number(c.evadeChance))) : -1;
  const deflectChance = Math.max(0, Math.min(95, Number(c.deflectChance ?? 0)));
  const spiritUnreserved = Number(c.spiritUnreserved ?? s.spirit ?? 0);

  let flags = 0;
  if (chaosImmune) flags |= SIM_FLAGS.CHAOS_IMMUNE;
  if (hasMom) flags |= SIM_FLAGS.MOM;
  if (bloodMagic) flags |= SIM_FLAGS.BLOOD_MAGIC;
  if (hasRealMana) flags |= SIM_FLAGS.REAL_MANA;

  return {
    flags,
    hasRealMana,
    chaosImmune,
    hasMom,
    moveSpeedMod,
    caps: { fire: fireCap, cold: coldCap, lightning: lightCap, chaos: chaosCap },
    overcaps: {
      fire: Number(r.fireOvercap || 0),
      cold: Number(r.coldOvercap || 0),
      lightning: Number(r.lightningOvercap || 0),
      chaos: Number(r.chaosOvercap || 0),
    },
    factors: { phys: physExtraFactor, ele: eleExtraFactor, chaos: chaosExtraFactor },
    row: {
      dps,
      life,
      es,
      mana,
      armour,
      evasion,
      fireRes: fireEff,
      coldRes: coldEff,
      lightningRes: lightEff,
      chaosRes: chaosEff,
      physMaxHit: baseExactPhys * physExtraFactor,
      eleMaxHit: baseExactEle * eleExtraFactor,
      chaosMaxHit: chaosImmune ? 1e9 : baseExactChaos * chaosExtraFactor,
      evadeChance,
      blockChance,
      spellBlockChance,
      deflectChance,
      lifeRegen,
      esRecharge,
      manaRegen,
      manaCost,
      speed,
      moveMps,
      spiritUnreserved,
    },
  };
}

function buildCandidateSimRow(baseCtx, evalItem) {
  const b = baseCtx.row;
  const d = evalItem.deltas || {};
  const ex = evalItem._simContext || {};

  const dps = Math.max(1, b.dps * (1 + Number(evalItem.dpsPct || 0) / 100));
  const life = baseCtx.chaosImmune ? 1 : Math.max(1, b.life + Number(d.life || 0));
  const es = Math.max(0, b.es + Number(d.es || 0));
  const mana = Math.max(0, (b.mana + Number(ex.dManaFlat || 0)) * (1 + Number(ex.dManaIncPct || 0) / 100));
  const armour = Math.max(0, b.armour + Number(d.armour || 0));
  const evasion = Math.max(0, b.evasion + Number(d.evasion || 0));

  const fireRes = Math.max(-60, Math.min(baseCtx.caps.fire, b.fireRes + baseCtx.overcaps.fire + Number(d.fireRes || 0)));
  const coldRes = Math.max(-60, Math.min(baseCtx.caps.cold, b.coldRes + baseCtx.overcaps.cold + Number(d.coldRes || 0)));
  const lightningRes = Math.max(-60, Math.min(baseCtx.caps.lightning, b.lightningRes + baseCtx.overcaps.lightning + Number(d.lightningRes || 0)));
  const chaosRes = baseCtx.chaosImmune
    ? 100
    : Math.max(-60, Math.min(baseCtx.caps.chaos, b.chaosRes + baseCtx.overcaps.chaos + Number(d.chaosRes || 0)));

  const pool = Math.max(1, life + es + (baseCtx.hasMom ? mana : 0));
  const worstEle = Math.min(fireRes, coldRes, lightningRes);
  const eleResMult = Math.max(0.05, 1 - worstEle / 100);
  const chaosResMult = Math.max(0.05, 1 - chaosRes / 100);

  const physMaxHit = exactPhysMaxHit(pool, armour) * baseCtx.factors.phys;
  const eleMaxHit = (pool / eleResMult) * baseCtx.factors.ele;
  const chaosMaxHit = baseCtx.chaosImmune ? 1e9 : (pool / chaosResMult) * baseCtx.factors.chaos;

  // Propagate evasion change cleanly when PoB2 gave an explicit evadeChance
  let evadeChance = b.evadeChance;
  if (evadeChance >= 0 && Math.abs(evasion - b.evasion) > 1) {
    // Let WASM recompute exact PoE2 evade delta from tier accuracy if evasion shifted materially
    evadeChance = -1;
  }

  const blockChance = Math.max(0, Math.min(90, b.blockChance + Number(ex.dBlockFlat || 0)));
  const lifeRegen = Math.max(0, (b.lifeRegen + Number(ex.dLifeRegenFlat || 0)) * (1 + Number(ex.dLifeRegenIncPct || 0) / 100));
  const esRecharge = b.es > 0 ? b.esRecharge * (es / b.es) : es * 0.125;
  const manaRegen = Math.max(0, b.manaRegen + Number(d.manaRegen || 0));

  // Scale attack/cast speed for mana drain checks (respect weapon APS ratio on attack weapons!)
  let speedMult = 1 + Number(ex.dSpeedIncPct || 0) / 100;
  if (Number(ex.weaponApsRatio || 0) > 0) {
    speedMult *= Number(ex.weaponApsRatio);
  }
  const speed = Math.max(0.25, b.speed * Math.max(0.25, speedMult));

  const nextMoveMod = Math.max(0.5, baseCtx.moveSpeedMod + Number(ex.dMoveSpeedPct || 0) / 100);
  const moveMps = Math.max(2.0, POE2_BASE_MOVE_MPS * nextMoveMod);
  const spiritUnreserved = b.spiritUnreserved + Number(d.spirit || 0);

  return {
    dps,
    life,
    es,
    mana,
    armour,
    evasion,
    fireRes,
    coldRes,
    lightningRes,
    chaosRes,
    physMaxHit,
    eleMaxHit,
    chaosMaxHit,
    evadeChance,
    blockChance,
    spellBlockChance: b.spellBlockChance,
    deflectChance: b.deflectChance,
    lifeRegen,
    esRecharge,
    manaRegen,
    manaCost: b.manaCost,
    speed,
    moveMps,
    spiritUnreserved,
  };
}

function round1(n) {
  return Number(Number(n || 0).toFixed(1));
}

function formatSimSnapshot(m) {
  return {
    mapSurvivalPct: round1((m.mapSurvivalRate || 0) * 100),
    mapClearPct: round1((m.mapClearRate || 0) * 100),
    mapsPerHour: round1(m.mapsPerHour || 0),
    bossKillPct: round1((m.bossKillRate || 0) * 100),
    bossDeathlessPct: round1((m.bossDeathlessRate || 0) * 100),
    bossOneShotPct: round1((m.bossOneShotRate || 0) * 100),
    bossTtkSec: round1(m.bossTtk || 0),
    manaUptimePct: round1((m.manaUptime ?? 1) * 100),
    simFitness: round1(m.simFitness || 0),
  };
}

/**
 * Run a single paired Common-Random-Numbers combat simulation batch (`baseline` + all candidates)
 * using `poe2_wasm_sim_combat_batch` and attach `res.combatSim` to each evaluated listing.
 */
// Feed both halves of a comparison from the same PoB calculation. These are
// absolute stats, including capped resistances and recovery after modifiers.
function pobSimContext(s, key) {
  const immune = s.Life <= 1.5 && s.EnergyShield > 100;
  const hasRealMana = s.ManaCost > 0 && s.Mana > 0;
  let flags = immune ? SIM_FLAGS.CHAOS_IMMUNE : 0;
  if (s.sharedMindOverMatter === 100) flags |= SIM_FLAGS.MOM;
  if (hasRealMana) flags |= SIM_FLAGS.REAL_MANA;
  if (!s.Mana) flags |= SIM_FLAGS.BLOOD_MAGIC;
  const row = {
    dps:s[key], life:s.Life, es:s.EnergyShield, mana:s.Mana, armour:s.Armour, evasion:s.Evasion,
    fireRes:s.FireResist, coldRes:s.ColdResist, lightningRes:s.LightningResist, chaosRes:s.ChaosResist,
    physMaxHit:s.PhysicalMaximumHitTaken,
    eleMaxHit:Math.min(s.FireMaximumHitTaken,s.ColdMaximumHitTaken,s.LightningMaximumHitTaken),
    chaosMaxHit:immune ? 1e9 : s.ChaosMaximumHitTaken,
    evadeChance:s.EvadeChance, blockChance:s.EffectiveBlockChance, spellBlockChance:s.EffectiveSpellBlockChance,
    deflectChance:s.DeflectChance, lifeRegen:s.LifeRegenRecovery, esRecharge:s.EnergyShieldRecharge,
    manaRegen:s.ManaRegenRecovery, manaCost:s.ManaCost ?? 0, speed:s.Speed,
    moveMps:POE2_BASE_MOVE_MPS*s.EffectiveMovementSpeedMod, spiritUnreserved:s.SpiritUnreserved,
  };
  // The current WASM ABI has a binary Mind over Matter flag.
  if (!Object.values(row).every(Number.isFinite) || ![0,100].includes(s.sharedMindOverMatter)) return null;
  return {row,flags,hasRealMana};
}

export function attachCombatSimBatch(accel, buildProfile, evalItems, options = {}) {
  const items = (Array.isArray(evalItems) ? evalItems : []).filter((it) => it && it.ok);
  const tier = resolveCombatTier(buildProfile, options.combatSimTier || "auto");
  if (!accel?.hasCombatSim || !tier || !items.length) {
    for (const it of items) delete it._simContext;
    return { ran: false, elapsedMs: 0, tier };
  }

  const modeCfg = SCORE_MODES[options.mode || "balanced"] || SCORE_MODES.balanced;
  if (items.length > 1 && items.some(it=>it.pobMetric)) {
    const parts = items.map(it=>attachCombatSimBatch(accel, buildProfile, [it], options));
    return {ran:parts.some(p=>p.ran), tier, elapsedMs:parts.reduce((s,p)=>s+p.elapsedMs,0)};
  }
  const exact = items[0].pobMetric;
  const pair = items[0]._simContext;
  const baseCtx = exact ? pobSimContext(pair.base,exact) : buildCombatSimBaseline(buildProfile);
  const next = exact && pobSimContext(pair.after,exact);
  if (exact && (!baseCtx || !next)) {
    delete items[0]._simContext;
    items[0].simUnavailable = true;
    return {ran:false, elapsedMs:0, tier};
  }
  const simRows = [baseCtx.row];
  for (const it of items) {
    simRows.push(next ? next.row : buildCandidateSimRow(baseCtx, it));
  }

  const config = {
    bossTrials: Number(options.bossTrials ?? 12),
    mapTrials: Number(options.mapTrials ?? 16),
    tierPreset: tier.preset,
    playstyle: modeCfg.playstyle,
    flags: baseCtx.flags,
    seed: Number(options.seed ?? 2026),
  };
  const split = next && next.flags !== baseCtx.flags;
  const {results, elapsedMs: firstMs} = accel.simCombatBatch(split ? [baseCtx.row] : simRows, config);
  let elapsedMs = firstMs;
  if (split) {
    const other = accel.simCombatBatch([next.row], {...config, flags:next.flags});
    results.push(other.results[0]);
    elapsedMs += other.elapsedMs;
    baseCtx.hasRealMana ||= next.hasRealMana;
  }

  const baseSnap = formatSimSnapshot(results[0]);
  const perItemMs = Number((elapsedMs / Math.max(1, items.length)).toFixed(2));

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const candSnap = formatSimSnapshot(results[i + 1]);
    const dSurv = round1(candSnap.mapSurvivalPct - baseSnap.mapSurvivalPct);
    const dMph = round1(candSnap.mapsPerHour - baseSnap.mapsPerHour);
    const dTtk = round1(candSnap.bossTtkSec - baseSnap.bossTtkSec);
    const dKill = round1(candSnap.bossKillPct - baseSnap.bossKillPct);
    const dOneShot = round1(candSnap.bossOneShotPct - baseSnap.bossOneShotPct);
    const dMana = baseCtx.hasRealMana ? round1(candSnap.manaUptimePct - baseSnap.manaUptimePct) : 0;
    const dFit = round1(candSnap.simFitness - baseSnap.simFitness);

    // A timeout is not a kill. Both sides need a measured time.
    const bossTtkValid = baseSnap.bossKillPct > 0 && candSnap.bossKillPct > 0;

    const simWarnings = [];
    if (baseCtx.hasRealMana && (dMana <= -6 || (candSnap.manaUptimePct < 82 && dMana <= -2))) {
      simWarnings.push({
        severity: candSnap.manaUptimePct < 75 || dMana <= -12 ? "high" : "medium",
        code: "sim_oom",
        label: `OOM (${dMana > 0 ? "+" : ""}${dMana.toFixed(0)}% mana)`,
        detail: `Simulated mana uptime drops from ${baseSnap.manaUptimePct.toFixed(0)}% to ${candSnap.manaUptimePct.toFixed(0)}% under sustained casting/attacking.`,
      });
    }
    if (dSurv <= -5 || dOneShot >= 8) {
      const severe = dSurv <= -10 || dOneShot >= 15;
      simWarnings.push({
        severity: severe ? "high" : "medium",
        code: dSurv <= -5 ? "sim_survival" : "sim_oneshot",
        label: dSurv <= -5
          ? `${tier.label} Surv ${dSurv.toFixed(0)}%`
          : `1-Shot +${dOneShot.toFixed(0)}%`,
        detail: dSurv <= -5
          ? `Simulated ${tier.fullLabel} deathless survival drops from ${baseSnap.mapSurvivalPct.toFixed(0)}% to ${candSnap.mapSurvivalPct.toFixed(0)}%.`
          : `Simulated boss one-shot risk rises from ${baseSnap.bossOneShotPct.toFixed(0)}% to ${candSnap.bossOneShotPct.toFixed(0)}%.`,
      });
    }

    it.combatSim = {
      tierKey: tier.key,
      tierLabel: tier.label,
      tierFullLabel: tier.fullLabel,
      hasRealMana: baseCtx.hasRealMana,
      bossTtkValid,
      baseline: baseSnap,
      candidate: candSnap,
      deltas: {
        mapSurvivalPct: dSurv,
        mapsPerHour: dMph,
        bossTtkSec: dTtk,
        bossKillPct: dKill,
        bossOneShotPct: dOneShot,
        manaUptimePct: dMana,
        simFitness: dFit,
      },
      simWarnings,
      elapsedMs: perItemMs,
    };

    delete it._simContext;
  }

  return { ran: true, elapsedMs, tier };
}

function decodeBase64Utf8(b64) {
  try {
    const clean = String(b64 || "").trim().replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return "";
  }
}

function extractModText(entry) {
  if (entry === null || entry === undefined) return "";
  if (typeof entry === "string") return entry;
  if (typeof entry === "object") {
    if (typeof entry.description === "string") return entry.description;
    if (typeof entry.text === "string") return entry.text;
    if (typeof entry.line === "string") return entry.line;
    if (typeof entry.name === "string") return entry.name;
  }
  return "";
}

function cleanModLine(entry) {
  return extractModText(entry)
    .replace(/\[([^|\]]+)\|([^\]]+)\]/g, "$2")
    .replace(/\[([^\]]+)\]/g, "$1")
    .trim();
}

function normalizeRequirementName(rawName) {
  const low = rawName.toLowerCase();
  if (low === "strength") return "Str";
  if (low === "dexterity") return "Dex";
  if (low === "intelligence") return "Int";
  if (low === "level") return "Level";
  return rawName;
}

function formatApiProp(prop, isRequirement = false) {
  if (!prop || !prop.name) return "";
  let rawName = cleanModLine(prop.name);
  if (isRequirement) rawName = normalizeRequirementName(rawName);
  const vals = Array.isArray(prop.values) ? prop.values : [];
  if (!vals.length) return rawName;
  if (rawName.includes("{0}")) {
    return rawName.replace(/\{(\d+)\}/g, (_, i) => String(vals[Number(i)]?.[0] ?? ""));
  }
  const joined = vals.map((v) => String(v?.[0] ?? "")).filter(Boolean).join(", ");
  return joined ? `${rawName}: ${joined}` : rawName;
}

/**
 * Convert a raw `/api/trade2/fetch/` `item` JSON object into clean PoE2 clipboard text
 * suitable for `poe2_accel.wasm`.
 */
export function tradeApiItemToText(apiItem) {
  if (!apiItem || typeof apiItem !== "object") return "";

  // If GGG included the exact encoded clipboard text, prefer it directly!
  if (apiItem.extended?.text && typeof apiItem.extended.text === "string") {
    const decoded = decodeBase64Utf8(apiItem.extended.text);
    if (decoded && decoded.length > 15) {
      return normalizeTradeItemText(decoded);
    }
  }

  const lines = [];
  const rarity = FRAME_TYPE_RARITY[apiItem.frameType] || (apiItem.rarity ? String(apiItem.rarity) : "Rare");

  // Infer Item Class from PoE2 category/typeLine/baseType when available
  const itemClass = inferItemClassFromApi(apiItem);
  if (itemClass) lines.push(`Item Class: ${itemClass}`);
  lines.push(`Rarity: ${rarity}`);
  if (apiItem.name) lines.push(cleanModLine(apiItem.name));
  if (apiItem.typeLine) lines.push(cleanModLine(apiItem.typeLine));
  else if (apiItem.baseType) lines.push(cleanModLine(apiItem.baseType));

  if (Array.isArray(apiItem.properties) && apiItem.properties.length) {
    lines.push("--------");
    for (const p of apiItem.properties) {
      const formatted = formatApiProp(p);
      if (formatted) lines.push(formatted);
    }
  }

  if (Array.isArray(apiItem.requirements) && apiItem.requirements.length) {
    lines.push("--------");
    lines.push("Requirements:");
    for (const r of apiItem.requirements) {
      const formatted = formatApiProp(r, true);
      if (formatted) lines.push(formatted);
    }
  }

  if (Array.isArray(apiItem.sockets) && apiItem.sockets.length) {
    lines.push("--------");
    lines.push(`Sockets: ${apiItem.sockets.map(() => "S").join(" ")}`);
  }

  if (Number.isFinite(Number(apiItem.ilvl)) && Number(apiItem.ilvl) > 0) {
    lines.push("--------");
    lines.push(`Item Level: ${apiItem.ilvl}`);
  }

  const modSections = [
    [apiItem.enchantMods, "(enchant)"],
    [apiItem.runeMods, "(rune)"],
    [apiItem.implicitMods, "(implicit)"],
    [apiItem.fracturedMods, "(fractured)"],
    [apiItem.explicitMods, ""],
    [apiItem.desecratedMods, "(desecrated)"],
    [apiItem.craftedMods, "(crafted)"],
  ];

  for (const [arr, defaultTag] of modSections) {
    if (!Array.isArray(arr) || !arr.length) continue;
    lines.push("--------");
    for (const m of arr) {
      const cleaned = cleanModLine(m);
      if (!cleaned) continue;
      let tag = defaultTag;
      if (!tag && m && typeof m === "object" && m.flags && typeof m.flags === "object") {
        if (m.flags.fractured) tag = "(fractured)";
        else if (m.flags.desecrated) tag = "(desecrated)";
        else if (m.flags.crafted) tag = "(crafted)";
      }
      lines.push(tag && !cleaned.endsWith(tag) ? `${cleaned} ${tag}` : cleaned);
    }
  }

  if (apiItem.doubleCorrupted) {
    lines.push("--------");
    lines.push("Twice Corrupted");
  } else if (apiItem.corrupted) {
    lines.push("--------");
    lines.push("Corrupted");
  }
  if (apiItem.sanctified) {
    lines.push("--------");
    lines.push("Sanctified");
  }
  if (apiItem.mirrored || apiItem.duplicated) {
    lines.push("--------");
    lines.push("Mirrored");
  }

  return normalizeTradeItemText(lines.join("\n"));
}

function inferItemClassFromApi(apiItem) {
  // First property on PoE2 Trade items is often the weapon/item class with empty values
  const firstProp = Array.isArray(apiItem.properties) ? apiItem.properties[0] : null;
  if (firstProp && (!firstProp.values || !firstProp.values.length) && firstProp.name) {
    const clean = cleanModLine(firstProp.name);
    if (clean.length < 32 && !/:/g.test(clean)) return clean;
  }

  const base = `${apiItem.baseType || ""} ${apiItem.typeLine || ""}`.toLowerCase();
  if (/\bring\b/.test(base)) return "Rings";
  if (/\bamulet\b/.test(base)) return "Amulets";
  if (/\bbelt\b|\bsash\b/.test(base)) return "Belts";
  if (/\bquiver\b/.test(base)) return "Quivers";
  if (/\bfocus\b/.test(base)) return "Foci";
  if (/\bbuckler\b/.test(base)) return "Bucklers";
  if (/\bshield\b/.test(base)) return "Shields";
  if (/\bquarterstaff\b/.test(base)) return "Quarterstaves";
  if (/\bcrossbow\b/.test(base)) return "Crossbows";
  if (/\bbow\b/.test(base)) return "Bows";
  if (/\bwand\b/.test(base)) return "Wands";
  if (/\bsceptre\b/.test(base)) return "Sceptres";
  if (/\bstaff\b/.test(base)) return "Staves";
  if (/\bspear\b/.test(base)) return "Spears";
  if (/\bflail\b/.test(base)) return "Flails";
  if (/\btalisman\b/.test(base)) return "Talismans";
  if (/\btraps?\b|\btrap\s+tools?\b/.test(base)) return "Traps";
  if (/\bboots\b|\bgreaves\b|\bslippers\b|\bsandals\b|\bshoes\b/.test(base)) return "Boots";
  if (/\bgloves\b|\bgauntlets\b|\bmitts\b|\bbracers\b|\bwraps\b/.test(base)) return "Gloves";
  if (/\bhelm\b|\bhelmet\b|\bcrown\b|\bhood\b|\bmask\b|\bcirclet\b|\bcap\b|\btiara\b|\bvisage\b/.test(base)) return "Helmets";
  if (/\barmour\b|\bplate\b|\brobe\b|\bvest\b|\bcoat\b|\bcuirass\b|\bbrigandine\b|\bregalia\b|\bvestments\b|\bdoublet\b|\bmail\b|\bhauberk\b|\bjerkin\b|\bgarb\b|\braiment\b|\btunic\b|\bmantle\b/.test(base)) return "Body Armours";
  return "";
}

/**
 * Normalize a currency price into Divine equivalents using configurable rates.
 */
export function computeDivinePrice(amount, currency, rateOverrides = 150) {
  const num = Number(amount);
  const cur = String(currency || "").trim().toLowerCase();
  if (!Number.isFinite(num) || num <= 0 || !cur) {
    return { amount: 0, currency: cur, label: "", shortCurrency: "", divineValue: 0 };
  }
  const exRate = Math.max(
    1,
    typeof rateOverrides === "object"
      ? Number(rateOverrides?.exPerDivine || 150)
      : Number(rateOverrides || 150)
  );
  const chaosRate = Math.max(
    1,
    typeof rateOverrides === "object" ? Number(rateOverrides?.chaosPerDivine || 45) : 45
  );
  const rates = {
    ...DEFAULT_CURRENCY_RATES,
    exalted: 1 / exRate,
    ex: 1 / exRate,
    chaos: 1 / chaosRate,
    div: 1,
    vaals: DEFAULT_CURRENCY_RATES.vaal,
  };
  const mult = rates[cur] ?? 0;
  const divineValue = mult > 0 ? num * mult : 0;
  const shortCurrency = CURRENCY_SHORT_LABEL[cur] || cur;
  const amtText = Number.isInteger(num) ? String(num) : num.toFixed(1);
  return {
    amount: num,
    currency: cur,
    shortCurrency,
    label: `${amtText} ${shortCurrency}`,
    divineValue,
  };
}

/**
 * Extract structured metadata (price, empty sockets, quality, open prefixes/suffixes, corrupted)
 * from a `/api/trade2/fetch/` entry or DOM fallback metadata.
 */
export function extractListingMeta(entry, rateOverrides = 150) {
  const apiItem = entry?.item || null;
  const priceObj = entry?.listing?.price || entry?.price || null;
  const price = priceObj
    ? computeDivinePrice(priceObj.amount, priceObj.currency, rateOverrides)
    : { amount: 0, currency: "", shortCurrency: "", label: "", divineValue: 0 };

  let socketsTotal = 0;
  let socketsFilled = 0;
  let quality = 0;
  let corrupted = Boolean(apiItem?.corrupted || apiItem?.doubleCorrupted);
  let mirrored = Boolean(apiItem?.mirrored || apiItem?.duplicated);
  let openPrefixes = null;
  let openSuffixes = null;

  if (apiItem) {
    socketsTotal = Array.isArray(apiItem.sockets) ? apiItem.sockets.length : 0;
    const socketedCount = Array.isArray(apiItem.socketedItems) ? apiItem.socketedItems.length : 0;
    const runeLines = Array.isArray(apiItem.runeMods) ? apiItem.runeMods : [];
    // PoE2 collapses two identical Iron/Res runes into one runeMods line (e.g. "36% increased Physical Damage").
    // Prefer exact socketedItems.length when present; also detect merged duplicate rune magnitudes cleanly.
    let inferredRuneSlots = runeLines.length;
    if (socketsTotal >= 2 && runeLines.length === 1 && socketedCount === 0) {
      const firstRune = cleanModLine(runeLines[0]);
      const mPhys = /(\d+)% increased Physical Damage/i.exec(firstRune);
      const mRes = /\+(\d+)% to (?:Fire|Cold|Lightning|Chaos) Resistance/i.exec(firstRune);
      if ((mPhys && Number(mPhys[1]) >= 28) || (mRes && Number(mRes[1]) >= 22)) {
        inferredRuneSlots = Math.min(socketsTotal, 2);
      }
    }
    socketsFilled = Math.max(socketedCount, inferredRuneSlots);

    if (Array.isArray(apiItem.properties)) {
      const qProp = apiItem.properties.find((p) => /^Quality/i.test(String(p?.name || "")));
      if (qProp?.values?.[0]?.[0]) {
        const m = /(\d+)/.exec(String(qProp.values[0][0]));
        if (m) quality = Number(m[1]);
      }
    }

    // Read exact prefix/suffix tiers from PoE2 Trade extended mod metadata if available
    const extExplicit = apiItem.extended?.mods?.explicit;
    const isRare = apiItem.frameType === 2;
    if (isRare && Array.isArray(extExplicit) && extExplicit.length > 0) {
      let prefixes = 0;
      let suffixes = 0;
      for (const m of extExplicit) {
        const tier = String(m?.tier || "").trim().toUpperCase();
        if (tier.startsWith("P")) prefixes++;
        else if (tier.startsWith("S")) suffixes++;
      }
      if (prefixes + suffixes > 0) {
        openPrefixes = Math.max(0, 3 - prefixes);
        openSuffixes = Math.max(0, 3 - suffixes);
      }
    }
  }

  return {
    price,
    socketsTotal,
    socketsFilled,
    emptySockets: Math.max(0, socketsTotal - socketsFilled),
    quality,
    corrupted,
    mirrored,
    openPrefixes,
    openSuffixes,
  };
}

function sumAttributeMod(parsedItem, statName) {
  if (!parsedItem || !Array.isArray(parsedItem.mods)) return 0;
  let total = 0;
  for (const m of parsedItem.mods) {
    if (m.type !== "BASE") continue;
    if (m.stat === statName || m.stat === "AllAttributes") {
      total += Number(m.value || 0);
    }
  }
  return total;
}

/**
 * Detect build-breaking regressions (resistance drops below cap, missing attributes, Spirit loss, level req).
 */
export const SEVERE_RES_LOSS = 10;

export function detectBuildBreakers(evalRes, oldParsed, candParsed, buildProfile, pair) {
  const warnings = [];
  const res = buildProfile?.resistances || {
    fire: buildProfile?.stats?.fire_res ?? 75,
    cold: buildProfile?.stats?.cold_res ?? 75,
    lightning: buildProfile?.stats?.lightning_res ?? 75,
    chaos: buildProfile?.rawStats?.chaos_res ?? 0,
    fireOvercap: 0,
    coldOvercap: 0,
    lightningOvercap: 0,
    chaosOvercap: 0,
  };

  const eleChecks = [
    ["Fire", Number(evalRes?.d_fire_res || 0), res.fire, res.fireOvercap || 0],
    ["Cold", Number(evalRes?.d_cold_res || 0), res.cold, res.coldOvercap || 0],
    ["Lightning", Number(evalRes?.d_lightning_res || 0), res.lightning, res.lightningOvercap || 0],
  ];

  for (const [elem, delta, curRes, overcap] of eleChecks) {
    if (delta < 0) {
      const effectiveTotal = pair?.after[elem+"Resist"] ?? curRes + overcap + delta;
      const cap = pair?.after[elem+"ResistMax"] ?? 75;
      if (effectiveTotal < cap) {
        warnings.push({
          severity: effectiveTotal < 65 && delta <= -SEVERE_RES_LOSS ? "high" : "medium",
          code: `res_${elem.toLowerCase()}`,
          label: `${elem} Res → ${Math.round(effectiveTotal)}%`,
          detail: `Loses ${Math.abs(Math.round(delta))}% ${elem} Resistance (drops below ${cap}% cap).`,
        });
      }
    }
  }

  const dChaos = Number(evalRes?.d_chaos_res || 0);
  if (dChaos <= -15) {
    const nextChaos = Math.round(pair?.after.ChaosResist ?? (res.chaos || 0) + (res.chaosOvercap || 0) + dChaos);
    warnings.push({
      severity: nextChaos < 25 ? "medium" : "low",
      code: "res_chaos",
      label: `Chaos Res ${Math.round(dChaos)}%`,
      detail: `Drops Chaos Resistance by ${Math.abs(Math.round(dChaos))}% (to ~${nextChaos}%).`,
    });
  }

  const dSpirit = Number(evalRes?.d_spirit || 0);
  if (dSpirit < 0 && (!pair || pair.after.SpiritUnreserved < 0)) {
    warnings.push({
      severity: "high",
      code: "spirit_loss",
      label: `Spirit ${Math.round(dSpirit)}`,
      detail: `Loses ${Math.abs(Math.round(dSpirit))} Spirit — may disable active Spirit gems/buffs.`,
    });
  }

  // Attribute requirement & lost attribute checks
  const attrs = buildProfile?.attributes || {};
  const req = candParsed?.requirements || {};
  const attrList = [
    ["Str", "Str", Number(req.str || 0), attrs.str, attrs.reqStr],
    ["Dex", "Dex", Number(req.dex || 0), attrs.dex, attrs.reqDex],
    ["Int", "Int", Number(req.int || 0), attrs.int, attrs.reqInt],
  ];

  for (const [label, statKey, itemReq, current, required] of attrList) {
    const curVal = pair?.base[label] ?? current;
    const buildReq = pair ? pair.after["Req"+label] : required;
    const oldAttr = sumAttributeMod(oldParsed, statKey);
    const newAttr = sumAttributeMod(candParsed, statKey);
    const delta = pair ? pair.after[label] - curVal : newAttr - oldAttr;

    if (curVal !== null && curVal !== undefined && Number.isFinite(curVal)) {
      const nextVal = curVal + delta;
      if (itemReq > 0 && nextVal < itemReq) {
        warnings.push({
          severity: "high",
          code: `req_${label.toLowerCase()}`,
          label: `Needs ${itemReq} ${label} (have ${Math.round(nextVal)})`,
          detail: `Cannot equip without +${Math.ceil(itemReq - nextVal)} more ${label}.`,
        });
      } else if ((pair || delta < 0) && buildReq && nextVal < buildReq) {
        warnings.push({
          severity: "high",
          code: `gem_req_${label.toLowerCase()}`,
          label: `${Math.round(delta)} ${label} (below build req ${buildReq})`,
          detail: `Losing ${Math.abs(Math.round(delta))} ${label} drops you below your build's ${buildReq} ${label} requirement.`,
        });
      }
    }
  }

  const charLvl = Number(buildProfile?.level || 0);
  if (charLvl > 0 && Number(req.level || 0) > charLvl) {
    warnings.push({
      severity: "high",
      code: "req_level",
      label: `Req Lv ${req.level} (> Lv ${charLvl})`,
      detail: `Requires character level ${req.level} (your character is level ${charLvl}).`,
    });
  }

  return warnings;
}

/**
 * Explain cleanly why an item needs exact PoB2 verification when `needs_oracle` or `has_unrecognized` is set.
 */
export function explainExactCheckReasons(evalRes, candParsed) {
  const reasons = [];
  const unrec = Array.isArray(evalRes?.unrecognized_lines)
    ? evalRes.unrecognized_lines
    : (Array.isArray(candParsed?.unrecognized_lines) ? candParsed.unrecognized_lines : []);
  if (evalRes?.has_unrecognized || unrec.length) {
    reasons.push(`${unrec.length || 1} unrecognized mod${unrec.length === 1 ? "" : "s"} excluded from fast estimate`);
  }
  const lines = (candParsed?.matched_lines || []).map((m) => String(m.line || "").toLowerCase());
  if (lines.some((l) => /level of all .* skills/.test(l))) {
    reasons.push("+Skill Levels (needs full PoB2 gem scaling)");
  }
  if (lines.some((l) => /adds \d+ to \d+ .* damage to attacks/.test(l)) && !candParsed?.weapon_data) {
    reasons.push("Flat added attack damage (depends on base skill weapon scaling)");
  }
  if (lines.some((l) => /converted to|gain .* as extra/.test(l))) {
    reasons.push("Damage conversion / gain-as-extra scaling");
  }
  if (candParsed?.rarity === "UNIQUE" && evalRes?.needs_oracle && !reasons.length) {
    reasons.push("Unique modifier interaction");
  }
  if (!reasons.length && evalRes?.needs_oracle) {
    reasons.push("Complex modifier interaction — verify in full PoB2");
  }
  return reasons;
}

export function weightedGain(netDpsPct, netEhpPct, mode = "balanced") {
  const cfg = SCORE_MODES[mode] || SCORE_MODES.balanced;
  return netDpsPct * cfg.dpsWeight + netEhpPct * cfg.ehpWeight;
}

function computeCompositeScore(netDpsPct, netEhpPct, mode) {
  return Number(weightedGain(netDpsPct,netEhpPct,mode).toFixed(2));
}

function buildCraftedVariantText(baseText, candParsed, meta, buildProfile) {
  const notes = [];
  let text = String(baseText || "");
  const isWeapon = Boolean(candParsed?.weapon_data);
  const isArmour = Boolean(candParsed?.armour_data);
  const emptySockets = meta.socketsTotal > 0
    ? Math.max(0, meta.emptySockets || 0)
    : Math.max(0, Number(candParsed?.sockets || 0) - (candParsed?.runes?.length || 0));
  const curQuality = Math.max(meta.quality || 0, Number(candParsed?.quality || 0));

  if ((isWeapon || isArmour) && curQuality < 20) {
    if (/^Quality:/im.test(text)) {
      text = text.replace(/^Quality:.*$/im, "Quality: +20% (augmented)");
    } else {
      text = text.replace(/^(Rarity:[^\n]*\n[^\n]*(?:\n[^\n]*)?)/i, "$1\n--------\nQuality: +20% (augmented)");
    }
    notes.push("20% Quality");
  }

  if (emptySockets > 0) {
    const addedLines = [];
    if (isWeapon) {
      const wd = candParsed.weapon_data;
      const isPhysHeavy = Number(wd.phys_dps || 0) >= Number(wd.ele_dps || 0) * 0.65;
      if (isPhysHeavy) {
        for (let i = 0; i < emptySockets; i++) {
          addedLines.push("18% increased Physical Damage (rune)");
        }
        notes.push(`${emptySockets}× Greater Iron Rune`);
      } else {
        for (let i = 0; i < emptySockets; i++) {
          addedLines.push("Adds 1 to 20 Lightning Damage (rune)");
        }
        notes.push(`${emptySockets}× Storm Rune`);
      }
    } else if (isArmour) {
      const res = buildProfile?.resistances || {};
      const lowestEle = [
        ["Fire", (res.fire ?? 75) + (res.fireOvercap ?? 0)],
        ["Cold", (res.cold ?? 75) + (res.coldOvercap ?? 0)],
        ["Lightning", (res.lightning ?? 75) + (res.lightningOvercap ?? 0)],
      ].sort((a, b) => a[1] - b[1])[0];

      if (lowestEle && lowestEle[1] < 85) {
        for (let i = 0; i < emptySockets; i++) {
          addedLines.push(`+12% to ${lowestEle[0]} Resistance (rune)`);
        }
        notes.push(`${emptySockets}× ${lowestEle[0]} Res Rune`);
      } else {
        for (let i = 0; i < emptySockets; i++) {
          addedLines.push("20% increased Armour, Evasion and Energy Shield (rune)");
        }
        notes.push(`${emptySockets}× Iron Rune`);
      }
    }
    if (addedLines.length) {
      text = `${text}\n--------\n${addedLines.join("\n")}`;
    }
  }

  return { text, notes };
}

/**
 * Evaluate a single trade listing against a user's build profile using `poe2_accel.wasm`.
 */
function pobDeltas({base,after},key) {
  const delta = k => after[k]-base[k];
  const values = {
    // A non-damaging main skill has no percentage DPS baseline. Still
    // compare defences, without inventing a DPS gain or accepting missing data.
    dps_pct_change:base[key] === 0 ? 0 : 100*delta(key)/base[key],
    ehp_pct_change:100*delta("TotalEHP")/base.TotalEHP,
    d_life_flat:delta("Life"), d_es_flat:delta("EnergyShield"), d_evasion_flat:delta("Evasion"),
    d_armour_flat:delta("Armour"), d_mana_regen:delta("ManaRegenRecovery"), d_spirit:delta("Spirit"),
    d_fire_res:delta("FireResist"), d_cold_res:delta("ColdResist"), d_lightning_res:delta("LightningResist"),
    d_chaos_res:delta("ChaosResist"), moveSpeed:100*delta("EffectiveMovementSpeedMod"),
  };
  if (!(base[key]>=0 && base.TotalEHP>0 && after[key]>=0 && after.TotalEHP>=0) ||
      !Object.values(values).every(Number.isFinite)) throw Error("Incomplete comparison");
  return values;
}

export function evaluateListingForBuild(accel, listing, buildProfile, options = {}) {
  const mode = options.mode || "balanced";
  const rateOverrides = {
    exPerDivine: Number(options.exPerDivine || 150),
    chaosPerDivine: Number(options.chaosPerDivine || 45),
  };
  const forcedSlot = options.forcedSlot || "";

  const rawText = listing.itemText
    ? normalizeTradeItemText(listing.itemText)
    : tradeApiItemToText(listing.item);

  if (!rawText) {
    return { ok: false, error: "Could not extract item text." };
  }

  const meta = extractListingMeta(listing, rateOverrides);
  const candParsed = accel.parseItem(rawText);

  const equippedSlots = Array.isArray(buildProfile?.equippedSlots) ? buildProfile.equippedSlots : [];
  let candidateSlots = forcedSlot
    ? equippedSlots.filter((s) => s.slot === forcedSlot).map((s) => s.slot)
    : inferCandidateSlots(candParsed, equippedSlots);

  // Pre-parse equipped items for candidate slots; when both Weapon Set I and Set II are equipped,
  // automatically compare against whichever set matches the candidate's weapon type (e.g. 1H Mace
  // compares against Set II 1H Mace instead of Set I 2H Maul). If both or neither match, prefer Set I.
  const parsedBySlot = new Map();
  for (const sName of candidateSlots) {
    const eq = equippedSlots.find((s) => s.slot === sName);
    if (eq?.raw) parsedBySlot.set(sName, accel.parseItem(eq.raw));
  }

  if (!forcedSlot && candidateSlots.length > 1) {
    const hasSet1 = candidateSlots.some((s) => s === "Weapon 1" || s === "Weapon 2");
    const hasSet2 = candidateSlots.some((s) => s === "Weapon 1 Swap" || s === "Weapon 2 Swap");
    if (hasSet1 && hasSet2) {
      const normType = (p) => String(p?.item_type || p?.item_class || "").trim().toLowerCase();
      const candType = normType(candParsed);
      const exactTypeMatches = candType
        ? candidateSlots.filter((s) => normType(parsedBySlot.get(s)) === candType)
        : [];
      const set1Matches = exactTypeMatches.filter((s) => !s.endsWith("Swap"));
      const set2Matches = exactTypeMatches.filter((s) => s.endsWith("Swap"));
      if (set2Matches.length > 0 && set1Matches.length === 0) {
        candidateSlots = set2Matches;
      } else if (set1Matches.length > 0) {
        candidateSlots = set1Matches;
      } else {
        candidateSlots = candidateSlots.filter((s) => !s.endsWith("Swap"));
      }
    }
  }

  const pob = options.pob;
  const metric = pob && (pob.base.FullDPS > 0 ? "FullDPS" : "CombinedDPS");
  if (pob) {
    candidateSlots = pob.changes.map(c=>c.slot).filter(s=>s && (!forcedSlot || s===forcedSlot));
    if (!candidateSlots.length) throw Error("No matching active slot");
  }
  const slotsToTest = candidateSlots.length ? candidateSlots : [""];
  const baseStats = buildProfile?.stats || {};
  const isAttack = Number(baseStats.is_attack ?? 1) !== 0;

  let bestResult = null;

  for (const slotName of slotsToTest) {
    const equipped = slotName ? equippedSlots.find((s) => s.slot === slotName) : null;
    const oldText = equipped?.raw || "";
    const oldParsed = slotName ? (parsedBySlot.get(slotName) || (oldText ? accel.parseItem(oldText) : null)) : null;

    const pair = pob && {base:pob.base, after:pob.changes.find(c=>c.slot===slotName).after};
    const evalRes = pair ? pobDeltas(pair,metric) : accel.evaluateUpgrade({
      ...baseStats,
      candidate_item: rawText,
      old_item: oldText,
    });

    const weaponPreview = pair ? {active:false} : computeWeaponSwapPreview(evalRes, oldParsed, isAttack);
    const netDpsPct = pair ? evalRes.dps_pct_change : weaponPreview.active
      ? Number(weaponPreview.combinedDpsPct.toFixed(2))
      : Number(Number(evalRes.dps_pct_change || 0).toFixed(2));
    const netEhpPct = pair ? evalRes.ehp_pct_change : Number(Number(evalRes.ehp_pct_change || 0).toFixed(2));
    const compositePct = pair ? weightedGain(netDpsPct,netEhpPct,mode)
      : computeCompositeScore(netDpsPct, netEhpPct, mode);

    const buildBreakers = detectBuildBreakers(evalRes, oldParsed, candParsed, buildProfile, pair);

    // Light penalty for ranking when comparing Ring 1 vs Ring 2 so we prefer the ring that doesn't break caps
    const breakerPenalty = buildBreakers.reduce(
      (acc, w) => acc + (w.severity === "high" ? 3.5 : 1.0),
      0
    );
    const slotRankScore = compositePct - breakerPenalty;

    // A large gain on an unsafe ring swap must not hide a safe upgrade
    // available in the other slot.
    const blocked = Boolean(pair && (netDpsPct <= -100 || netEhpPct <= -100 ||
      buildBreakers.some(w=>w.severity === "high")));
    if (!bestResult || (bestResult.blocked !== blocked ? !blocked : slotRankScore > bestResult._slotRankScore)) {
      bestResult = {
        blocked, pair,
        _slotRankScore: slotRankScore,
        slotName,
        equipped,
        oldText,
        oldParsed,
        evalRes,
        weaponPreview,
        netDpsPct,
        netEhpPct,
        compositePct,
        buildBreakers,
      };
    }
  }

  // Optional craft / socket / quality potential simulation (runs in < 1 ms!)
  let craftPotential = null;
  if (!pob && !meta.corrupted && !meta.mirrored && !candParsed.corrupted && !candParsed.mirrored) {
    const openAffixNotes = [];
    if (meta.openPrefixes > 0) openAffixNotes.push(`${meta.openPrefixes} open prefix${meta.openPrefixes > 1 ? "es" : ""}`);
    if (meta.openSuffixes > 0) openAffixNotes.push(`${meta.openSuffixes} open suffix${meta.openSuffixes > 1 ? "es" : ""}`);

    const crafted = buildCraftedVariantText(rawText, candParsed, meta, buildProfile);
    if (crafted.notes.length > 0) {
      const simEval = accel.evaluateUpgrade({
        ...baseStats,
        candidate_item: crafted.text,
        old_item: bestResult.oldText,
      });
      const simWeapon = computeWeaponSwapPreview(simEval, bestResult.oldParsed, isAttack);
      const simDpsPct = simWeapon.active
        ? Number(simWeapon.combinedDpsPct.toFixed(2))
        : Number(Number(simEval.dps_pct_change || 0).toFixed(2));
      const simEhpPct = Number(Number(simEval.ehp_pct_change || 0).toFixed(2));
      const simComposite = computeCompositeScore(simDpsPct, simEhpPct, mode);
      const gainOverListed = Number((simComposite - bestResult.compositePct).toFixed(2));

      if (gainOverListed >= 0.8 || openAffixNotes.length > 0) {
        craftPotential = {
          compositePct: simComposite,
          dpsPct: simDpsPct,
          ehpPct: simEhpPct,
          gainOverListed,
          notes: [...crafted.notes, ...openAffixNotes],
        };
      }
    } else if (openAffixNotes.length > 0) {
      craftPotential = {
        compositePct: bestResult.compositePct,
        dpsPct: bestResult.netDpsPct,
        ehpPct: bestResult.netEhpPct,
        gainOverListed: 0,
        notes: openAffixNotes,
      };
    }
  }

  const divineValue = meta.price.divineValue;
  const valuePerDivine =
    divineValue > 0 && bestResult.compositePct > 0
      ? Number((bestResult.compositePct / divineValue).toFixed(2))
      : null;
  const dealScore = computeDealScore(
    bestResult.compositePct,
    divineValue,
    Number(options.exPerDivine || 150)
  );

  // Format a readable value chip (e.g. "+14.3% / Ex" for Exalted items, "+12.4% / Div" for Div items)
  let valueLabel = "";
  if (bestResult.compositePct > 0 && meta.price.amount > 0) {
    if (meta.price.currency === "divine" || divineValue >= 0.5) {
      valueLabel = `+${(bestResult.compositePct / divineValue).toFixed(1)}% / Div`;
    } else if (meta.price.shortCurrency) {
      valueLabel = `+${(bestResult.compositePct / meta.price.amount).toFixed(1)}% / ${meta.price.shortCurrency}`;
    }
  }

  const rawUnrec = Array.isArray(bestResult.evalRes.unrecognized_lines) && bestResult.evalRes.unrecognized_lines.length
    ? bestResult.evalRes.unrecognized_lines
    : (Array.isArray(candParsed.unrecognized_lines) ? candParsed.unrecognized_lines : []);
  const meaningfulUnrec = rawUnrec.filter((line) => !COSMETIC_MOD_RE.test(String(line || "").trim()));
  const hasRealUnrec = meaningfulUnrec.length > 0;
  const needsExactPob = !pob && Boolean(bestResult.evalRes.needs_oracle || hasRealUnrec);
  const exactReasons = needsExactPob
    ? explainExactCheckReasons(
        { ...bestResult.evalRes, has_unrecognized: hasRealUnrec, unrecognized_lines: meaningfulUnrec },
        { ...candParsed, unrecognized_lines: meaningfulUnrec }
      )
    : [];

  const guideMatch = options.guideStage
    ? matchListingToGuide(
        { matchedSlot: bestResult.slotName, itemName: candParsed.name || candParsed.base_name },
        candParsed,
        options.guideStage
      )
    : null;

  const isSpell = Number(baseStats.is_spell ?? (isAttack ? 0 : 1)) !== 0;
  const candExtra = extractItemCombatExtras(candParsed, isAttack, isSpell);
  const oldExtra = extractItemCombatExtras(bestResult.oldParsed, isAttack, isSpell);
  const oldAps = Number(bestResult.oldParsed?.weapon_data?.attack_rate || 0);
  const candAps = Number(candParsed?.weapon_data?.attack_rate || 0);
  const weaponApsRatio = bestResult.weaponPreview?.active && oldAps > 0 && candAps > 0
    ? candAps / oldAps
    : 0;

  const resultObj = {
    ok: true,
    id: listing.id || "",
    itemText: rawText,
    itemName: candParsed.name || candParsed.base_name || "Item",
    baseName: candParsed.base_name || "",
    rarity: candParsed.rarity || "RARE",
    matchedSlot: bestResult.slotName,
    oldItemName: bestResult.equipped?.name || "",
    oldItemBase: bestResult.equipped?.base || "",
    dpsPct: bestResult.netDpsPct,
    ehpPct: bestResult.netEhpPct,
    compositePct: bestResult.compositePct,
    valuePerDivine,
    dealScore,
    valueLabel,
    price: meta.price,
    deltas: {
      life: Math.round(Number(bestResult.evalRes.d_life_flat || 0)),
      es: Math.round(Number(bestResult.evalRes.d_es_flat || 0)),
      armour: Math.round(Number(bestResult.evalRes.d_armour_flat || 0)),
      evasion: Math.round(Number(bestResult.evalRes.d_evasion_flat || 0)),
      spirit: Math.round(Number(bestResult.evalRes.d_spirit || 0)),
      manaRegen: Number(Number(bestResult.evalRes.d_mana_regen || 0).toFixed(1)),
      fireRes: Math.round(Number(bestResult.evalRes.d_fire_res || 0)),
      coldRes: Math.round(Number(bestResult.evalRes.d_cold_res || 0)),
      lightningRes: Math.round(Number(bestResult.evalRes.d_lightning_res || 0)),
      chaosRes: Math.round(Number(bestResult.evalRes.d_chaos_res || 0)),
      moveSpeed: Math.round(bestResult.evalRes.moveSpeed ?? candExtra.moveSpeedPct - oldExtra.moveSpeedPct),
    },
    weaponPreview: bestResult.weaponPreview,
    buildBreakers: bestResult.buildBreakers,
    craftPotential,
    guideMatch,
    combatSim: null,
    needsExactPob,
    exactReasons,
    unrecognizedLines: meaningfulUnrec,
    elapsedMs: bestResult.evalRes.elapsedMs,
    ...(pob ? {pobMetric:metric} : {}),
    _simContext: bestResult.pair || {
      dMoveSpeedPct: candExtra.moveSpeedPct - oldExtra.moveSpeedPct,
      dSpeedIncPct: candExtra.speedIncPct - oldExtra.speedIncPct,
      dManaFlat: candExtra.manaFlat - oldExtra.manaFlat,
      dManaIncPct: candExtra.manaIncPct - oldExtra.manaIncPct,
      dLifeRegenFlat: candExtra.lifeRegenFlat - oldExtra.lifeRegenFlat,
      dLifeRegenIncPct: candExtra.lifeRegenIncPct - oldExtra.lifeRegenIncPct,
      dBlockFlat: candExtra.blockFlat - oldExtra.blockFlat,
      weaponApsRatio,
    },
  };

  if (options.includeCombatSim) {
    attachCombatSimBatch(accel, buildProfile, [resultObj], {
      mode,
      combatSimTier: options.combatSimTier || "auto",
      bossTrials: options.bossTrials,
      mapTrials: options.mapTrials,
      seed: options.seed,
    });
  } else if (!options.deferCombatSim) {
    delete resultObj._simContext;
  }

  return resultObj;
}
