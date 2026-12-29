let quickGeneration = 0;
// Toolbar popup controller for PoE Engine Trade Copilot.

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtSignedPct(n) {
  const v = Number(n || 0);
  return `${v > 0 ? "+" : ""}${v.toFixed(1)}%`;
}

async function refreshState() {
  const resp = await chrome.runtime.sendMessage({ type: "GET_STATE" });
  if (!resp?.ok) {
    $("wasmMeta").hidden = false;
    $("wasmMeta").textContent = resp?.error || "WASM init failed";
    return;
  }

  $("wasmMeta").hidden = true;
  if (resp.wasm) {
    document.querySelector(".hdr h1").title = `Local WASM v${resp.wasm.engineVersion} · ${Number(resp.wasm.templateCount).toLocaleString()} PoB2 templates`;
  }

  const b = resp.activeBuild;
  const card = $("activeBuildCard");
  if (!b) {
    card.innerHTML = `<div class="muted">No character yet. Import below or sync from poe.ninja or poeengine.com.</div>`;
  } else {
    const res = b.resistances || {};
    card.innerHTML = `
      <div class="build-title">${esc(b.name)}</div>
      <div class="build-sub">${esc(b.ascendancy || b.className || "PoE2")} Lv ${b.level || 95} · ${b.equippedSlots?.length || 0} slots · source: ${esc(b.source || "pob")}</div>
      <div class="stat-chips">
        <span class="chip">Life ${Math.round(b.stats?.life || 0).toLocaleString()}</span>
        <span class="chip">ES ${Math.round(b.stats?.energy_shield || 0).toLocaleString()}</span>
        <span class="chip">DPS ${Math.round(b.stats?.total_dps || 0).toLocaleString()}</span>
        <span class="chip">Res ${Math.round(res.fire ?? 75)}/${Math.round(res.cold ?? 75)}/${Math.round(res.lightning ?? 75)}</span>
      </div>
      <button type="button" class="btn-ghost" id="copyOverlayBuild" hidden>Copy PoB2 for overlay</button>
    `;
    const copy = $("copyOverlayBuild");
    if (b.pobCode) {
      copy.hidden = false;
      copy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(b.pobCode);
          copy.textContent = "Copied · Paste in Overlay → Import";
        } catch {
          copy.textContent = "Copy failed · Retry";
        }
      });
    }
  }

  const wrap = $("savedBuildsWrap");
  const list = $("savedBuildsList");
  const builds = resp.builds || [];
  if (builds.length > 0) {
    wrap.hidden = false;
    list.innerHTML = builds
      .map(
        (item) => `
        <div class="saved-row ${item.id === b?.id ? "is-active" : ""}">
          <button type="button" class="saved-btn" data-select-id="${esc(item.id)}">
            <strong>${esc(item.name)}</strong>
            <span class="muted"> · ${item.slotCount} slots</span>
          </button>
          <button type="button" class="del-btn" data-del-id="${esc(item.id)}" title="Remove">✕</button>
        </div>`
      )
      .join("");

    list.querySelectorAll("[data-select-id]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({ type: "SELECT_BUILD", id: btn.getAttribute("data-select-id") });
        await refreshState();
      });
    });
    list.querySelectorAll("[data-del-id]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({ type: "DELETE_BUILD", id: btn.getAttribute("data-del-id") });
        await refreshState();
      });
    });
  } else {
    wrap.hidden = true;
  }
}

const compareItem = $("compareItem");
const compareKey = "pe_popup_compare_open_v1";
chrome.storage.local.get(compareKey).then((prefs) => {
  compareItem.open = prefs[compareKey] === true;
  compareItem.addEventListener("toggle", () => {
    chrome.storage.local.set({ [compareKey]: compareItem.open });
  });
}).catch(() => { /* Keep the native disclosure usable without storage. */ });

document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    const target = tab.getAttribute("data-tab");
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("is-active", t === tab));
    $("tab-character").hidden = target !== "character";
    $("tab-quick").hidden = target !== "quick";
  });
});

