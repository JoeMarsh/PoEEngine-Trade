// Runs in the generated extension, isolated from the page's JS world.
globalThis.pobRows = (() => {
  const backlog = new Map(), current = new Map(), cache = new Map();
  const lanes = [];
  let spareTimer;
  let ticket = 0, generation = 0, buildCode = "", frame;
  function reset() {
    generation++;
    clearTimeout(spareTimer);
    buildCode = "";
    for (const lane of lanes.splice(0)) {
      clearTimeout(lane.timer);
      lane.port.disconnect();
    }
    backlog.clear();
    current.clear();
    cache.clear();
    document.querySelectorAll(".pe-preview").forEach(clear);
  }
  function clear(el) {
    const metrics = el.parentElement?.querySelector(".pe-pill-metrics");
    if (metrics) metrics.style.display = "";
    el.remove();
  }
  function invalidate(id) {
    const job = current.get(id);
    if (job) clear(job.el);
    current.delete(id);
    backlog.delete(id);
  }
  function prune() {
    for (const [id,job] of current) {
      if (!job.row.isConnected || job.row.dataset.id !== id) invalidate(id);
    }
  }
  function render(job, result) {
    const {id, el, row} = job;
    if (current.get(id) !== job || !row.isConnected || row.dataset.id !== id || !row.contains(el)) return;
    if (!result?.changes?.length) {
      el.textContent = "Estimate";
      el.title = result?.error || "Preview unavailable";
      return;
    }
    if (!job.pending) {
      job.pending = true;
      Promise.resolve(job.ready(result)).catch(() => {
        if (current.get(id) === job) el.textContent = "Estimate";
      });
    }
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(pump);
  }
  function pump() {
    frame = null;
    // Never use more than one extra browser worker alongside the native
    // worker. A stale spare must not take visible work after idle eviction.
    const primary = lanes[0];
    const wide = navigator.hardwareConcurrency >= 12;
    const many = backlog.size >= 24 && wide;
    if (backlog.size > 8 && (primary?.browser || (primary?.assist && many)) &&
        !globalThis.pobNative && navigator.hardwareConcurrency >= 4 &&
        (navigator.deviceMemory ?? 4) >= 8) {
      if (lanes.length === 1) openLane(1);
      if (primary.browser && many && lanes.length === 2) openLane(2);
    }
    clearTimeout(spareTimer);
    if (!globalThis.pobNative && lanes.length > 1 && !backlog.size && lanes.every(l=>!l.jobs.size)) {
      spareTimer = setTimeout(()=>{
        for (const spare of lanes.splice(1)) {
          spare.failed = true;
          clearTimeout(spare.timer);
          spare.port.disconnect();
        }
      },10000);
    }
    // Queue at most one extra item per lane to cover IPC without tying
    // up the pool on offscreen rows. Each result carries its own ticket.
    for (let depth=0;depth<2;depth++) for (const lane of lanes) {
      if (!lane.ready || lane.jobs.size > depth || !backlog.size ||
          (depth && (globalThis.pobNative || backlog.size < 3))) continue;
      let next;
      for (const job of backlog.values()) {
        if (!job.row.isConnected || job.row.dataset.id !== job.id) {
          invalidate(job.id);
          continue;
        }
        next ||= job;
        const rect = job.row.getBoundingClientRect();
        if (rect.bottom > 0 && rect.top < innerHeight) { next = job; break; }
      }
      if (!next) break;
      backlog.delete(next.id);
      if (cache.has(next.key)) {
        render(next,cache.get(next.key));
        schedule();
        continue;
      }
      const id = ++ticket;
      lane.jobs.set(id, next);
      if (lane.jobs.size === 1) lane.timer = setTimeout(lane.fail, 60000);
      lane.port.postMessage({...next.query,ticket:id});
    }
  }
  function start(code) {
    reset();
    buildCode = code;
    if (!code) return;
    openLane(0);
    if (globalThis.pobNative) openLane(1);
  }
  function openLane(i) {
      const epoch = generation;
      const port = chrome.runtime.connect({name:"pob-preview-"+i});
      const lane = {port,jobs:new Map()};
      lanes.push(lane);
      lane.fail = () => {
        if (epoch !== generation || lane.failed) return;
        lane.failed = true;
        lane.ready = false;
        clearTimeout(lane.timer);
        port.disconnect();
        for (const job of lane.jobs.values()) render(job, {error:"Preview stopped"});
        lane.jobs.clear();
        if (lanes.every(x => x.failed)) {
          for (const job of backlog.values()) render(job, {error:"Preview unavailable"});
          backlog.clear();
        }
      };
      lane.timer = setTimeout(lane.fail, 60000);
      port.onDisconnect.addListener(lane.fail);
      port.onMessage.addListener(result => {
        if (epoch !== generation || lane.failed) return;
        if (result?.startingPair) {
          lane.assist = true;
          return pump();
        }
        if (result?.startingBrowser) {
          lane.browser = true;
          return pump();
        }
        clearTimeout(lane.timer);
        if (!lane.ready) {
          if (!result.base) return lane.fail();
          lane.ready = true;
          lane.browser = !result.shared;
          lane.assist = result.shared && result.assist;
        } else if (lane.jobs.size) {
          const id = result.ticket ?? (lane.jobs.size===1 ? lane.jobs.keys().next().value : null);
          const job = lane.jobs.get(id);
          if (!job) return lane.fail();
          lane.jobs.delete(id);
          if (lane.jobs.size) lane.timer = setTimeout(lane.fail,60000);
          delete result.ticket;
          if (current.get(job.id) === job) {
            if (result.changes) {
              if (cache.size >= 256) cache.delete(cache.keys().next().value);
              cache.set(job.key,result);
            }
            render(job,result);
          }
          if (result.reset) return lane.fail();
        }
        pump();
      });
      port.postMessage({code:buildCode});
  }
  function attach(row, res, source, slot, ready) {
    const id = row.dataset.id;
    const strip = row.querySelector(".pe-strip-row");
    if (!strip) return;
    const el = document.createElement("span");
    el.className = "pe-pill pe-pill-exact pe-preview";
    const metrics = strip.querySelector(".pe-pill-metrics");
    metrics.before(el);
    if (res.pobMetric) {
      current.delete(id);
      el.textContent = "PoB2 " + (res.pobMetric === "FullDPS" ? "Full" : "Main");
      const trial = res.combatSim ? res.combatSim.tierLabel+" combat trials"
        : res.simUnavailable ? "Combat trials unavailable" : "Combat trials off";
      el.title = res.matchedSlot+" · "+res.pobMetric+" / EHP · "+trial;
      return;
    }
    metrics.title = "Rust estimate";
    if (buildCode && lanes.length && lanes.every(l => l.failed)) {
      lanes.length = 0;
      openLane(0);
    }
    if (!buildCode || !source?.item?.extended?.text || source.item.extended.text.length > 48000 || !res.itemText || res.itemText.length > 32768
        || !lanes.some(l => !l.failed)) {
      el.textContent = "Estimate";
      el.title = "Need Preview, a full build and a complete item copy";
      return;
    }
    let item;
    try {
      const bytes = Uint8Array.from(atob(source.item.extended.text.replace(/-/g,"+").replace(/_/g,"/")), c=>c.charCodeAt(0));
      item = new TextDecoder("utf-8", {fatal:true}).decode(bytes);
      if (item.length > 32768 || !item.includes("Rarity: ")) throw Error();
    } catch {
      el.textContent = "Estimate";
      return;
    }
    const query = {item};
    if (slot) query.slot = slot;
    const key = JSON.stringify(query);
    const old = current.get(id);
    const job = old?.key === key ? old : {id, key, query};
    // If a sort or rerender replaces the row while a cached result is being
    // scored, the old callback belongs to the old DOM. Rebind the result.
    if (job.el !== el) job.pending = false;
    Object.assign(job,{el,row,ready});
    current.set(id, job);
    if (cache.has(key)) return render(job,cache.get(key));
    el.textContent = "Estimate · checking";
    if (!lanes.some(l => [...l.jobs.values()].includes(job))) backlog.set(id,job);
    schedule();
  }
  return {start, reset, invalidate, attach, prune};
})();
