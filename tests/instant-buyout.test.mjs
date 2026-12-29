import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { buildUpgradeSearchUrl, decodeTrade2Query } from "../extension/src/lib/trade-search.js";

test("the selected availability survives regular, unique, guide and loosened searches", async () => {
  const slot = {slot:"Boots",category:"armour.boots",rarity:"RARE"};
  const unique = {...slot,rarity:"UNIQUE",name:"Example"};
  for (const [item,options] of [[slot,{}], [unique,{}], [slot,{guideStage:{gearSlots:[unique]}}], [slot,{relaxFactor:0.72}]]) {
    const search = async instantBuyout => {
      const {url} = await buildUpgradeSearchUrl(item, {level:30}, {
        ...options, instantBuyout, league:"Standard", maxPrice:3, priceCurrency:"exalted",
      });
      return decodeTrade2Query(url.split("/").at(-1));
    };
    const normal = await search();
    assert.equal(normal.status.option, "available");
    const instant = await search(true);
    assert.deepEqual(instant, {...normal,status:{option:"securable"}});
    assert.deepEqual(await search(false), normal);
  }
});

const script = readFileSync(new URL("../extension/src/content-trade.js", import.meta.url), "utf8");
const instant = {value:"securable",textContent:"Instant Buyout"};
const available = {value:"available",textContent:"Available"};
const key = "pe_instant_buyout_v1";

async function tab(storage, initial = available, pobRows = undefined) {
  const toggle = {checked:false}, events = {};
  const window = {addEventListener() {}};
  const document = {
    getElementById: id => id === "peInstantBuyout" ? toggle : null,
    addEventListener: (type,fn) => events[type] = fn,
    querySelectorAll: () => [initial],
  };
  const chrome = {storage:{
    local:{async get(){return storage;},async set(update){Object.assign(storage,update);}},
    onChanged:{addListener:fn=>events.storage=fn},
  }};
  runInNewContext(script.replace("restoreView().then(() => initState(false));",
    "window.read = () => instantBuyout; window.set = setInstantBuyout; window.ready = restoreView();"), {
    window,document,chrome,pobRows,MutationObserver:class {observe(_, options){ events.observer = options; }},
  });
  await window.ready;
  const select = (choice, isTrusted=true) => events.change({
    type:"change", isTrusted, target:{closest:()=>null,matches:()=>true,
      options:[instant,available],selectedOptions:[choice]},
  });
  return {window,events,toggle,select};
}

test("hybrid rows still observe reused listings and adopt Instant Buyout", async () => {
  const hybrid = await tab({}, instant, {});
  assert.equal(hybrid.window.read(), true);
  assert.deepEqual([...hybrid.events.observer.attributeFilter], ["data-id"]);
  assert.equal(hybrid.events.observer.childList, true);
  assert.equal(hybrid.events.observer.subtree, true);
  assert.equal((await tab({})).events.observer.attributeFilter, undefined);
});

test("explicit Instant Buyout and opt-out persist across tabs and page defaults", async () => {
  const storage = {};
  const a = await tab(storage);
  a.select(instant);
  assert.equal(storage[key],true);
  assert.equal(a.toggle.checked,true);
  a.select(available,false);
  assert.equal(storage[key],true);
  const b = await tab(storage);
  assert.equal(b.window.read(), true);
  b.select(available);
  assert.equal(storage[key],false);
  a.events.storage({[key]:{newValue:false}},"local");
  assert.equal(a.toggle.checked,false);
  assert.equal((await tab(storage,instant)).window.read(),false);
  assert.equal((await tab({},instant)).window.read(),true);
});

test("only the availability dropdown changes the preference", async () => {
  const storage = {};
  const {events,window} = await tab(storage);
  const menu = {querySelectorAll:()=>[available,instant]};
  const target = {closest:s=>s.includes("listbox") ? menu : s.includes("option") ? instant : null};
  events.mousedown({type:"mousedown",button:0,target,isTrusted:true});
  assert.equal(window.read(),true);
  menu.querySelectorAll=()=>[{textContent:"Currency"}];
  events.click({type:"click",target,isTrusted:true});
  assert.equal(storage[key],true);
  window.set(false);
  assert.equal(storage[key],false);
});