$("btnImport")?.addEventListener("click", async () => {
  const input = $("buildInput").value.trim();
  const msg = $("importMsg");
  msg.classList.remove("is-err");
  msg.textContent = "Importing build...";
  try {
    const resp = await chrome.runtime.sendMessage({ type: "IMPORT_BUILD", input });
    if (!resp?.ok) throw new Error(resp?.error || "Import failed");
    $("buildInput").value = "";
    msg.textContent = `✓ Imported ${resp.build.name} (${resp.build.equippedSlots?.length || 0} slots)`;
    await refreshState();
  } catch (err) {
    msg.classList.add("is-err");
    msg.textContent = `⚠ ${err?.message || "Import failed"}`;
  }
});

$("btnQuickEval")?.addEventListener("click", async () => {
  const generation = ++quickGeneration;
  const candidateItemText = $("quickCandInput").value.trim();
  const equippedItemText = $("quickOldInput").value.trim();
  const out = $("quickResult");
  if (!candidateItemText) {
    out.hidden = false;
    out.innerHTML = `<span class="neg">Paste a PoE2 item first.</span>`;
    return;
  }
  out.hidden = false;
  out.innerHTML = `<span class="muted">Evaluating in local WASM...</span>`;

  try {
    const resp = await chrome.runtime.sendMessage({
      type: "EVAL_SINGLE_ITEM",
      candidateItemText,
      equippedItemText,
    });
    if (generation !== quickGeneration || $("quickCandInput").value.trim() !== candidateItemText ||
        $("quickOldInput").value.trim() !== equippedItemText) {
      if (generation === quickGeneration) out.hidden = true;
      return;
    }
    const r = resp?.result;
    if (!resp?.ok || !r?.ok) throw new Error(resp?.error || r?.error || "Evaluation failed");

    const blocked = r.buildBreakers?.some(w => w.code?.startsWith("req_"));
    const cls = blocked ? "muted" : r.compositePct >= 0.5 ? "pos" : (r.compositePct <= -0.5 ? "neg" : "muted");
    const allWarnings = [...(r.buildBreakers || []), ...(r.combatSim?.simWarnings || [])];
    const breakers = allWarnings
      .map((w) => `<div class="neg">⚠ ${esc(w.label)} — ${esc(w.detail)}</div>`)
      .join("");
    const sim = r.combatSim;
    const simLine = sim
      ? `<div class="muted" style="margin-top:4px">${esc(sim.tierLabel)} · Deathless ${sim.baseline.mapSurvivalPct.toFixed(0)}%→${sim.candidate.mapSurvivalPct.toFixed(0)}% · ${sim.baseline.mapsPerHour.toFixed(1)}→${sim.candidate.mapsPerHour.toFixed(1)} maps/hr${sim.bossTtkValid ? ` · Boss ${sim.baseline.bossTtkSec.toFixed(1)}→${sim.candidate.bossTtkSec.toFixed(1)}s` : ` · Boss kills ${sim.baseline.bossKillPct}%→${sim.candidate.bossKillPct}%`}${sim.hasRealMana ? ` · Mana ${sim.baseline.manaUptimePct.toFixed(0)}%→${sim.candidate.manaUptimePct.toFixed(0)}%` : ""}</div>`
      : "";
    const craft = r.craftPotential
      ? `<div class="warn">With ${esc(r.craftPotential.notes.join(" + "))}: <strong>${fmtSignedPct(r.craftPotential.compositePct)}</strong></div>`
      : "";
    const exact = r.needsExactPob
      ? `<div class="warn">Estimate · ${esc((r.exactReasons || []).join(" · "))}</div>`
      : "";

    out.innerHTML = `
      <div class="build-title">${esc(r.itemName)} ${r.matchedSlot ? `<span class="muted">(vs ${esc(r.matchedSlot)}${r.oldItemName ? " · " + esc(r.oldItemName) : ""})</span>` : ""}</div>
      <div class="stat-chips">
        <span class="chip ${cls}"><strong>${r.pobMetric ? "PoB2 " : r.preview ? "Est. " : ""}Overall ${fmtSignedPct(r.compositePct)}</strong></span>
        <span class="chip">DPS ${fmtSignedPct(r.dpsPct)}</span>
        <span class="chip">EHP ${fmtSignedPct(r.ehpPct)}</span>
        <span class="chip muted">${r.elapsedMs} ms</span>
      </div>
      ${simLine}
      ${craft}
      ${breakers}
      ${exact}
    `;
  } catch (err) {
    out.innerHTML = `<span class="neg">⚠ ${esc(err?.message || "Evaluation failed")}</span>`;
  }
});

refreshState();
