import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

test("offscreen lanes cannot use another tab's export, and recover after idle and timeout", () => {
  let receive;
  const workers = [], timers = new Map(), replies=[];
  class Worker {
    constructor(){ workers.push(this); }
    postMessage({id,xml,query}) {
      if (xml) this.active = xml;
      if (!query.hang) this.onmessage({data:{id,result:{xml:this.active,transferred:!!xml}}});
    }
    terminate(){ this.dead=true; }
  }
  const context = {
    Worker,
    setTimeout(fn,ms){timers.set(fn,ms);return fn;},
    clearTimeout(id){timers.delete(id);},
    chrome:{runtime:{onMessage:{addListener:fn=>receive=fn}}}
  };
  vm.runInNewContext(fs.readFileSync(new URL("../lab/pool.js",import.meta.url),"utf8"),context);
  function send(key,xml,previewRequest={},lane=0) {
    receive({key,xml,lane,previewRequest},{},r=>replies.push(r));
    return replies.at(-1);
  }
  function elapse(ms){
    for(const [fn,time] of Array.from(timers)) if(time===ms){timers.delete(fn);fn();}
  }
  assert.equal(send("a","first").xml,"first");
  assert.equal(send("b","second").xml,"second");
  assert.equal(send("a").needBuild,true);
  assert.equal(send("b").xml,"second");
  assert.equal(replies.at(-1).transferred,false);
  assert.equal(send("c","spare",{},1).xml,"spare");
  elapse(12000);
  assert.equal(workers[1].dead,true);
  assert.equal(send("b").xml,"second");
  elapse(45000);
  assert.equal(workers[0].dead,true);
  assert.equal(send("b").needBuild,true);
  send("b","second",{hang:true});
  elapse(55000);
  assert.equal(replies.at(-1).reset,true);
  assert.equal(workers[2].dead,true);
  assert.equal(send("a","first").xml,"first");
});

test("a lost Overlay connection falls back to the same build and skips repeated XML", async () => {
  const calls=[];
  const script=fs.readFileSync(new URL("../lab/controller.js",import.meta.url),"utf8").replace(/^import .*$/m,"");
  const ctx={
    chrome:{
      storage:{session:{get:async()=>({pobLink:{token:"fixture",port:47821}})}},
      offscreen:{hasDocument:async()=>true},
      runtime:{onConnect:{addListener(){}},sendMessage:async message=>{
        calls.push(message);
        return {base:{},changes:[]};
      }}
    },
    decodePobCodeToXml:async()=>"test export",TextEncoder,crypto,AbortSignal,
    fetch:async(_,opts)=>{
      if (JSON.parse(opts.body).item) throw Error("offline");
      return {ok:true,json:async()=>({base:{}})};
    }
  };
  vm.runInNewContext(script,ctx);
  const service=await ctx.backend("build",0);
  assert.equal(service.initial.shared,true);
  await service.run({item:"one"});
  await service.run({item:"two"});
  assert.equal(calls[0].xml,"test export");
  assert.equal(calls[1].xml,undefined);
  assert.equal(calls[0].key,calls[1].key);
});

test("search probes stay local and reuse a worker only for the same export",async()=>{
  const calls=[];
  const script=fs.readFileSync(new URL("../lab/controller.js",import.meta.url),"utf8").replace(/^import .*$/m,"");
  const ctx={
    chrome:{
      storage:{session:{get:async()=>({pobLink:{token:"fixture",port:47821}})}},
      offscreen:{hasDocument:async()=>true},
      runtime:{onConnect:{addListener(){}},sendMessage:async msg=>{
        calls.push(msg);
        return msg.previewRequest.slot==="Weapon 2 Swap" ? {error:"inactive"} : {base:{},probes:{}};
      }},
    },
    decodePobCodeToXml:async code=>code,crypto,
    fetch:()=>assert.fail("search must use the browser"),
  };
  vm.runInNewContext(script,ctx);
  const stats=["+40 to maximum Life"];
  await ctx.probeEquipment("first","Ring 1",stats);
  await ctx.probeEquipment("first","Ring 2",stats);
  await ctx.probeEquipment("second","Boots",stats);
  assert.deepEqual(calls.map(c=>c.xml),["first",undefined,"second"]);
  assert.ok(calls.every(c=>c.lane===3 && c.previewRequest.probes===stats));
  assert.notEqual(calls[0].key,calls[2].key);
  await assert.rejects(ctx.probeEquipment("second","Weapon 2 Swap",stats),/inactive/);
});
