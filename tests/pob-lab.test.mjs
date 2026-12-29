import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

function harness(hardwareConcurrency=2,deviceMemory=4) {
  const ports=[], frames=[];
  const context={
    document:{querySelectorAll:()=>[],createElement:()=>({remove(){this.removed=true;}})},
    chrome:{runtime:{connect(){
      const p={sent:[],onMessage:{addListener:fn=>p.recv=fn},onDisconnect:{addListener:fn=>p.end=fn},
        disconnect(){},postMessage(q){p.sent.push(q);}};
      ports.push(p);
      return p;
    }}},
    innerHeight:800,navigator:{hardwareConcurrency,deviceMemory},
    setTimeout:()=>1,clearTimeout(){},requestAnimationFrame:fn=>frames.push(fn),
    TextDecoder,atob
  };
  vm.runInNewContext(fs.readFileSync(new URL("../lab/rows.js",import.meta.url),"utf8"),context);
  const api=context.pobRows;
  function row(id, text, top=0, slot="") {
    const metrics={style:{},textContent:"",before(el){el.parentElement=strip; strip.pill=el;}};
    const strip={querySelector:()=>metrics};
    const r={isConnected:true,dataset:{id},querySelector:()=>strip,contains:el=>strip.pill===el,
      getBoundingClientRect:()=>({top,bottom:top+100})};
    api.attach(r,{itemText:text},{item:{extended:{text:btoa(text)}}},slot,result=>{strip.pill.textContent="PoB2 "+result.changes[0].slot;});
    return {r,el:strip.pill};
  }
  const start=(code="A",pair={})=>{
    api.start(code);
    const port=ports.at(-1);
    port.recv({base:{},...pair});
    return port;
  };
  return {ports,api,row,start,flush(){while(frames.length) frames.shift()();}};
}
const item="Rarity: Rare\nStorm Torc\nGold Amulet\n--------\n+70 to maximum Life";
const result={base:{FullDPS:100,TotalEHP:200},changes:[{slot:"Amulet",after:{FullDPS:120,TotalEHP:190}}]};

test("Preview scores visible rows first, caches copies and respects forced slots",()=>{
  const {start,row,flush}=harness();
  const p=start();
  row("off",item+"0",900);
  const visible=row("here",item);
  flush();
  assert.equal(p.sent[1].item,item);
  p.recv(result);
  assert.match(visible.el.textContent,/PoB2 Amulet/);
  assert.equal(p.sent[2].item,item+"0");
  assert.match(row("same",item).el.textContent,/PoB2/);
  p.recv(result);
  row("slot",item,0,"Amulet");
  flush();
  assert.equal(p.sent[3].slot,"Amulet");
});

test("Replacement, detached and recycled rows reject stale replies, as do old profiles",()=>{
  const {api,start,row,flush}=harness();
  const p=start();
  const a=row("same",item);
  flush();
  api.invalidate("same");
  const b=row("same",item+"0");
  p.recv(result);
  assert.doesNotMatch(a.el.textContent,/PoB2/);
  assert.doesNotMatch(b.el.textContent,/PoB2/);
  b.r.dataset.id="different";
  p.recv(result);
  assert.doesNotMatch(b.el.textContent,/PoB2/);
  const c=row("other",item);
  flush();
  c.r.isConnected=false;
  p.recv(result);
  assert.doesNotMatch(c.el.textContent,/PoB2/);
  const d=row("last",item+"1");
  flush();
  const next=start("changed XML");
  p.recv(result);
  assert.doesNotMatch(d.el.textContent,/PoB2/);
  const fresh=row("last",item+"1");
  flush();
  assert.equal(next.sent.length,2);
  next.recv({error:"No compatible active slot"});
  assert.equal(fresh.el.textContent,"Estimate");
  assert.equal(row("broken","No copy").el.textContent,"Estimate");
});

test("a replacement row receives the cached result while the old render is pending",()=>{
  const {start,row,flush}=harness();
  const p=start();
  const first=row("cached",item);
  flush();
  p.recv(result);
  first.r.isConnected=false;
  const replacement=row("cached",item);
  assert.match(replacement.el.textContent,/PoB2 Amulet/);
  assert.equal(p.sent.length,2);
});

test("pipelined responses stay bound to the correct visible listing, even in reverse order",()=>{
  const {start,row,flush}=harness();
  const p=start();
  const off=row("off",item+"0",1000);
  const a=row("one",item+"1"), b=row("two",item+"2");
  row("three",item+"3",1400);
  flush();
  const [first,second]=p.sent.slice(1);
  assert.equal(first.item,item+"1");
  assert.equal(second.item,item+"2");
  assert.notEqual(first.ticket,second.ticket);
  p.recv({...result,ticket:second.ticket,changes:[{slot:"Ring 2"}]});
  assert.match(b.el.textContent,/Ring 2/);
  assert.doesNotMatch(a.el.textContent,/Ring 2/);
  p.recv({...result,ticket:first.ticket,changes:[{slot:"Ring 1"}]});
  assert.match(a.el.textContent,/Ring 1/);
  assert.doesNotMatch(off.el.textContent,/PoB2/);
});

test("only large backlogs on capable machines open extra browser workers",()=>{
  for(const [cpu,mem,n,want] of [[16,8,7,1],[16,4,50,1],[4,8,50,2],[16,8,50,3]]) {
    const {start,ports,row,flush}=harness(cpu,mem);
    start();
    for(let i=0;i<n;i++)row(String(i),item+i);
    flush();
    assert.equal(ports.length,want);
  }
});

test("paired connections use at most one spare and respect memory-only mode",()=>{
  for(const [assist,want] of [[true,2],[false,1]]) {
    const {start,ports,row,flush}=harness(16,8);
    start("code",{shared:true,assist});
    for(let i=0;i<50;i++)row(String(i),item+i);
    flush();
    assert.equal(ports.length,want);
  }
});
