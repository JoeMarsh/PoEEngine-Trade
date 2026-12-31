import {decodePobCodeToXml} from "../src/lib/pob-codec.js";
let opening;
function offscreen() {
  opening ??= (async () => {
    if (!await chrome.offscreen.hasDocument()) await chrome.offscreen.createDocument({
      url:"lab/offscreen.html", reasons:["WORKERS"], justification:"Run local PoB2 comparison worker"
    });
  })().finally(() => opening = null);
  return opening;
}

// Only the trusted service worker reads the session token. Never send a build
// to the Overlay. Its active export must have the same digest on every swap.
async function backend(code, lane, assist) {
  const xml = await decodePobCodeToXml(code);
  if (!xml || xml.length > 4000000) throw Error("Incomplete export");
  const key = crypto.randomUUID();
  let seeded = false;
  const {pobLink} = await chrome.storage.session.get("pobLink");
  if (lane === 0 && pobLink?.token && Number.isInteger(pobLink.port)) {
    const bytes = new TextEncoder().encode(xml.trim().replaceAll("\r\n","\n"));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
    const digest = Array.from(hash,b=>b.toString(16).padStart(2,"0")).join("");
    const revision = "619b4e80d4c8e90079dd3c6d21d6815f825445a8";
    const call = async ({item}) => {
      const r = await fetch("http://127.0.0.1:"+pobLink.port+"/v1/compare", {
        method:"POST", headers:{"Content-Type":"application/json","X-PoEEngine-Token":pobLink.token},
        body:JSON.stringify({digest,item,revision}), credentials:"omit", cache:"no-store", redirect:"error",
        signal:AbortSignal.timeout(10000)
      });
      if (!r.ok) throw Error("Overlay unavailable");
      return r.json();
    };
    try {
      if (pobLink.assist === true) assist?.();
      const initial = await call({});
      if (initial.base) return {initial:{...initial,shared:true,assist:pobLink.assist === true},run:async q=>{
        if (!seeded) {
          try { return await call(q); } catch { /* Continue with the same export locally. */ }
        }
        return local(q);
      }};
    } catch { /* Mismatched build or disconnected. Use this export locally. */ }
  }

  async function local(q) {
    if (!seeded) await offscreen();
    const msg = {previewRequest:q,key,lane};
    let res;
    try {
      res = await chrome.runtime.sendMessage(seeded ? msg : {...msg,xml});
    } catch (error) {
      if (!seeded) throw error;
      await offscreen();
      res = {needBuild:true};
    }
    // A worker can be evicted while idle or used by another tab.
    if (res?.needBuild) res = await chrome.runtime.sendMessage({...msg,xml});
    seeded = Boolean(res?.base);
    if (!res) throw Error("Worker stopped");
    return res;
  }
  return {run:local};
}

// The Overlay protocol accepts real item copies only. Keep search experiments
// in the browser on a separate lane so they cannot evict a listing comparison.
let searchWorker;
globalThis.probeEquipment = async (code, slot, probes) => {
  if (!code) throw Error("Import a complete PoB2 build to search for upgrades.");
  if (searchWorker?.code !== code) searchWorker = {code, service:backend(code,3)};
  const worker = searchWorker;
  try {
    const result = await (await worker.service).run({slot,probes});
    if (!result?.base || !result.probes) throw Error(result?.error || "PoB2 could not test this slot.");
    return result;
  } catch (error) {
    if (worker === searchWorker) searchWorker = null;
    throw error;
  }
};

globalThis.previewSingle = async (code,item) => {
  if (!code || !item || item.length>32768 || chrome.runtime.getManifest().permissions.includes("nativeMessaging")) return;
  const service = await backend(code,0);
  return service.run({item});
};

chrome.runtime.onConnect.addListener(port => {
  if (!/^pob-preview-[0-3]$/.test(port.name) || !port.sender?.tab) return;
  let native, service, closed = false;
  const fail = () => {
    if (closed) return;
    closed = true;
    port.disconnect();
    native?.disconnect();
  };
  port.onDisconnect.addListener(fail);
  port.onMessage.addListener(async q => {
    try {
      if (q.code) {
        if (chrome.runtime.getManifest().permissions.includes("nativeMessaging")) {
          const xml = await decodePobCodeToXml(q.code);
          if (closed || !xml || xml.length > 4000000) return fail();
          native = chrome.runtime.connectNative("com.poeengine.preview");
          native.onMessage.addListener(r => { if (!closed) port.postMessage(r); });
          native.onDisconnect.addListener(fail);
          q = {xml};
        } else {
          service = await backend(q.code,Number(port.name.at(-1)), () => {
            if (!closed) port.postMessage({startingPair:true});
          });
          if (closed) return;
          if (service.initial) return port.postMessage(service.initial);
          port.postMessage({startingBrowser:true});
          q = {};
        }
      }
      if (closed) return;
      if (native) native.postMessage(q);
      else {
        const {ticket,...request} = q;
        const res = await service.run(request);
        if (!closed) port.postMessage({...res,ticket});
      }
    } catch { fail(); }
  });
});
