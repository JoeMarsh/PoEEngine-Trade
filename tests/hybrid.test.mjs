import test from "node:test";
import assert from "node:assert/strict";
import {evaluateListingForBuild,computeDealScore} from "../extension/src/lib/item-analyzer.js";

const base = {
  Life:2000,EnergyShield:30,Mana:850,Armour:12,Evasion:8,Spirit:110,SpiritUnreserved:10,
  FireResist:75,ColdResist:75,LightningResist:75,ChaosResist:40,Str:100,Dex:100,Int:100,
  FullDPS:100,CombinedDPS:60,TotalEHP:200,ManaCost:11,Speed:1.75,EffectiveMovementSpeedMod:1.1,
  LifeRegenRecovery:22,EnergyShieldRecharge:33,ManaRegenRecovery:55,
  EffectiveBlockChance:3,EffectiveSpellBlockChance:4,DeflectChance:2,EvadeChance:10,
  PhysicalMaximumHitTaken:2301,FireMaximumHitTaken:1500,ColdMaximumHitTaken:2500,
  LightningMaximumHitTaken:2300,ChaosMaximumHitTaken:1000,sharedMindOverMatter:0
};
const better = {...base,FullDPS:120,TotalEHP:190,Life:2111,ManaCost:27,Speed:2,FireMaximumHitTaken:1612};
const pob = {base,changes:[
  {slot:"Ring 1",after:{...base,FullDPS:190,Dex:41,ReqDex:94}},
  {slot:"Ring 2",after:better},
]};
function run(options={}) {
  const calls=[];
  const accel={
    parseItem(){return {name:"Storm Band",requirements:{},mods:[]};},
    evaluateUpgrade(){throw Error("unexpected estimator");},
    hasCombatSim:true,
    simCombatBatch(rows,cfg){
      calls.push({rows,cfg});
      return {elapsedMs:1,results:rows.map(row=>({simFitness:row.dps,bossKillRate:1}))};
    }
  };
  const profile={level:92,stats:{total_dps:99000},resistances:{fire:75,fireOvercap:100},equippedSlots:[]};
  const itemText="Rarity: Rare\nStorm Band\nGold Ring\n--------\n+40 to maximum Life";
  const listing={id:"ring",itemText,listing:{price:{amount:2,currency:"divine"}}};
  const r=evaluateListingForBuild(accel,listing,profile,{pob,includeCombatSim:true,...options});
  return {r,calls};
}

test("PoB selects the legal slot, drives value, and sends absolute stats to Rust",()=>{
  const {r,calls}=run();
  assert.equal(r.matchedSlot,"Ring 2");
  assert.equal(r.compositePct,11.25);
  assert.equal(r.dealScore,computeDealScore(11.25,2,150));
  assert.equal(r.deltas.life,111);
  assert.deepEqual(calls[0].rows.map(s=>[s.dps,s.life,s.eleMaxHit,s.manaCost,s.speed]),
    [[100,2000,1500,11,1.75],[120,2111,1612,27,2]]);
  assert.equal(r.combatSim.deltas.simFitness,20);
  assert.equal(r._simContext,undefined);
  assert.equal(run({mode:"hc"}).r.compositePct,3.75);
  assert.equal(run({forcedSlot:"Ring 1"}).r.buildBreakers[0].code,"gem_req_dex");
  assert.throws(()=>run({forcedSlot:"Amulet"}),/active slot/);
});

test("Effective caps, changed flags, unsupported simulations and missing metrics",()=>{
  function one(after) {return run({pob:{base,changes:[{slot:"Ring 1",after}]}});}
  const {r,calls}=one({...better,FireResist:52,sharedMindOverMatter:100});
  assert.equal(r.buildBreakers[0].code,"res_fire");
  assert.equal(calls.length,2);
  assert.notEqual(calls[0].cfg.flags,calls[1].cfg.flags);
  assert.equal(calls[0].cfg.seed,calls[1].cfg.seed);
  assert.ok(one({...better,sharedMindOverMatter:20}).r.simUnavailable);
  assert.throws(()=>one({...better,FullDPS:undefined}),/Incomplete/);
  const main=run({pob:{base:{...base,FullDPS:0},changes:[{slot:"Ring 1",after:{...better,CombinedDPS:90}}]}});
  assert.equal(main.r.pobMetric,"CombinedDPS");
  assert.equal(main.r.dpsPct,50);
  assert.equal(run({combatSimTier:"off"}).calls.length,0);
});

test("a non-damaging main skill still gets defensive comparisons",()=>{
  const passive={...base,FullDPS:0,CombinedDPS:0};
  const {r}=run({pob:{base:passive,changes:[{slot:"Ring 1",after:{...passive,TotalEHP:220}}]}});
  assert.equal(r.dpsPct,0);
  assert.equal(r.ehpPct,10);
  assert.equal(r.compositePct,3.5);
});

test("small resistance losses warn without hiding leveling upgrades",()=>{
  const before = {...base, ColdResist:36};
  for (const [cold,severity] of [[35,"medium"],[27,"medium"],[26,"high"]]) {
    const after = {...better, ColdResist:cold};
    const {r}=run({pob:{base:before,changes:[{slot:"Ring 2",after}]}});
    assert.equal(r.buildBreakers.find(w=>w.code==="res_cold").severity,severity);
  }
});
