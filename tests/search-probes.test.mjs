import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import {gunzipSync} from "node:zlib";
import {LuaFactory} from "wasmoon";
import {measureSlot, slotProbes} from "../extension/src/lib/search-probes.js";
import {buildUpgradeSearchUrl, decodeTrade2Query, STAT_IDS} from "../extension/src/lib/trade-search.js";
import {instantiateWasmAccel} from "../extension/src/lib/wasm-accel.js";
import {evaluateListingForBuild} from "../extension/src/lib/item-analyzer.js";

const read = file => fs.readFileSync(new URL("../"+file,import.meta.url));
const slot = {slot:"Weapon 2",category:"armour.shield",metrics:{armourAr:76}};
const ring = {slot:"Ring 1",category:"accessory.ring"};
const build = {level:23,pobCode:"fixture"};

test("slot weights follow measured gains, not the class or a skill name", async () => {
  const mock = async (code, name, lines) => {
    assert.equal(code,build.pobCode);
    assert.equal(name,"Ring 1");
    const base = {FullDPS:100,CombinedDPS:100,TotalEHP:100};
    const probes = {};
    for (const [i,line] of lines.entries()) {
      if (line.includes("Life")) probes[i+1] = {...base, TotalEHP:110};
      if (line.includes("Cast Speed")) probes[i+1] = {...base, FullDPS:110};
      if (line.includes("Attack Speed")) probes[i+1] = {...base, CombinedDPS:900};
    }
    return {base,probes};
  };
  const damage = await measureSlot(build,ring,"dps",mock);
  const survival = await measureSlot(build,ring,"hc",mock);
  assert.deepEqual(damage.gains.map(x=>x.id),[STAT_IDS.cast_speed,STAT_IDS.pseudo_life]);
  assert.equal(survival.gains[0].id,STAT_IDS.pseudo_life);
  for (const category of ["weapon.wand","armour.focus","armour.gloves","armour.shield","accessory.ring"]) {
    const probes = slotProbes(category);
    assert.ok(probes.length <= 40);
    assert.equal(new Set(probes.map(p=>p.id)).size,probes.length);
  }
  const opts = {measured:damage,maxPrice:1,priceCurrency:"relative",instantBuyout:true};
  const query = await buildUpgradeSearchUrl(ring,build,opts);
  const decoded = await decodeTrade2Query(query.slug);
  assert.equal(decoded.filters.req_filters.filters.lvl.max,23);
  assert.equal(decoded.filters.trade_filters.filters.price.max,1);
  assert.equal(decoded.status.option,"securable");
  assert.deepEqual(decoded.stats[1].filters.map(f=>f.id),damage.gains.map(g=>g.id));
  const relaxed = await buildUpgradeSearchUrl(ring,build,{...opts,relaxFactor:0.72});
  assert.ok(relaxed.query.stats[1].value.min < decoded.stats[1].value.min);
});

test("only verified, equippable upgrades are visible by default and counted", () => {
  const summary = {classList:{remove(){}}};
  const rows = [];
  let hidden;
  const sandbox = {
    pobRows:{},window:{addEventListener(){}},MutationObserver:class {observe(){}},
    document:{addEventListener(){},getElementById:()=>summary,querySelectorAll:()=>rows,
      documentElement:{classList:{toggle:(key,value)=>{hidden=value;}}}},
  };
  vm.runInNewContext(read("extension/src/content-trade.js").toString().replace(
    "restoreView().then(() => initState(false));",
    "window.api={state,evalCache,syncUpgradeFilter,isUpgrade,updateDrawerSummary};"),sandbox);
  const api = sandbox.window.api;
  api.syncUpgradeFilter();
  assert.equal(hidden,false);
  api.state.activeBuild = build;
  api.syncUpgradeFilter();
  assert.equal(hidden,true);
  const good = {ok:true,matchedSlot:"Ring 2",pobMetric:"CombinedDPS",compositePct:4,dpsPct:6,ehpPct:0};
  assert.ok(api.isUpgrade(good));
  const bad = [{pobMetric:null},{matchedSlot:""},{compositePct:0.5},{compositePct:-3},{dpsPct:-100},
    {buildBreakers:[{code:"gem_req_str"}]},{buildBreakers:[{severity:"high",code:"spirit_loss"}]},
    {combatSim:{simWarnings:[{severity:"high"}]}}];
  for (const change of bad) assert.equal(api.isUpgrade({...good,...change}),false);
  for (const r of [good,...bad.map(b=>({...good,...b}))]) {
    const id = String(rows.length);
    rows.push({dataset:{id}});
    api.evalCache.set(id,r);
  }
  api.updateDrawerSummary();
  assert.match(summary.textContent,/8\/9 checked · 1 upgrade/);
  api.state.settings.upgradesOnly = false;
  api.syncUpgradeFilter();
  assert.equal(hidden,false);
});

