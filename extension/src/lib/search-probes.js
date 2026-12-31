import { STAT_IDS } from "./trade-search.js";
import { SEVERE_RES_LOSS, weightedGain } from "./item-analyzer.js";

// Probe sizes are representative rolls, not stat weights. PoB measures the
// marginal gain in this slot, including local modifiers and skill interactions.
export function slotProbes(category) {
  const probes = [];
  function add(stat, units, line, equipment) {
    const id = STAT_IDS[stat] || (typeof stat === "number"
      ? "explicit.stat_" + stat : "pseudo.pseudo_total_" + stat);
    probes.push({id, units, line, equipment});
  }
  const weapon = category.startsWith("weapon.");
  const armour = category.startsWith("armour.") && category !== "armour.quiver";
  const offhand = ["armour.focus","armour.shield","armour.quiver","armour.buckler"].includes(category);
  const jewellery = category.startsWith("accessory.");
  const damage = weapon || offhand || category === "accessory.amulet";
  if (!weapon) {
    add("pseudo_life",40,"+40 to maximum Life");
    add("mana",40,"+40 to maximum Mana");
    for (const element of ["Fire","Cold","Lightning","Chaos"]) {
      add(element.toLowerCase()+"_resistance",20,"+20% to "+element+" Resistance");
    }
  }
  for (const attr of ["Strength","Dexterity","Intelligence"]) {
    add(attr.toLowerCase(),15,"+15 to "+attr);
  }
  if (armour) {
    add(809229260,60,"+60 to Armour","ar");
    add(2144192055,60,"+60 to Evasion Rating","ev");
    add(3489782002,30,"+30 to maximum Energy Shield","es");
    add(2866361420,30,"30% increased Armour");
    add(2106365538,30,"30% increased Evasion Rating");
    add(4015621042,30,"30% increased Energy Shield");
    if (offhand) add(4147897060,20,"20% increased Block chance");
  }
  if (jewellery) {
    add("pseudo_es",25,"+25 to maximum Energy Shield");
    add("max_es_pct",20,"20% increased maximum Energy Shield");
  }
  if (weapon) {
    add("flat_phys_local",10,"Adds 8 to 12 Physical Damage","dps");
    add(1037193709,10,"Adds 8 to 12 Cold Damage","dps");
    add(709508406,10,"Adds 8 to 12 Fire Damage","dps");
    add(3336890334,10,"Adds 8 to 12 Lightning Damage","dps");
    add("phys_pct",30,"30% increased Physical Damage");
  }
  if (category === "accessory.ring" || category === "armour.gloves" || category === "armour.quiver") {
    for (const [type,key] of [["Physical","phys"],["Lightning","light"],["Cold","cold"],["Fire","fire"]]) {
      add("flat_"+key+"_attacks",6,"Adds 4 to 8 "+type+" Damage to Attacks");
    }
  }
  if (damage || category === "accessory.ring" || category === "armour.gloves") {
    add("attack_speed",10,"10% increased Attack Speed");
    add("cast_speed",10,"10% increased Cast Speed");
    add("crit_chance",25,"25% increased Critical Hit Chance");
    add("crit_dmg",20,"20% increased Critical Damage Bonus");
    for (const type of ["Fire","Cold","Lightning","Chaos"]) {
      add(type.toLowerCase()+"_damage",25,"25% increased "+type+" Damage");
    }
  }
  if (damage || category === "armour.helmet" || category === "armour.gloves") {
    add("spell_damage",30,"30% increased Spell Damage");
    for (const [type,id] of [["Melee","lvl_melee"],["Projectile","lvl_projectile"],
      ["Spell","lvl_spell"],["Minion","lvl_minion"],["Trap",239953100],["Attack",3035140377]]) {
      add(id,1,"+1 to Level of all "+type+" Skills");
    }
    if (category === "accessory.amulet") add("lvl_all_skills",1,"+1 to Level of all Skills");
  }
  if (damage || jewellery || category === "armour.helmet" || category === "armour.gloves") {
    add(1589917703,25,"Minions deal 25% increased Damage");
  }
  if (weapon || category === "armour.focus") {
    for (const [type,id] of [["Cold",2254480358],["Fire",591105508],["Lightning",1545858329],
      ["Chaos",4226189338],["Physical",1600707273]]) {
      add(id,1,"+1 to Level of all "+type+" Spell Skills");
    }
  }
  return probes;
}

export async function measureSlot(build, slot, mode, probe) {
  const tests = slotProbes(slot.category);
  const {base, probes, empty} = await probe(build.pobCode,slot.slot,tests.map(t=>t.line));
  const key = base.FullDPS > 0 ? "FullDPS" : "CombinedDPS";
  if (!(base.TotalEHP > 0) || !(base[key] >= 0)) throw Error("PoB2 could not calculate this build.");
  const gains = [];
  for (const [i,test] of tests.entries()) {
    const after = probes[i+1];
    if (!(after?.TotalEHP > 0 && after[key] >= 0)) continue;
    const dps = base[key] ? 100*(after[key]/base[key]-1) : 0;
    const ehp = 100*(after.TotalEHP/base.TotalEHP-1);
    const gain = weightedGain(dps,ehp,mode);
    if (Number.isFinite(gain) && gain > 0.001) gains.push({...test,gain,dps,ehp});
  }
  const resistanceMinimums = [];
  for (const element of ["Fire","Cold","Lightning"]) {
    const stat = element+"Resist";
    const limit = Math.min(65,base[stat+"Max"] ?? 75,base[stat]-SEVERE_RES_LOSS+1);
    const min = Math.ceil(limit - (empty?.[stat] + (empty?.[stat+"OverCap"] || 0)));
    if (min > 0) resistanceMinimums.push({id:"pseudo.pseudo_total_"+element.toLowerCase()+"_resistance",min,element});
  }
  return {gains:gains.sort((a,b)=>b.gain-a.gain),resistanceMinimums};
}
