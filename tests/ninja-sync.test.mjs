import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import {deflateSync} from "node:zlib";

const source = name => readFileSync(new URL("../extension/src/" + name + ".js", import.meta.url), "utf8");
const xml = '<PathOfBuilding2><Build level="19" className="Warrior"/><Tree/></PathOfBuilding2>';
const code = deflateSync(xml).toString("base64url");
const path = "/poe2/profile/example/league/character/Fixture";

function fixture(labels) {
  const document = new EventTarget();
  const controls = labels.map(textContent => Object.assign(new EventTarget(), {
    textContent, matches: () => true, querySelector: () => null, getAttribute: () => null,
    getBoundingClientRect: () => ({width:100,height:32}),
    click() { throw new Error("unexpected click"); },
  }));
  Object.assign(document, {
    body:null,documentElement:{innerHTML:""}, getElementById:()=>null,
    querySelectorAll: selector => selector.includes("button") ? controls : [],
  });
  let trigger;
  const imports=[], writes=[];
  const location={pathname:path,href:"https://poe.ninja"+path};
  const clipboard={writeText:async value=>writes.push(value)};
  const context = {
    navigator:{clipboard},document,location,window:{location,getComputedStyle:()=>({opacity:"1"})},
    chrome:{runtime:{id:"test",onMessage:{addListener:fn=>trigger=fn},
      sendMessage:async msg=>{imports.push(msg);return {ok:true,build:{name:"Fixture",level:19}};}}},
    CustomEvent, Blob, Uint8Array, atob, DecompressionStream, TextDecoder,
    DOMParser:class { parseFromString(value) {
      assert.equal(value,xml);
      return {documentElement:{nodeName:"PathOfBuilding2",ownerDocument:{},querySelectorAll:()=>[{getAttribute:()=>"19"}]}};
    }},
    MutationObserver:class {observe(){}},
    setTimeout:(fn,delay)=>delay===200 ? setTimeout(fn,0) : 0, clearTimeout,
  };
  // Node's EventTarget has no DOM bubbling. Forward only the request to the page world.
  const on=document.addEventListener.bind(document);
  document.addEventListener=(type,fn,...args)=>{
    if(type==="pe-request-pob") controls.forEach(button=>button.addEventListener(type,fn));
    else on(type,fn,...args);
  };
  for (const name of ["ninja-export","content-poeninja"]) runInNewContext(source(name),context);
  const sync=()=>new Promise(resolve=>trigger({type:"PE_NINJA_TRIGGER_SYNC"},{},resolve));
  return {sync,controls,imports,writes,clipboard,location};
}

test("missing export on a profile is distinct from a login prompt",async()=>{
  const missing=fixture(["Refresh cooldown48s"]);
  const result=await missing.sync();
  assert.equal(result.ok,false);
  assert.ok(!result.needsLogin && result.revealTab);
  assert.match(result.error,/export unavailable/);
  assert.equal(missing.imports.length,0);
  assert.equal((await fixture(["Log in"]).sync()).needsLogin,true);
});

test("cooldown and Copy PoB code sync the linked profile once and restore clipboard behavior",async()=>{
  const f=fixture(["Refresh cooldown 48s","Copy PoB code","Log in"]);
  const original=f.clipboard.writeText;
  f.controls[1].click=()=>f.clipboard.writeText(code);
  const result=await f.sync();
  assert.ok(result.ok && result.onCooldown);
  assert.equal(f.imports.length,1);
  assert.equal(f.imports[0].input,code);
  assert.equal(f.imports[0].sourceUrl,"https://poe.ninja"+path);
  assert.equal(f.clipboard.writeText,original);
  assert.deepEqual(f.writes,[]);
});

test("invalid exports and character navigation cannot overwrite a linked profile",async()=>{
  for (const change of [true,false]) {
    const f=fixture(["Copy PoB code"]);
    f.controls[0].click=()=>{
      f.clipboard.writeText(change ? code : "x".repeat(90));
      if(change) f.location.pathname += "Other";
    };
    const result=await f.sync();
    assert.ok(!result.ok && !result.needsLogin);
    assert.equal(f.imports.length,0);
  }
});