function fixture(skill, level) {
  const name = skill === "ShieldWall" ? "Shield Wall" : "Fireball";
  return `<PathOfBuilding2>
<Build className="Ranger" level="${level}" ascendClassName="None" characterLevelAutoMode="false" mainSocketGroup="1" targetVersion="0_1"/>
<Tree activeSpec="1"><Spec ascendClassId="0" classId="2" nodes="" treeVersion="1_0"/></Tree>
<Items activeItemSet="1" weaponSet="1">
<Item id="1">
Rarity: RARE
Stone Gate
Barricade Tower Shield
Quality: 0
Implicits: 1
Grants Skill: Raise Shield
+14 to Armour
+15% to Lightning Resistance
</Item>
<Item id="2">
Rarity: RARE
Dream Eye
Ruby Ring
Implicits: 1
+27% to Fire Resistance
+40 to Strength
+60 to Intelligence
</Item>
<ItemSet id="1" weaponSet="1"><Slot name="Weapon 2" itemId="1"/><Slot name="Ring 1" itemId="2"/></ItemSet>
</Items>
<Skills activeSkillSet="1"><SkillSet id="1">
<Skill enabled="true" mainActiveSkill="1" set1="true" set2="false">
<Gem enabled="true" level="7" quality="0" nameSpec="${name}" gemId="Metadata/Items/Gem/SkillGem${skill}" skillId="${skill}Player" variantId="${skill}"/>
</Skill></SkillSet></Skills>
</PathOfBuilding2>`;
}

// Use the pinned game data when staged. Unit tests above never need the bundle.
const bundle = "dist/pob-lab/lab/pob.gz";
test("PoB2 changes the same slot search for an attack and a spell, then verifies a real swap",
  {skip:!fs.existsSync(new URL("../"+bundle,import.meta.url))},async () => {
  const boot = vm.runInThisContext(read("lab/runtime.js").toString()+"\nboot");
  const run = await boot(new LuaFactory(),JSON.parse(gunzipSync(read(bundle))),read("lab/compare.lua").toString());
  const probe = async (_,slot,probes)=>run({slot,probes});
  const accel = await instantiateWasmAccel(read("extension/wasm/poe2_accel.wasm"));
  const xml = fixture("ShieldWall",23);
  const {base} = run({xml});
  assert.ok(base.CombinedDPS > 0);
  const measured = await measureSlot(build,slot,"balanced",probe);
  const search = await buildUpgradeSearchUrl(slot,build,{measured});
  assert.ok(search.query.filters.equipment_filters.filters.ar.min > 76);
  assert.equal(search.query.filters.type_filters.filters.rarity.option,"nonunique");
  assert.equal(search.query.stats[0].filters.find(f=>f.id.endsWith("lightning_resistance")).value.min,6);
  const ringGains = await measureSlot(build,ring,"balanced",probe);
  const ringSearch = await buildUpgradeSearchUrl(ring,build,{measured:ringGains});
  const group = ringSearch.query.stats[1];
  const fire = group.filters.find(f=>f.id.endsWith("fire_resistance"));
  assert.ok(!fire || fire.value.weight*30 < group.value.min);
  const itemText = "Item Class: Shields\nRarity: Rare\nNew Gate\nBarricade Tower Shield\n--------\nBlock Chance: 26%\nArmour: 120 (augmented)\n--------\nItem Level: 22\n--------\nGrants Skill: Raise Shield (implicit)\n--------\n+58 to Armour\n+15% to Lightning Resistance";
  const pob = run({item:itemText});
  assert.equal(pob.base.CombinedDPS,base.CombinedDPS);
  const result = evaluateListingForBuild(accel,{itemText},build,{pob,includeCombatSim:true});
  assert.ok(result.dpsPct > 0);
  assert.equal(result.combatSim.tierKey,"campaign");
  const caster = {level:90};
  run({xml:fixture("Fireball",caster.level)});
  const magic = await measureSlot(caster,slot,"balanced",probe);
  const spellSearch = await buildUpgradeSearchUrl(slot,caster,{measured:magic});
  assert.equal(spellSearch.query.filters.equipment_filters,undefined);
  assert.ok(spellSearch.query.stats[1].filters.some(f=>f.id===STAT_IDS.spell_damage));
});
