/**
 * PoE Engine Trade Copilot — Content script for `https://www.pathofexile.com/trade2/*`.
 *
 * - Passively receives `/api/trade2/fetch/` item JSON from `trade-intercept.js` (with DOM fallback).
 * - Batch-scores every visible result via local `poe2_accel.wasm` in `background.js` (<1ms/item).
 * - Renders inline upgrade pills, Value/Divine, build-breaker warnings, open-socket rune craft
 *   potential, hover/click stat diffs, in-place page sorting, and a Weakest-Slot Upgrade Hunter.
 */
(() => {
  if (window.__POE_ENGINE_TRADE_UI__) return;
  window.__POE_ENGINE_TRADE_UI__ = true;

  const apiCache = new Map();      // trade row id -> raw /api/trade2/fetch entry
  const evalCache = new Map();     // trade row id -> latest evaluation result
  const pendingIds = new Set();    // queued row ids waiting for next micro-batch
  const preview = globalThis.pobRows;
  let epoch = 0;
  let resortTimer;
  function clearComparisons() {
    clearTimeout(resortTimer);
    document.querySelectorAll(".pe-verified-upgrade").forEach(r=>r.classList.remove("pe-verified-upgrade"));
    document.querySelectorAll(".pe-trade-strip").forEach(s=>s.remove());
    document.querySelectorAll(".pe-trade-row-gem").forEach(r=>r.classList.remove("pe-trade-row-gem"));
    evalCache.clear();
  }
  function invalidateScores() {
    if (preview) clearComparisons();
    epoch++;
    evalCache.clear();
    preview?.start(state.activeBuild?.pobCode);
  }
  const rowOriginalOrder = new WeakMap();
  let nextOriginalIndex = 0;

  let state = {
    activeBuild: null,
    builds: [],
    guides: [],
    activeGuide: null,
    settings: {
      mode: "balanced",
      combatSimTier: "auto",
      exPerDivine: 150,
      chaosPerDivine: 45,
      league: "Conquerors of Wraeclast",
      liveAlertMinPct: 5,
      liveAlertMaxAmount: 10,
      liveAlertCurrency: "divine",
      hunterBudgetAmount: null,
      hunterBudgetCurrency: null,
      enforceMaxLevel: true,
      activeGuideId: "",
      activeGuideStageIdx: null,
      drawerCollapsed: false,
      drawerPos: null,
      autoSort: "auto",
      searchGoal: "auto",
    },
    slotRankings: [],
    wasm: null,
  };

  let flushTimer = null;
  let forcedSlot = "";
  let currentSort = "auto";
  let pendingResort = false;
  let loosenOffer = null;
  let activeDrawerTab = "hunter"; // hunter | import | settings
  let contextDead = false;

  const HUNT_STATE_KEY = "pe_last_hunt_v1";

  // Keep view preferences independent of scoring settings and the per-tab hunt.
  const SCORING_OPEN = "pe_scoring_open_v1";
  const INSTANT_BUYOUT = "pe_instant_buyout_v1";
  let instantBuyout;
  const OPEN_LISTINGS = "pe_open_listings_v1";
  const MAX_OPEN_LISTINGS = 50;
  let scoringOpen = false;
  let openListings = new Set();

  async function restoreView() {
    try {
      const prefs = await chrome.storage.local.get([SCORING_OPEN, OPEN_LISTINGS, INSTANT_BUYOUT]);
      if (instantBuyout == null && typeof prefs[INSTANT_BUYOUT] === "boolean") {
        instantBuyout = prefs[INSTANT_BUYOUT];
      }
      scoringOpen = prefs[SCORING_OPEN] === true;
      openListings = new Set(prefs[OPEN_LISTINGS] || []);
    } catch {
      // Keep using the in-memory view if storage is unavailable.
    }
    adoptSelectedStatus();
  }

  async function saveView(key, value) {
    try {
      await chrome.storage.local.set({ [key]: value });
    } catch {
      // The current tab can still remember open sections.
    }
  }

  function setInstantBuyout(enabled, persist = true) {
    if (instantBuyout === enabled) return;
    instantBuyout = enabled;
    const toggle = document.getElementById("peInstantBuyout");
    if (toggle) toggle.checked = enabled;
    if (persist) saveView(INSTANT_BUYOUT, enabled);
  }

  // Only an explicit choice may replace a saved preference. Ignore defaults
  // restored by Trade when it loads another search or redraws its filters.
  function isInstantOption(option) {
    return option?.value === "securable" ||
      /^instant buy(?:out)?(?: only)?$/i.test((option?.textContent || "").trim());
  }

  function observeTradeStatus(event) {
    const target = event.target;
    if (!event.isTrusted || !target?.closest || target.closest("#pe-trade-copilot")) return;
    if (event.type === "mousedown" && event.button !== 0) return;
    if (event.type === "change") {
      if (target.matches("select") && target.selectedOptions.length && Array.from(target.options).some(isInstantOption)) {
        setInstantBuyout(isInstantOption(target.selectedOptions[0]));
      }
      return;
    }
    const menu = target.closest(".multiselect,[role=listbox]");
    if (!menu) return;
    const selected = event.type === "keydown"
      ? event.key === "Enter" && menu.querySelector(".multiselect__option--highlight")
      : target.closest(".multiselect__option,[role=option]");
    if (selected && [...menu.querySelectorAll(".multiselect__option,[role=option]")].some(isInstantOption)) {
      setInstantBuyout(isInstantOption(selected));
    }
  }

  for (const type of ["change", "mousedown", "click", "keydown"]) {
    document.addEventListener(type, observeTradeStatus, true);
  }

  function bindScoringPanel(root) {
    const panel = root.querySelector("#peScoring");
    const select = (id) => root.querySelector(id);
    const label = (id) => select(id)?.selectedOptions[0]?.textContent.trim();
    function summarize() {
      const focus = label("#peModeSelect");
      const tier = label("#peSimTierSelect").replace(" (by Lv)", "");
      const slot = select("#peSlotOverride").value;
      const guide = select("#peGuideSelect")?.value;
      const stage = label("#peGuideStageSelect")?.replace(/^Auto Stage \((.*)\)$/, "$1");
      select("#peScoringSummary").textContent = [
        focus + " · Sim " + tier,
        slot && label("#peSlotOverride"),
        guide && ["Guide", label("#peGuideSelect").replace(/ \(\d+ stages?\)$/, ""), stage].filter(Boolean).join(" · "),
      ].filter(Boolean).join("\n");
    }
    summarize();
    panel.open = scoringOpen;
    panel.addEventListener("change", summarize);
    panel.addEventListener("toggle", () => {
      if (!panel.isConnected || scoringOpen === panel.open) return;
      scoringOpen = panel.open;
      saveView(SCORING_OPEN, scoringOpen);
      applyDrawerPosition(root);
    });
  }

  function resolveEffectiveSearchGoal() {
    const g = state.settings.searchGoal;
    if (g === "deals" || g === "best") return g;
    const lvl = Number(state.activeBuild?.level || 0);
    return lvl > 0 && lvl <= 60 ? "deals" : "best";
  }

  function resolveEffectiveSort() {
    const saved = state.settings.autoSort;
    if (saved && saved !== "auto") return saved;
    return resolveEffectiveSearchGoal() === "deals" ? "value" : "upgrade";
  }

  function readLastHunt() {
    try {
      const raw = sessionStorage.getItem(HUNT_STATE_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || Date.now() - Number(obj.ts || 0) > 120000) return null;
      const curBase = window.location.href.split("#")[0];
      const huntBase = String(obj.url || "").split("#")[0];
      if (!huntBase || curBase !== huntBase) return null;
      return obj;
    } catch {
      return null;
    }
  }

  function saveLastHunt(obj) {
    try {
      sessionStorage.setItem(HUNT_STATE_KEY, JSON.stringify(obj));
    } catch {}
  }

  function markContextInvalidated() {
    if (contextDead) return;
    contextDead = true;
    document.documentElement.classList.remove("pe-upgrades-only");
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    try {
      domObserver?.disconnect();
    } catch {}
    const el = document.getElementById("pe-scored-summary");
    if (el) {
      el.classList.add("is-warn");
      el.textContent = "Extension updated - refresh this tab (F5)";
    }
  }

  async function safeSendMessage(payload) {
    if (contextDead || !chrome?.runtime?.id) {
      markContextInvalidated();
      return { ok: false, contextInvalidated: true, error: "Extension updated - refresh this tab (F5)." };
    }
    try {
      return await chrome.runtime.sendMessage(payload);
    } catch (err) {
      const msg = String(err?.message || err || "");
      if (/Extension context invalidated/i.test(msg)) {
        markContextInvalidated();
        return { ok: false, contextInvalidated: true, error: "Extension updated - refresh this tab (F5)." };
      }
      return { ok: false, error: msg || "Extension communication failed." };
    }
  }

  const CURRENCY_OPTIONS = [
    ["any", "Any (no cap)"],
    ["relative", "Exalted Eq."],
    ["exalted", "Exalted"],
    ["chaos", "Chaos"],
    ["divine", "Divine"],
    ["alch", "Alchemy"],
    ["regal", "Regal"],
    ["vaal", "Vaal"],
    ["annul", "Annul"],
    ["aug", "Augment"],
    ["transmute", "Transmute"],
  ];

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtSignedPct(val) {
    const n = Number(val || 0);
    const sign = n > 0 ? "+" : "";
    return `${sign}${n.toFixed(1)}%`;
  }

  function fmtSignedInt(val) {
    const n = Math.round(Number(val || 0));
    if (n === 0) return "0";
    return n > 0 ? `+${n.toLocaleString()}` : n.toLocaleString();
  }

  function detectLeagueFromPath() {
    const m = /^\/trade2\/search\/poe2\/([^/?#]+)/i.exec(window.location.pathname);
    if (m && m[1]) {
      try {
        return decodeURIComponent(m[1]);
      } catch {
        return m[1];
      }
    }
    return state.settings.league || "Standard";
  }

  // Fallback DOM extractor for rows loaded before the fetch hook attached
  function extractListingFromDom(rowEl, rowId) {
    const nameEl = rowEl.querySelector(".itemHeader .itemName:not(.typeLine), .itemName:first-child");
    const typeEl = rowEl.querySelector(".itemHeader .itemName.typeLine, .typeLine");
    const name = nameEl ? nameEl.textContent.trim() : "";
    const typeLine = typeEl ? typeEl.textContent.trim() : "";

    const lines = [];
    const headerCls = rowEl.querySelector(".itemHeader")?.className || "";
    let rarity = "Rare";
    if (/unique/i.test(headerCls)) rarity = "Unique";
    else if (/magic/i.test(headerCls)) rarity = "Magic";
    else if (/normal/i.test(headerCls)) rarity = "Normal";

    lines.push(`Rarity: ${rarity}`);
    if (name && name !== typeLine) lines.push(name);
    if (typeLine) lines.push(typeLine);

    const props = Array.from(rowEl.querySelectorAll(".property"))
      .map((el) => el.textContent.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    if (props.length) {
      lines.push("--------", ...props);
    }

    const req = rowEl.querySelector(".requirements");
    if (req) {
      const reqTxt = req.textContent.replace(/\s+/g, " ").trim();
      if (reqTxt) lines.push("--------", reqTxt);
    }

    const modGroups = [
      [".enchantMod", "(enchant)"],
      [".runeMod", "(rune)"],
      [".implicitMod", "(implicit)"],
      [".fracturedMod", "(fractured)"],
      [".explicitMod", ""],
      [".desecratedMod", "(desecrated)"],
      [".craftedMod", "(crafted)"],
    ];
    for (const [sel, tag] of modGroups) {
      const mods = Array.from(rowEl.querySelectorAll(sel))
        .map((el) => {
          const clone = el.cloneNode(true);
          clone.querySelectorAll(".lc.l, .lc.r, .d").forEach((n) => n.remove());
          return clone.textContent.replace(/\s+/g, " ").trim();
        })
        .filter(Boolean);
      if (mods.length) {
        lines.push("--------");
        for (const m of mods) {
          lines.push(tag && !m.endsWith(tag) ? `${m} ${tag}` : m);
        }
      }
    }

    if (rowEl.querySelector(".corrupted, .unmet")) {
      const txt = rowEl.textContent || "";
      if (/\bCorrupted\b/.test(txt)) lines.push("--------", "Corrupted");
    }

    // Parse visible price from `.price`
    let price = null;
    const priceEl = rowEl.querySelector(".price");
    if (priceEl) {
      const pTxt = priceEl.textContent.replace(/\s+/g, " ").trim();
      const amtMatch = /(\d+(?:\.\d+)?)/.exec(pTxt);
      const curImg = priceEl.querySelector("img[alt], img[title], .currency-text span");
      const rawCur = (curImg?.getAttribute("alt") || curImg?.getAttribute("title") || curImg?.textContent || pTxt).toLowerCase();
      let currency = "";
      if (/divine/.test(rawCur)) currency = "divine";
      else if (/exalted/.test(rawCur)) currency = "exalted";
      else if (/chaos/.test(rawCur)) currency = "chaos";
      else if (/annul/.test(rawCur)) currency = "annul";
      else if (/alch/.test(rawCur)) currency = "alch";
      else if (/regal/.test(rawCur)) currency = "regal";
      else if (/vaal/.test(rawCur)) currency = "vaal";
      else if (/chance/.test(rawCur)) currency = "chance";
      else if (/augment/.test(rawCur) || /\baug\b/.test(rawCur)) currency = "aug";
      else if (/transmut/.test(rawCur)) currency = "transmute";
      else if (/mirror/.test(rawCur)) currency = "mirror";
      if (amtMatch && currency) {
        price = { amount: Number(amtMatch[1]), currency };
      }
    }

    return {
      id: rowId,
      itemText: lines.join("\n"),
      price,
    };
  }

  function findTradeRows() {
    return Array.from(document.querySelectorAll(".resultset .row[data-id]"));
  }

  function queueVisibleRows(forceReeval = false) {
    if (!state.activeBuild) return;
    const rows = findTradeRows();
    for (const row of rows) {
      if (!rowOriginalOrder.has(row)) {
        rowOriginalOrder.set(row, nextOriginalIndex++);
      }
      const id = row.getAttribute("data-id");
      if (!id) continue;
      if (forceReeval || !evalCache.has(id)) {
        pendingIds.add(id);
      } else if (!preview || !row.querySelector(".pe-trade-strip")) {
        renderRowBadge(row, evalCache.get(id));
      }
    }
    scheduleBatchFlush();
    if (preview) updateDrawerSummary();
  }

  function scheduleBatchFlush() {
    if (flushTimer || !pendingIds.size) return;
    flushTimer = setTimeout(flushBatch, preview ? 5 : 90);
  }

  async function flushBatch() {
    flushTimer = null;
    if (!pendingIds.size || !state.activeBuild) return;

    const version = epoch;
    const visible = new Set();
    if (preview) for (const row of findTradeRows()) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > 0 && rect.top < innerHeight) visible.add(row.dataset.id);
    }
    const ids = Array.from(pendingIds);
    if (preview) ids.sort((a,b) => Number(visible.has(b)) - Number(visible.has(a)));
    const batchIds = ids.slice(0, preview && visible.has(ids[0]) ? 8 : 40);
    batchIds.forEach((id) => pendingIds.delete(id));

    const listings = [];
    const rowById = new Map();
    for (const row of findTradeRows()) {
      const id = row.getAttribute("data-id");
      if (id) rowById.set(id, row);
    }

    for (const id of batchIds) {
      const cached = apiCache.get(id);
      if (cached) {
        listings.push({ id, item: cached.item, listing: cached.listing });
      } else {
        const row = rowById.get(id);
        if (row) {
          listings.push(extractListingFromDom(row, id));
        }
      }
    }

    if (!listings.length) return;

    const resp = await safeSendMessage({
      type: "EVAL_ITEMS_BATCH",
      listings,
      mode: state.settings.mode,
      combatSimTier: state.settings.combatSimTier || "auto",
      exPerDivine: state.settings.exPerDivine,
      chaosPerDivine: state.settings.chaosPerDivine,
      forcedSlot,
    });

    if (resp?.ok && resp.results && (!preview || (version === epoch && resp.activeBuildId === state.activeBuild?.id))) {
      for (const [id, res] of Object.entries(resp.results)) {
        const row = rowById.get(id);
        if (preview) {
          const sent = listings.find(entry => entry.id === id);
          if (apiCache.get(id)?.item !== sent?.item || (row && (!row.isConnected || row.dataset.id !== id)) ||
              evalCache.has(id)) continue; // An overlapping flush already owns this listing.
        }
        pendingIds.delete(id);
        evalCache.set(id, res);
        if (row) renderRowBadge(row, res);
      }
      updateDrawerSummary(resp.totalMs, resp.simMs, resp.simTier);
      maybeAutoSortRows();
      inspectHuntResults();
    }

    if (pendingIds.size && !contextDead) {
      scheduleBatchFlush();
    }
  }

  function dealMaxDivines() {
    const amt = Number(state.settings.liveAlertMaxAmount ?? state.settings.liveAlertMaxDiv ?? 10);
    if (!Number.isFinite(amt) || amt <= 0) return 0;
    const cur = String(state.settings.liveAlertCurrency || "divine").toLowerCase();
    const exRate = Math.max(1, Number(state.settings.exPerDivine || 150));
    const chaosRate = Math.max(1, Number(state.settings.chaosPerDivine || 45));
    const mult = {
      divine: 1,
      exalted: 1 / exRate,
      chaos: 1 / chaosRate,
      alch: 1 / 400,
      regal: 1 / 300,
      vaal: 1 / 200,
      annul: 1 / 30,
      aug: 1 / 1500,
      transmute: 1 / 2000,
    }[cur] ?? 1;
    return amt * mult;
  }

  function isDealGem(res) {
    if (preview && !isUpgrade(res)) return false;
    if (!res?.ok) return false;
    const minPct = Number(state.settings.liveAlertMinPct || 5);
    const maxDiv = dealMaxDivines();
    const hasHighBreaker = (res.buildBreakers || []).some((w) => w.severity === "high");
    const hasHighSimTrap = (res.combatSim?.simWarnings || []).some((w) => w.severity === "high");
    if (hasHighBreaker || hasHighSimTrap) return false;
    if (res.compositePct < minPct) return false;
    if (maxDiv > 0 && res.price?.divineValue > 0 && res.price.divineValue > maxDiv) return false;
    return true;
  }

  function fmtSignedNum(val, digits = 1) {
    const n = Number(val || 0);
    const sign = n > 0 ? "+" : "";
    return `${sign}${n.toFixed(digits)}`;
  }

  function buildCombatSimPill(res, mode) {
    const sim = res?.combatSim;
    if (!sim || !sim.deltas) return "";
    const d = sim.deltas;
    const b = sim.baseline;
    const c = sim.candidate;
    const parts = [];

    if (d.mapSurvivalPct) parts.push(`Survival ${fmtSignedNum(d.mapSurvivalPct, 1)} pp`);
    if (d.mapsPerHour) parts.push(`${fmtSignedNum(d.mapsPerHour, 1)} maps/hr`);
    const boss = [];
    if (sim.bossTtkValid && d.bossTtkSec) boss.push(`Boss ${fmtSignedNum(d.bossTtkSec, 1)}s`);
    if (d.bossKillPct) boss.push(`Boss kills ${fmtSignedNum(d.bossKillPct, 1)} pp`);
    if (mode === "dps") parts.unshift(...boss);
    else parts.push(...boss);
    if (sim.hasRealMana && d.manaUptimePct) parts.push(`Mana ${fmtSignedNum(d.manaUptimePct, 1)} pp`);
    const label = sim.tierLabel + " · " + (parts.join(" · ") || "No change");
    const hasWarn = (sim.simWarnings || []).length > 0;
    const tone = hasWarn || d.simFitness <= -1.5
      ? "pe-pill-sim-down"
      : (d.simFitness >= 1.5 || d.mapSurvivalPct >= 2 || d.mapsPerHour >= 0.6 ? "pe-pill-sim-up" : "pe-pill-sim");

    const tipParts = [
      `${sim.tierFullLabel} sim (local paired):`,
      `Survival ${b.mapSurvivalPct.toFixed(0)}% → ${c.mapSurvivalPct.toFixed(0)}%`,
      `Maps/hr ${b.mapsPerHour.toFixed(1)} → ${c.mapsPerHour.toFixed(1)}`,
    ];
    tipParts.push(`Boss kills ${b.bossKillPct}% → ${c.bossKillPct}% · pp = percentage points`);
    if (sim.bossTtkValid) {
      tipParts.push(`Boss TTK ${b.bossTtkSec.toFixed(1)}s → ${c.bossTtkSec.toFixed(1)}s`);
    }
    if (sim.hasRealMana) {
      tipParts.push(`Mana ${b.manaUptimePct.toFixed(0)}% → ${c.manaUptimePct.toFixed(0)}%`);
    } else {
      tipParts.push(`1-Shot ${b.bossOneShotPct.toFixed(0)}% → ${c.bossOneShotPct.toFixed(0)}%`);
    }

    return `<span class="pe-pill ${tone}" title="${esc(tipParts.join(" · "))}">${esc(label)}</span>`;
  }

  function buildCombatSimDetailHtml(sim) {
    if (!sim || !sim.deltas) return "";
    const b = sim.baseline;
    const c = sim.candidate;
    const d = sim.deltas;

    const survTone = d.mapSurvivalPct >= 0.5 ? "pe-pos" : (d.mapSurvivalPct <= -0.5 ? "pe-neg" : "pe-neu");
    const mphTone = d.mapsPerHour >= 0.2 ? "pe-pos" : (d.mapsPerHour <= -0.2 ? "pe-neg" : "pe-neu");
    const ttkTone = d.bossTtkSec <= -0.3 ? "pe-pos" : (d.bossTtkSec >= 0.3 ? "pe-neg" : "pe-neu");
    const osTone = d.bossOneShotPct <= -1 ? "pe-pos" : (d.bossOneShotPct >= 1 ? "pe-neg" : "pe-neu");
    const manaTone = d.manaUptimePct >= 1 ? "pe-pos" : (d.manaUptimePct <= -1 ? "pe-neg" : "pe-neu");

    const bossTile = sim.bossTtkValid
      ? `<div class="pe-sim-metric">
          <span class="pe-sim-k">Boss TTK <small>(est.)</small></span>
          <span class="pe-sim-v">${b.bossTtkSec.toFixed(1)}s → ${c.bossTtkSec.toFixed(1)}s <strong class="${ttkTone}">(${fmtSignedNum(d.bossTtkSec, 1)}s)</strong></span>
        </div>`
      : "";
    const killTile = `<div class="pe-sim-metric">
          <span class="pe-sim-k">Boss kills</span>
          <span class="pe-sim-v">${b.bossKillPct.toFixed(1)}% → ${c.bossKillPct.toFixed(1)}% <strong class="pe-neu">(${fmtSignedNum(d.bossKillPct, 1)} pp)</strong></span>
        </div>`;

    const fourthTile = sim.hasRealMana
      ? `<div class="pe-sim-metric">
          <span class="pe-sim-k">Mana Uptime</span>
          <span class="pe-sim-v">${b.manaUptimePct.toFixed(0)}% → ${c.manaUptimePct.toFixed(0)}% <strong class="${manaTone}">(${fmtSignedNum(d.manaUptimePct, 1)} pp)</strong></span>
        </div>`
      : `<div class="pe-sim-metric">
          <span class="pe-sim-k">1-Shot Risk</span>
          <span class="pe-sim-v">${b.bossOneShotPct.toFixed(0)}% → ${c.bossOneShotPct.toFixed(0)}% <strong class="${osTone}">(${fmtSignedNum(d.bossOneShotPct, 1)} pp)</strong></span>
        </div>`;

    return `
      <div class="pe-sim-box">
        <div class="pe-sim-head">
          <span>⚔ Sim · <strong>${esc(sim.tierFullLabel)}</strong></span>
          <span class="pe-detail-ms">${sim.elapsedMs != null ? `${sim.elapsedMs} ms` : ""}</span>
        </div>
        <div class="pe-sim-grid">
          <div class="pe-sim-metric">
            <span class="pe-sim-k">${esc(sim.tierLabel)} Survival</span>
            <span class="pe-sim-v">${b.mapSurvivalPct.toFixed(0)}% → ${c.mapSurvivalPct.toFixed(0)}% <strong class="${survTone}">(${fmtSignedNum(d.mapSurvivalPct, 1)} pp)</strong></span>
          </div>
          <div class="pe-sim-metric">
            <span class="pe-sim-k">Maps / hr</span>
            <span class="pe-sim-v">${b.mapsPerHour.toFixed(1)} → ${c.mapsPerHour.toFixed(1)} <strong class="${mphTone}">(${fmtSignedNum(d.mapsPerHour, 1)})</strong></span>
          </div>
          ${bossTile}
          ${killTile}
          ${fourthTile}
        </div>
      </div>
    `;
  }

  function buildVerifyUrl(itemText) {
    try {
      const b64 = btoa(unescape(encodeURIComponent(itemText)));
      return `https://poeengine.com/#pe_trade_check=${encodeURIComponent(b64)}`;
    } catch {
      return "https://poeengine.com/";
    }
  }

  function cannotEquip(result) {
    return result.buildBreakers?.some(w => w.code?.includes("req_")) ?? false;
  }

  function isUpgrade(res) {
    if (!res?.ok || !Number.isFinite(res.compositePct) || res.compositePct <= 0.5 || cannotEquip(res)) return false;
    if (preview && (!res.pobMetric || !res.matchedSlot || res.dpsPct <= -100 || res.ehpPct <= -100)) return false;
    return !res.buildBreakers?.some(w => w.severity === "high") &&
      !res.combatSim?.simWarnings?.some(w => w.severity === "high");
  }

  function syncUpgradeFilter() {
    document.documentElement.classList.toggle("pe-upgrades-only",
      Boolean(preview && state.activeBuild && state.settings.upgradesOnly !== false && !contextDead));
  }

  function renderRowBadge(rowEl, res) {
    if (!rowEl || !res) return;

    let strip = rowEl.querySelector(":scope > .pe-trade-strip, .pe-trade-strip");
    if (!strip) {
      strip = document.createElement("div");
      strip.className = "pe-trade-strip";
      const anchor = rowEl.querySelector(".middle") || rowEl.querySelector(".right") || rowEl;
      anchor.appendChild(strip);
    }

    rowEl.classList.toggle("pe-verified-upgrade", Boolean(preview && isUpgrade(res)));
    rowEl.classList.toggle("pe-trade-row-gem", isDealGem(res));

    if (!res.ok) {
      strip.innerHTML = `<span class="pe-pill pe-pill-muted">PoE Engine: ${esc(res.error || "Unable to score")}</span>`;
      return;
    }

    const score = res.compositePct;
    const cantEquip = cannotEquip(res);
    const scoreTone = cantEquip
      ? "pe-pill-neutral"
      : (score >= 3 ? "pe-pill-up" : (score <= -2 ? "pe-pill-down" : "pe-pill-neutral"));
    const cantEquipTag = cantEquip
      ? `<span class="pe-pill pe-pill-warn">⛔ Can't equip</span>`
      : "";
    const dealTag = !cantEquip && isDealGem(res)
      ? `<span class="pe-pill pe-pill-deal" title="★ DEAL: ≥ +${Number(state.settings.liveAlertMinPct || 5)}% upgrade, within your max Deal price, and no high-severity warnings (Rates & Deals)">★ DEAL</span>`
      : "";
    const guideTag = res.guideMatch
      ? `<span class="pe-pill ${res.guideMatch.status === "off_weapon" ? "pe-pill-warn" : "pe-pill-guide"}" title="${esc(res.guideMatch.detail)}">${esc(res.guideMatch.label.replace(/^🎯\s*/, ""))}</span>`
      : "";
    const formatSlotLabel = (slotName) => {
      if (slotName === "Weapon 1 Swap") return "Set II Weapon";
      if (slotName === "Weapon 2 Swap") return "Set II Offhand";
      return slotName;
    };
    const slotTag = res.matchedSlot
      ? `<span class="pe-pill pe-pill-slot">vs ${esc(formatSlotLabel(res.matchedSlot))}${res.oldItemName ? " · " + esc(res.oldItemName) : ""}</span>`
      : `<span class="pe-pill pe-pill-slot">Baseline</span>`;

    const dpsTone = res.dpsPct > 0.4 ? "pe-pos" : (res.dpsPct < -0.4 ? "pe-neg" : "pe-neu");
    const ehpTone = res.ehpPct > 0.4 ? "pe-pos" : (res.ehpPct < -0.4 ? "pe-neg" : "pe-neu");

    const valChip = res.valueLabel && res.price?.label
      ? `<span class="pe-pill pe-pill-val" title="Upgrade efficiency (${esc(res.price.label)})">${esc(res.valueLabel)}</span>`
      : (res.valuePerDivine !== null && res.price?.label
          ? `<span class="pe-pill pe-pill-val" title="Upgrade % per Divine (${esc(res.price.label)})">+${res.valuePerDivine.toFixed(1)}% / Div</span>`
          : "");

    const craftChip = res.craftPotential && res.craftPotential.gainOverListed >= 0.8
      ? `<span class="pe-pill pe-pill-craft" title="${esc(res.craftPotential.notes.join(" · "))}">${fmtSignedPct(res.craftPotential.compositePct)} w/ ${esc(res.craftPotential.notes[0])}</span>`
      : (res.craftPotential?.notes?.length
          ? `<span class="pe-pill pe-pill-open">${esc(res.craftPotential.notes.join(" · "))}</span>`
          : "");

    const allWarnings = [...(res.buildBreakers || []), ...(res.combatSim?.simWarnings || [])];
    const breakersHtml = allWarnings
      .slice(0, 3)
      .map((w) => `<span class="pe-pill pe-pill-warn" title="${esc(w.detail)}">⚠ ${esc(w.label)}</span>`)
      .join("");

    const simChip = buildCombatSimPill(res, state.settings.mode);
    const simDetailHtml = buildCombatSimDetailHtml(res.combatSim);

    const exactChip = !preview && res.needsExactPob
      ? `<span class="pe-pill pe-pill-exact" title="${esc((res.exactReasons || []).join("; "))}">Estimate</span>`
      : "";

    const d = res.deltas || {};
    const statDiffItems = [];
    if (d.life) statDiffItems.push(["Life", fmtSignedInt(d.life), d.life > 0]);
    if (d.es) statDiffItems.push(["ES", fmtSignedInt(d.es), d.es > 0]);
    if (d.armour) statDiffItems.push(["Armour", fmtSignedInt(d.armour), d.armour > 0]);
    if (d.evasion) statDiffItems.push(["Evasion", fmtSignedInt(d.evasion), d.evasion > 0]);
    if (d.spirit) statDiffItems.push(["Spirit", fmtSignedInt(d.spirit), d.spirit > 0]);
    if (d.moveSpeed) statDiffItems.push(["Move Speed", `${fmtSignedInt(d.moveSpeed)}%`, d.moveSpeed > 0]);
    if (d.fireRes) statDiffItems.push(["Fire Res", `${fmtSignedInt(d.fireRes)}%`, d.fireRes > 0]);
    if (d.coldRes) statDiffItems.push(["Cold Res", `${fmtSignedInt(d.coldRes)}%`, d.coldRes > 0]);
    if (d.lightningRes) statDiffItems.push(["Light Res", `${fmtSignedInt(d.lightningRes)}%`, d.lightningRes > 0]);
    if (d.chaosRes) statDiffItems.push(["Chaos Res", `${fmtSignedInt(d.chaosRes)}%`, d.chaosRes > 0]);

    const detailHtml = `
      <div class="pe-detail" hidden>
        <div class="pe-detail-head">
          <span>Comparing against <strong>${esc(res.oldItemName || res.matchedSlot || "baseline")}</strong>${res.oldItemBase ? ` (${esc(res.oldItemBase)})` : ""}</span>
          <span class="pe-detail-ms">${res.elapsedMs != null ? `${res.elapsedMs} ms` : ""}</span>
        </div>
        ${res.weaponPreview?.active ? `<div class="pe-detail-line">Weapon local DPS: <strong>${Math.round(res.weaponPreview.oldDps)} → ${Math.round(res.weaponPreview.candDps)}</strong> (${fmtSignedPct(res.weaponPreview.ratioPct)})</div>` : ""}
        ${statDiffItems.length ? `<div class="pe-diff-grid">${statDiffItems.map(([k, v, pos]) => `<span class="pe-diff-item"><span>${esc(k)}</span><strong class="${pos ? "pe-pos" : "pe-neg"}">${esc(v)}</strong></span>`).join("")}</div>` : ""}
        ${simDetailHtml}
        ${res.guideMatch ? `<div class="pe-detail-line pe-guide-line">${esc(res.guideMatch.label)} — ${esc(res.guideMatch.detail)}</div>` : ""}
        ${res.craftPotential ? `<div class="pe-detail-line pe-craft-line">Craft potential: <strong>${fmtSignedPct(res.craftPotential.compositePct)}</strong> (${esc(res.craftPotential.notes.join(" + "))})</div>` : ""}
        ${allWarnings.length ? `<ul class="pe-breaker-list">${allWarnings.map((w) => `<li>⚠ ${esc(w.detail)}</li>`).join("")}</ul>` : ""}
        ${res.needsExactPob ? `<div class="pe-detail-line pe-exact-line">${esc((res.exactReasons || []).join(" · "))}</div>` : ""}
        ${(res.unrecognizedLines || []).length ? `<div class="pe-detail-line pe-unrec-line">Unparsed: ${res.unrecognizedLines.slice(0, 5).map((u) => `<code>${esc(u)}</code>`).join(" · ")}</div>` : ""}
        <div class="pe-detail-actions">
          <button type="button" class="pe-mini-btn" data-pe-copy>Copy item</button>
          <a class="pe-mini-btn pe-mini-gold" href="${esc(buildVerifyUrl(res.itemText))}" target="_blank" rel="noopener">Open checker ↗</a>
        </div>
      </div>
    `;

    strip.innerHTML = `
      <div class="pe-strip-row">
        ${dealTag}
        ${cantEquipTag}
        ${guideTag}
        <span class="pe-pill ${scoreTone}"><strong>${preview && !res.pobMetric ? "Est. " : ""}${fmtSignedPct(score)}</strong></span>
        <span class="pe-pill pe-pill-metrics">
          DPS <strong class="${dpsTone}">${fmtSignedPct(res.dpsPct)}</strong>
          · EHP <strong class="${ehpTone}">${fmtSignedPct(res.ehpPct)}</strong>
        </span>
        ${simChip}
        ${slotTag}
        ${valChip}
        ${craftChip}
        ${breakersHtml}
        ${exactChip}
        <button type="button" class="pe-toggle-detail" title="Show full stat diff">Details ▾</button>
      </div>
      ${detailHtml}
    `;

    if (preview) {
      const id = rowEl.dataset.id, version = epoch, source = apiCache.get(id);
      preview.attach(rowEl, res, source, forcedSlot, async pob => {
        const build = state.activeBuild;
        const reply = await safeSendMessage({
          type:"EVAL_ITEMS_BATCH", listings:[{id,item:source.item,listing:source.listing}],
          pob, forcedSlot, buildId:build.id, updatedAt:build.updatedAt,
          mode:state.settings.mode, combatSimTier:state.settings.combatSimTier,
          exPerDivine:state.settings.exPerDivine, chaosPerDivine:state.settings.chaosPerDivine,
        });
        if (version !== epoch || !rowEl.isConnected || rowEl.dataset.id !== id ||
            apiCache.get(id) !== source || evalCache.get(id) !== res) return;
        const verified = reply?.results?.[id];
        if (!verified?.pobMetric || reply.activeBuildId !== build.id) throw Error("Comparison unavailable");
        evalCache.set(id,verified);
        renderRowBadge(rowEl,verified);
        updateDrawerSummary(reply.totalMs,reply.simMs,reply.simTier);
        clearTimeout(resortTimer);
        resortTimer = setTimeout(maybeAutoSortRows,80);
      });
    }
    const toggleBtn = strip.querySelector(".pe-toggle-detail");
    const detailEl = strip.querySelector(".pe-detail");
    const listingId = rowEl.dataset.id;
    function showDetails(open) {
      detailEl.hidden = !open;
      toggleBtn.setAttribute("aria-expanded", String(open));
      toggleBtn.title = open ? "Hide full stat diff" : "Show full stat diff";
      toggleBtn.textContent = open ? "Hide ▴" : "Details ▾";
    }
    showDetails(openListings.has(listingId));
    toggleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      showDetails(detailEl.hidden);
      if (!listingId) return;
      if (detailEl.hidden) openListings.delete(listingId);
      else openListings.add(listingId);
      if (openListings.size > MAX_OPEN_LISTINGS) openListings.delete(openListings.values().next().value);
      saveView(OPEN_LISTINGS, [...openListings]);
    });

    strip.querySelector("[data-pe-copy]")?.addEventListener("click", async (e) => {
      e.stopPropagation();
      const btn = e.currentTarget;
      try {
        await navigator.clipboard.writeText(res.itemText);
        btn.textContent = "✓ Copied!";
        setTimeout(() => { btn.textContent = "Copy item"; }, 1800);
      } catch {
        btn.textContent = "Copy failed";
      }
    });
  }

  function applyRowSort(sortMode) {
    currentSort = sortMode;
    pendingResort = false;
    updateActionBanner();
    const container = document.querySelector(".resultset");
    if (!container) return;
    const rows = Array.from(container.querySelectorAll(":scope > .row[data-id]"));
    if (rows.length < 2) return;

    const scoreFor = (row) => {
      const id = row.getAttribute("data-id");
      const r = evalCache.get(id);
      if (sortMode === "none") return -(rowOriginalOrder.get(row) ?? 0);
      if (!r || !r.ok || (preview && !r.pobMetric)) return -1e12;
      const cantEquip = cannotEquip(r);
      const hasHighBreaker = (r.buildBreakers || []).some((w) => w.severity === "high" && w.code !== "req_level" && !w.code?.startsWith("req_"));
      const priceDiv = Number(r.price?.divineValue || 0);
      // Small price tie-breaker favoring cheaper items when upgrade scores are nearly equal
      const cheapTie = priceDiv > 0 ? Math.min(0.35, 0.02 / (priceDiv + 0.05)) : 0;

      if (sortMode === "value") {
        if (cantEquip) return -1e9 + (r.compositePct || 0);
        if (hasHighBreaker) return -1e7 + (r.compositePct || 0);
        if (r.compositePct <= 0) return -1e5 + r.compositePct;
        const ds = Number(r.dealScore ?? r.valuePerDivine ?? r.compositePct);
        return ds;
      }

      const equipOffset = (cantEquip ? -10000 : 0) + (hasHighBreaker ? -250 : 0);
      if (sortMode === "upgrade") return r.compositePct + cheapTie + equipOffset;
      if (preview && sortMode === "sim" && !r.combatSim) return -1e11;
      if (sortMode === "sim") return (r.combatSim?.deltas?.simFitness ?? r.compositePct) + cheapTie + equipOffset;
      if (sortMode === "dps") return r.dpsPct + cheapTie + equipOffset;
      if (sortMode === "ehp") return r.ehpPct + cheapTie + equipOffset;
      return 0;
    };

    const sorted = rows.slice().sort((a, b) => scoreFor(b) - scoreFor(a));
    if (sorted.every((row,i)=>rows[i]===row)) return;
    rows.splice(0,rows.length,...sorted);
    for (const row of rows) {
      container.appendChild(row);
    }
  }

  function maybeAutoSortRows() {
    const effSort = currentSort === "auto" ? resolveEffectiveSort() : currentSort;
    if (effSort === "none") return;
    if (window.scrollY < 380) {
      applyRowSort(effSort);
    } else {
      pendingResort = true;
      updateActionBanner();
    }
  }

  function parseTotalMatchedFromDom() {
    const header = document.querySelector(".resultset-header, .results .row-total, .results h3");
    const txt = String(header?.textContent || "").replace(/\s+/g, " ").trim();
    if (!txt) return null;
    if (/no results found/i.test(txt)) return 0;
    const mMatched = /(\d[\d,]*)\+?\s*matched/i.exec(txt);
    if (mMatched) return Number(mMatched[1].replace(/,/g, ""));
    const mShowing = /showing\s+(\d[\d,]*)\s+result/i.exec(txt);
    if (mShowing) return Number(mShowing[1].replace(/,/g, ""));
    return null;
  }

  function findGggSortTrigger(kind) {
    const firstRow = document.querySelector(".resultset .row[data-id]");
    if (!firstRow) return null;
    if (kind === "dps") {
      const byAttr = firstRow.querySelector('[data-field="dps"]');
      if (byAttr) return byAttr;
      const cands = firstRow.querySelectorAll(".itemPopupAdditional span, .itemPopupAdditional button, .middle span[class*='sort'], .middle .dps");
      for (const el of cands) {
        const t = String(el.textContent || "").replace(/\s+/g, " ").trim();
        if (/^dps\s*:/i.test(t) && !/physical|elemental|chaos/i.test(t)) return el;
      }
    } else if (kind === "sum") {
      const byAttr = firstRow.querySelector('[data-field^="statgroup"]');
      if (byAttr) return byAttr;
      const cands = firstRow.querySelectorAll(".itemPopupAdditional span, .middle span, .middle .sum");
      for (const el of cands) {
        const t = String(el.textContent || "").replace(/\s+/g, " ").trim();
        if (/^sum\s*:/i.test(t)) return el;
      }
    }
    return null;
  }

  function inspectHuntResults() {
    const hunt = readLastHunt();
    if (!hunt) {
      if (loosenOffer) {
        loosenOffer = null;
        updateActionBanner();
      }
      return;
    }

    const totalMatched = parseTotalMatchedFromDom();
    if (totalMatched === null) return;

    // In "Max Upgrade" mode with a Max price set and >30 matches, ask GGG once to sort by DPS/SUM DESC
    // so we evaluate the strongest 50 items within budget instead of the 50 cheapest.
    if (
      hunt.searchGoal === "best" &&
      Number(hunt.maxPrice || 0) > 0 &&
      totalMatched > 30 &&
      !hunt.gggSorted &&
      hunt.recommendedGggSort
    ) {
      const trigger = findGggSortTrigger(hunt.recommendedGggSort);
      if (trigger) {
        hunt.gggSorted = true;
        saveLastHunt(hunt);
        const label = hunt.recommendedGggSort === "dps" ? "DPS" : "Weighted Sum";
        if (preview) {
          setTransientSummary("Select " + label + " on Trade to sort matches in budget.",{durationMs:5500});
          return;
        }
        invalidateScores();
        pendingIds.clear();
        setTransientSummary(`Sorting ${totalMatched.toLocaleString()} matches by highest ${label} in budget...`, {
          isWarn: false,
          durationMs: 5500,
        });
        trigger.click();
        return;
      }
    }

    // If a Weakest-Slot filter returned <5 matches, offer a 1-click "Loosen Filter" retry
    if (totalMatched < 5 && Number(hunt.relaxFactor || 1) > 0.6) {
      loosenOffer = { hunt, totalMatched };
    } else {
      loosenOffer = null;
    }
    updateActionBanner();
  }

  function updateActionBanner() {
    const banner = document.getElementById("pe-action-banner");
    if (!banner) return;
    if (loosenOffer) {
      const n = loosenOffer.totalMatched;
      banner.hidden = false;
      banner.innerHTML = `
        <span>Only ${n} match${n === 1 ? "" : "es"} for ${esc(loosenOffer.hunt.slot)}</span>
        <button type="button" class="pe-banner-btn" id="peLoosenFilterBtn">Loosen Filter ↻</button>
      `;
      banner.querySelector("#peLoosenFilterBtn")?.addEventListener("click", async () => {
        const h = loosenOffer?.hunt;
        if (!h) return;
        adoptSelectedStatus();
        const nextRelax = Number(Math.max(0.55, Number(h.relaxFactor || 1) * 0.72).toFixed(2));
        const resp = await safeSendMessage({
          type: "BUILD_SLOT_SEARCH_URL",
          instantBuyout: instantBuyout === true,
          slot: h.slot,
          league: h.league || detectLeagueFromPath(),
          maxPrice: h.maxPrice,
          priceCurrency: h.priceCurrency,
          enforceMaxLevel: h.enforceMaxLevel,
          relaxFactor: nextRelax,
          searchGoal: h.searchGoal,
          mode: state.settings.mode,
        });
        if (resp?.ok && resp.url) {
          saveLastHunt({
            ...h,
            relaxFactor: nextRelax,
            recommendedGggSort: resp.recommendedGggSort || null,
            url: resp.url,
            ts: Date.now(),
            gggSorted: false,
          });
          window.location.assign(resp.url);
        } else if (resp?.error) {
          setTransientSummary(resp.error, {isWarn:true});
        }
      });
      return;
    }
    if (pendingResort) {
      banner.hidden = false;
      banner.innerHTML = `
        <span>New items scored</span>
        <button type="button" class="pe-banner-btn" id="peResortNowBtn">Re-sort ↑</button>
      `;
      banner.querySelector("#peResortNowBtn")?.addEventListener("click", () => {
        const effSort = currentSort === "auto" ? resolveEffectiveSort() : currentSort;
        applyRowSort(effSort);
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
      return;
    }
    banner.hidden = true;
    banner.innerHTML = "";
  }

  // ---- Collapsible & Draggable Trade Copilot Floating Drawer ----

  let activeDragCleanup = null;

  function clampDrawerCoords(root, x, y) {
    const collapsed = root.classList.contains("pe-drawer-collapsed");
    const width = Math.max(collapsed ? 110 : 320, root.offsetWidth || (collapsed ? 124 : 320));
    const height = Math.max(40, root.offsetHeight || (collapsed ? 42 : 240));
    const pad = 8;
    const maxX = Math.max(pad, window.innerWidth - width - pad);
    const maxY = Math.max(pad, window.innerHeight - Math.min(height, collapsed ? height : 120) - pad);
    return {
      x: Math.round(Math.min(maxX, Math.max(pad, x))),
      y: Math.round(Math.min(maxY, Math.max(pad, y))),
    };
  }

  function applyDrawerPosition(root) {
    if (!root) return;
    const pos = state.settings.drawerPos;
    const collapsed = root.classList.contains("pe-drawer-collapsed");
    if (pos && Number.isFinite(Number(pos.x)) && Number.isFinite(Number(pos.y))) {
      const clamped = clampDrawerCoords(root, Number(pos.x), Number(pos.y));
      root.style.left = `${clamped.x}px`;
      root.style.top = `${clamped.y}px`;
      root.style.right = "auto";
      root.style.maxHeight = collapsed ? "" : `${Math.max(220, window.innerHeight - clamped.y - 12)}px`;
    } else {
      root.style.left = "";
      root.style.top = "";
      root.style.right = "";
      root.style.maxHeight = "";
    }
  }

  function attachDrawerDrag(root, handleEl, { isFab = false } = {}) {
    if (!root || !handleEl) return;
    let suppressClick = false;

    if (isFab) {
      handleEl.addEventListener("click", (e) => {
        if (suppressClick) {
          suppressClick = false;
          e.preventDefault();
          e.stopImmediatePropagation();
        }
      }, true);
    }

    handleEl.addEventListener("dblclick", (e) => {
      if (e.target.closest("button:not(.pe-fab), a, input, select, textarea")) return;
      if (state.settings.drawerPos) {
        updateSettings({ drawerPos: null }, false);
      }
    });

    handleEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (!isFab && e.target.closest("button, a, input, select, textarea")) return;

      const rect = root.getBoundingClientRect();
      const startClientX = e.clientX;
      const startClientY = e.clientY;
      const offsetX = e.clientX - rect.left;
      const offsetY = e.clientY - rect.top;
      let dragging = false;
      let latestPos = null;

      const onMove = (ev) => {
        const dx = ev.clientX - startClientX;
        const dy = ev.clientY - startClientY;
        if (!dragging && Math.hypot(dx, dy) < 4) return;
        if (!dragging) {
          dragging = true;
          root.classList.add("pe-is-dragging");
        }
        ev.preventDefault();
        const clamped = clampDrawerCoords(root, ev.clientX - offsetX, ev.clientY - offsetY);
        latestPos = clamped;
        root.style.left = `${clamped.x}px`;
        root.style.top = `${clamped.y}px`;
        root.style.right = "auto";
        if (!root.classList.contains("pe-drawer-collapsed")) {
          root.style.maxHeight = `${Math.max(220, window.innerHeight - clamped.y - 12)}px`;
        }
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        activeDragCleanup = null;
        if (dragging) {
          root.classList.remove("pe-is-dragging");
          if (isFab) {
            suppressClick = true;
            setTimeout(() => { suppressClick = false; }, 0);
          }
          if (latestPos) {
            state.settings = { ...state.settings, drawerPos: latestPos };
            safeSendMessage({ type: "UPDATE_SETTINGS", settings: { drawerPos: latestPos } });
          }
        }
      };

      if (activeDragCleanup) activeDragCleanup();
      activeDragCleanup = finish;
      window.addEventListener("pointermove", onMove, { passive: false });
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
    });
  }

  window.addEventListener("resize", () => {
    const root = document.getElementById("pe-trade-copilot");
    if (root) applyDrawerPosition(root);
  });

  function ensureDrawer() {
    let root = document.getElementById("pe-trade-copilot");
    if (!root) {
      root = document.createElement("aside");
      root.id = "pe-trade-copilot";
      root.className = "pe-drawer";
      document.body.appendChild(root);
    }
    renderDrawer(root);
  }

  let transientSummary = null;
  let transientSummaryTimer = null;

  function setTransientSummary(text, { isWarn = false, durationMs = 7000 } = {}) {
    transientSummary = { text, isWarn, expiresAt: Date.now() + durationMs };
    const el = document.getElementById("pe-scored-summary");
    if (el) {
      el.classList.toggle("is-warn", Boolean(isWarn));
      el.textContent = text;
    }
    if (transientSummaryTimer) clearTimeout(transientSummaryTimer);
    transientSummaryTimer = setTimeout(() => {
      transientSummaryTimer = null;
      transientSummary = null;
      updateDrawerSummary();
    }, durationMs);
  }

  function updateDrawerSummary(lastMs, simMs, simTier) {
    const el = document.getElementById("pe-scored-summary");
    if (!el) return;
    if (transientSummary && Date.now() < transientSummary.expiresAt) {
      el.classList.toggle("is-warn", Boolean(transientSummary.isWarn));
      el.textContent = transientSummary.text;
      return;
    }
    el.classList.remove("is-warn");
    const loaded = preview ? findTradeRows().map(row=>evalCache.get(row.dataset.id)) : Array.from(evalCache.values());
    const scored = loaded.filter((r) => r?.ok && (!preview || r.pobMetric));
    const upgrades = scored.filter(isUpgrade).length;
    const deals = scored.filter(isDealGem).length;
    const simNote = simTier && simMs != null ? ` · ⚔ ${simTier} ${simMs} ms` : "";
    el.textContent = `${scored.length} scored · ${upgrades} upgrades${deals ? ` · ${deals} ★ deals` : ""}`;
    if (preview && state.activeBuild) {
      el.textContent = "PoB2 · " + scored.length + "/" + loaded.length + " checked · " + upgrades + " upgrades" +
        (deals ? " · " + deals + " ★ deals" : "");
      if (loaded.length && !upgrades && state.settings.upgradesOnly !== false) {
        el.textContent += " · Load more or uncheck below";
      }
    }
    el.title = lastMs ? `${lastMs} ms${simNote}` : "";
  }

  function renderDrawer(root) {
    syncUpgradeFilter();
    const collapsed = Boolean(state.settings.drawerCollapsed);
    root.classList.toggle("pe-drawer-collapsed", collapsed);

    if (collapsed) {
      root.innerHTML = `
        <button type="button" class="pe-fab" id="peExpandDrawer" title="Click to open · Drag to move · Double-click to reset">
          <span class="pe-fab-dot"></span>
          <span>PoE Engine</span>
        </button>
      `;
      const fab = root.querySelector("#peExpandDrawer");
      attachDrawerDrag(root, fab, { isFab: true });
      fab?.addEventListener("click", () => updateSettings({ drawerCollapsed: false }));
      applyDrawerPosition(root);
      return;
    }

    const b = state.activeBuild;
    const buildsOptions = [
      ...(state.builds || []).map(
        (item) => `<option value="${esc(item.id)}" ${item.id === b?.id ? "selected" : ""}>${esc(item.name)} (${item.slotCount} slots)</option>`
      ),
      `<option value="__swap_poeninja__">+ Switch character on poe.ninja ↗</option>`,
    ].join("");

    const fmtSlotOpt = (slotName) => {
      if (slotName === "Weapon 1 Swap") return "Set II Weapon";
      if (slotName === "Weapon 2 Swap") return "Set II Offhand";
      return slotName;
    };
    const slotOptions = [
      `<option value="">Auto</option>`,
      ...((b?.equippedSlots || []).map((s) => `<option value="${esc(s.slot)}" ${forcedSlot === s.slot ? "selected" : ""}>Force: ${esc(fmtSlotOpt(s.slot))}</option>`)),
    ].join("");

    const hunterListHtml = b
      ? (state.slotRankings || []).slice(0, 10).map((s, idx) => `
          <div class="pe-slot-row">
            <div class="pe-slot-info">
              <div class="pe-slot-title">
                <span class="pe-slot-rank">#${idx + 1}</span>
                <strong>${esc(s.displaySlot || fmtSlotOpt(s.slot))}</strong>
                <span class="pe-slot-item">${esc(s.name)}</span>
              </div>
              <div class="pe-slot-reason">${esc(s.reason)}</div>
              ${s.guideHint ? `<div class="pe-slot-guide">${esc(s.guideHint)}</div>` : ""}
            </div>
            <button type="button" class="pe-search-btn" data-pe-hunt-slot="${esc(s.slot)}" title="Search this slot (Ctrl+click or middle-click for new tab)">Search ↗</button>
          </div>
        `).join("")
      : `<div class="pe-empty-box">Choose <strong>Import Build</strong> or sync from poeengine.com.</div>`;

    const charLvl = Number(b?.level || 0);
    const isLevelingChar = charLvl > 0 && charLvl <= 60;
    const effCurrency = state.settings.hunterBudgetCurrency ?? (isLevelingChar ? "exalted" : "divine");
    const effAmount = state.settings.hunterBudgetAmount ?? 5;
    const enforceMaxLevel = state.settings.enforceMaxLevel !== false;
    const quickPresets = isLevelingChar
      ? [
          { amt: 2, cur: "alch", label: "2 Alch" },
          { amt: 2, cur: "regal", label: "2 Regal" },
          { amt: 5, cur: "exalted", label: "5 Ex" },
          { amt: 2, cur: "chaos", label: "2 Chaos" },
          { amt: 1, cur: "divine", label: "1 Div" },
          { amt: 0, cur: "any", label: "Any" },
        ]
      : [
          { amt: 20, cur: "exalted", label: "20 Ex" },
          { amt: 10, cur: "chaos", label: "10 Chaos" },
          { amt: 1, cur: "divine", label: "1 Div" },
          { amt: 5, cur: "divine", label: "5 Div" },
          { amt: 15, cur: "divine", label: "15 Div" },
          { amt: 0, cur: "any", label: "Any" },
        ];

    const levelFilterRow = charLvl > 0 && charLvl < 90
      ? `<label class="pe-level-toggle"><input type="checkbox" id="peEnforceMaxLevel" ${enforceMaxLevel ? "checked" : ""} /><span>Cap to level (≤ Lv ${charLvl})</span></label>`
      : "";

    const canRefreshChar = Boolean(b?.sourceUrl && /(?:poe\.ninja|pobb\.in)/i.test(b.sourceUrl));
    const guideOptions = [
      `<option value="">None (current gear only)</option>`,
      ...(state.guides || []).map(
        (g) => `<option value="${esc(g.id)}" ${state.settings.activeGuideId === g.id ? "selected" : ""}>${esc(g.name)} (${g.stageCount} stage${g.stageCount === 1 ? "" : "s"})</option>`
      ),
    ].join("");
    const activeGuideFull = (state.guides || []).find((g) => g.id === state.settings.activeGuideId) || null;
    const stageSelectHtml = activeGuideFull && activeGuideFull.stages.length > 1
      ? `<select aria-label="Guide stage" id="peGuideStageSelect" class="pe-select pe-stage-select" title="Leveling stage">
          <option value="auto" ${state.settings.activeGuideStageIdx === null || state.settings.activeGuideStageIdx === undefined ? "selected" : ""}>Auto Stage (${esc(state.activeGuide?.stage?.label || "Match Lv")})</option>
          ${activeGuideFull.stages.map((st) => `<option value="${st.index}" ${state.settings.activeGuideStageIdx === st.index ? "selected" : ""}>${esc(st.label)}${st.skill ? ` · ${esc(st.skill)}` : ""}</option>`).join("")}
        </select>`
      : "";

    const effGoal = resolveEffectiveSearchGoal();
    const effSort = resolveEffectiveSort();
    currentSort = effSort;
    const dealCur = String(state.settings.liveAlertCurrency || "divine");
    const dealAmt = Number(state.settings.liveAlertMaxAmount ?? 10);

    root.innerHTML = `
      <div class="pe-drawer-head" title="Drag to move · Double-click to reset position">
        <div class="pe-brand">
          <span class="pe-drag-grip" aria-hidden="true">⋮⋮</span>
          <img class="pe-brand-gem" src="${chrome.runtime.getURL("icons/icon32.png")}" width="19" height="19" draggable="false" alt="" />
          <div>
            <div class="pe-brand-title" title="${state.wasm ? `Engine v${esc(state.wasm.engineVersion)} · ${Number(state.wasm.templateCount).toLocaleString()} templates` : "Local scoring"}">PoE Engine Trade Copilot</div>
          </div>
        </div>
        <button type="button" class="pe-icon-btn" id="peCollapseDrawer" title="Collapse" aria-label="Collapse">−</button>
      </div>

      <div class="pe-drawer-bar">
        ${b ? `
          <div class="pe-char-row">
            <select id="peBuildSelect" class="pe-select" title="Active character">${buildsOptions}</select>
            ${canRefreshChar ? `<button type="button" id="peRefreshChar" class="pe-icon-btn" title="${b.source === "poe.ninja" ? "Refresh & sync character in background (Ctrl+click to open poe.ninja)" : `Re-fetch latest character from ${esc(b.source)}`}">↻</button>` : ""}
          </div>
          <div class="pe-char-meta">
            <span>${esc(b.ascendancy || b.className || "PoE2")} Lv ${b.level || 95}</span>
            <span>Life ${Math.round(b.stats?.life || 0).toLocaleString()} · ES ${Math.round(b.stats?.energy_shield || 0).toLocaleString()}</span>
          </div>
        ` : `<div class="pe-char-meta pe-warn-text">No active build loaded</div>`}
        <div id="pe-scored-summary" class="pe-summary-line">Ready on ${esc(detectLeagueFromPath())}</div>
        ${preview && b ? `<label class="pe-upgrade-filter" title="PoB2 gain above 0.5% with no severe warnings. Uncheck to show estimates and downgrades.">
          <input type="checkbox" id="peUpgradesOnly" ${state.settings.upgradesOnly !== false ? "checked" : ""}> Verified upgrades only
        </label>` : ""}
        <div id="pe-action-banner" class="pe-action-banner" hidden></div>
      </div>

      <label class="pe-sort-bar">
        <span>Sort</span>
        <select id="peSortSelect" class="pe-select">
          <option value="value" ${effSort === "value" ? "selected" : ""}>Best Deals (Value)</option>
          <option value="upgrade" ${effSort === "upgrade" ? "selected" : ""}>Best Upgrade %</option>
          <option value="sim" ${effSort === "sim" ? "selected" : ""}>Best Combat Sim</option>
          <option value="dps" ${effSort === "dps" ? "selected" : ""}>Best DPS %</option>
          <option value="ehp" ${effSort === "ehp" ? "selected" : ""}>Best EHP %</option>
          <option value="none" ${effSort === "none" ? "selected" : ""}>Trade Default</option>
        </select>
      </label>
      <details id="peScoring">
        <summary>Scoring <span id="peScoringSummary"></span></summary>
        <div class="pe-controls-grid">
          <label class="pe-field">
            <span>Focus</span>
            <select id="peModeSelect" class="pe-select">
              <option value="balanced" ${state.settings.mode === "balanced" ? "selected" : ""}>Balanced</option>
              <option value="dps" ${state.settings.mode === "dps" ? "selected" : ""}>Boss DPS</option>
              <option value="hc" ${state.settings.mode === "hc" ? "selected" : ""}>HC Survival</option>
            </select>
          </label>
          <label class="pe-field">
            <span>Combat Sim</span>
            <select id="peSimTierSelect" class="pe-select" title="Simulated encounter difficulty">
              <option value="auto" ${(state.settings.combatSimTier || "auto") === "auto" ? "selected" : ""}>Auto (${esc(state.autoTierLabel || "by Lv")})</option>
              <option value="t15" ${state.settings.combatSimTier === "t15" ? "selected" : ""}>T15 Juiced</option>
              <option value="early" ${state.settings.combatSimTier === "early" ? "selected" : ""}>Early Maps</option>
              <option value="campaign" ${state.settings.combatSimTier === "campaign" ? "selected" : ""}>Campaign</option>
              <option value="uber" ${state.settings.combatSimTier === "uber" ? "selected" : ""}>Pinnacle Uber</option>
              <option value="off" ${state.settings.combatSimTier === "off" ? "selected" : ""}>Off</option>
            </select>
          </label>
          <label class="pe-field">
            <span>Slot</span>
            <select id="peSlotOverride" class="pe-select">${slotOptions}</select>
          </label>
          ${(state.guides || []).length ? `
            <label class="pe-field pe-field-full">
              <span>Guide</span>
              <select id="peGuideSelect" class="pe-select">${guideOptions}</select>
              ${stageSelectHtml}
            </label>
          ` : ""}
        </div>
      </details>

      <div class="pe-tabs">
        <button type="button" class="pe-tab ${activeDrawerTab === "hunter" ? "is-active" : ""}" data-pe-tab="hunter">Weakest Slots</button>
        <button type="button" class="pe-tab ${activeDrawerTab === "import" ? "is-active" : ""}" data-pe-tab="import">Import Build</button>
        <button type="button" class="pe-tab ${activeDrawerTab === "settings" ? "is-active" : ""}" data-pe-tab="settings">Rates & Deals</button>
      </div>

      <div class="pe-tab-body" ${activeDrawerTab === "hunter" ? "" : "hidden"}>
        <div class="pe-goal-row" title="Choose between cheapest big upgrades vs strongest item under your Max price">
          <button type="button" class="pe-goal-btn ${effGoal === "deals" ? "is-active" : ""}" data-pe-goal="deals" title="Cheapest big upgrades (e.g. +40% for 1 Ex beats +45% for 5 Ex). Searches lowest price above upgrade floor + sorts by Deal Value.">Best Deals</button>
          <button type="button" class="pe-goal-btn ${effGoal === "best" ? "is-active" : ""}" data-pe-goal="best" title="Purely the strongest upgrade under your Max price. Pulls highest DPS/Sum from GGG when >30 matches + sorts by Upgrade %.">Max Upgrade</button>
        </div>
        <div class="pe-budget-bar">
          <label for="peBudgetAmt">Max price</label>
          <input type="number" id="peBudgetAmt" required class="pe-num-input pe-budget-num" min="0.01" step="any" max="9999" value="${effAmount > 0 ? effAmount : 5}" ${effCurrency === "any" ? "disabled" : ""} />
          <select id="peBudgetCur" aria-label="Price currency" class="pe-select pe-budget-cur">
            ${CURRENCY_OPTIONS.map(([id, lbl]) => `<option value="${id}" ${effCurrency === id ? "selected" : ""}>${lbl}</option>`).join("")}
          </select>
        </div>
        <div class="pe-budget-row">
          ${quickPresets.map((p) => `<button type="button" class="pe-chip-btn ${effCurrency === p.cur && (p.cur === "any" || effAmount === p.amt) ? "is-active" : ""}" data-pe-preset-amt="${p.amt}" data-pe-preset-cur="${p.cur}">${p.label}</button>`).join("")}
        </div>
        <div class="pe-hunt-filters">
          ${levelFilterRow}
          <label class="pe-level-toggle" title="Keep Instant Buyout for slot searches and Loosen Filter">
            <input type="checkbox" id="peInstantBuyout" ${instantBuyout ? "checked" : ""} />
            <span>Instant Buyout</span>
          </label>
        </div>
        <div class="pe-slot-list">${hunterListHtml}</div>
      </div>

      <div class="pe-tab-body" ${activeDrawerTab === "import" ? "" : "hidden"}>
        <textarea id="peImportInput" class="pe-textarea" rows="3" placeholder="Paste PoB2 share code, pobb.in link, or poe.ninja character URL..."></textarea>
        <div class="pe-btn-row">
          <button type="button" id="peImportSubmit" class="pe-primary-btn">Import Character</button>
          <a class="pe-link-btn" href="https://poe.ninja/account" target="_blank" rel="noopener">poe.ninja ↗</a>
        </div>
        <div id="peImportStatus" class="pe-status-msg"></div>
      </div>

      <div class="pe-tab-body" ${activeDrawerTab === "settings" ? "" : "hidden"}>
        <div class="pe-settings-stack">
          <div class="pe-help-note"><strong>★ DEAL</strong> uses these limits and excludes high-severity warnings.</div>
          <label class="pe-setting-row">
            <span>Exalted per 1 Divine</span>
            <input type="number" id="peExRate" class="pe-num-input" min="1" max="2000" value="${Number(state.settings.exPerDivine || 150)}" />
          </label>
          <label class="pe-setting-row">
            <span>Chaos per 1 Divine</span>
            <input type="number" id="peChaosRate" class="pe-num-input" min="1" max="2000" value="${Number(state.settings.chaosPerDivine || 45)}" />
          </label>
          <label class="pe-setting-row">
            <span>★ Deal min upgrade (%)</span>
            <input type="number" id="peDealMinPct" class="pe-num-input" min="1" max="100" value="${Number(state.settings.liveAlertMinPct || 5)}" />
          </label>
          <div class="pe-setting-row">
            <span>★ Deal max price</span>
            <div class="pe-deal-price-inputs">
              <input type="number" id="peDealMaxAmt" class="pe-num-input" min="0" max="5000" value="${dealAmt}" />
              <select id="peDealMaxCur" class="pe-select">
                ${CURRENCY_OPTIONS.filter(([id]) => id !== "any" && id !== "relative").map(([id, lbl]) => `<option value="${id}" ${dealCur === id ? "selected" : ""}>${lbl}</option>`).join("")}
              </select>
            </div>
          </div>
          <button type="button" id="peSaveSettings" class="pe-primary-btn">Apply & Rescore Page</button>
        </div>
      </div>
    `;

    bindScoringPanel(root);
    bindDrawerEvents(root);
    applyDrawerPosition(root);
    updateDrawerSummary();
    updateActionBanner();
  }

  function bindDrawerEvents(root) {
    attachDrawerDrag(root, root.querySelector(".pe-drawer-head"), { isFab: false });
    root.querySelector("#peCollapseDrawer")?.addEventListener("click", () => updateSettings({ drawerCollapsed: true }));

    root.querySelector("#peBuildSelect")?.addEventListener("change", async (e) => {
      if (e.target.value === "__swap_poeninja__") {
        e.target.value = state.activeBuild?.id || "";
        window.open("https://poe.ninja/account", "_blank", "noopener");
        return;
      }
      const resp = await safeSendMessage({ type: "SELECT_BUILD", id: e.target.value });
      if (resp?.ok) {
        forcedSlot = "";
        state = { ...state, ...resp };
        invalidateScores();
        ensureDrawer();
        queueVisibleRows(true);
      }
    });

    root.querySelector("#peUpgradesOnly")?.addEventListener("change", e => {
      updateSettings({upgradesOnly:e.target.checked});
      syncUpgradeFilter();
    });

    root.querySelector("#peSortSelect")?.addEventListener("change", async (e) => {
      const nextSort = e.target.value;
      applyRowSort(nextSort);
      await updateSettings({ autoSort: nextSort }, false);
    });

    root.querySelectorAll("[data-pe-goal]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const goal = btn.getAttribute("data-pe-goal");
        const nextSort = goal === "deals" ? "value" : "upgrade";
        currentSort = nextSort;
        await updateSettings({ searchGoal: goal, autoSort: nextSort }, false);
        applyRowSort(nextSort);
      });
    });

    root.querySelector("#peModeSelect")?.addEventListener("change", async (e) => {
      await updateSettings({ mode: e.target.value }, true);
    });

    root.querySelector("#peSimTierSelect")?.addEventListener("change", async (e) => {
      await updateSettings({ combatSimTier: e.target.value }, true);
    });

    root.querySelector("#peSlotOverride")?.addEventListener("change", (e) => {
      forcedSlot = e.target.value;
      invalidateScores();
      queueVisibleRows(true);
    });

    root.querySelectorAll("[data-pe-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeDrawerTab = btn.getAttribute("data-pe-tab");
        renderDrawer(root);
      });
    });

    root.querySelector("#peRefreshChar")?.addEventListener("click", async (e) => {
      if ((e.ctrlKey || e.metaKey || e.shiftKey) && state.activeBuild?.source === "poe.ninja" && state.activeBuild?.sourceUrl) {
        const base = String(state.activeBuild.sourceUrl).replace(/#.*$/, "");
        window.open(base, "_blank", "noopener");
        return;
      }
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = "…";
      setTransientSummary("↻ Refreshing character in background...", { isWarn: false, durationMs: 25000 });
      try {
        const resp = await safeSendMessage({ type: "REFRESH_ACTIVE_BUILD" });
        if (contextDead) return;
        if (resp?.ok) {
          const lvl = resp.build?.level ? ` Lv ${resp.build.level}` : "";
          const name = resp.build?.name || "character";
          if (resp.onCooldown) {
            const note = resp.cooldownNote || `poe.ninja cooldown${resp.lastFetched ? ` (fetched ${resp.lastFetched})` : ""}`;
            setTransientSummary(`⏳ ${note} - using latest snapshot`, { isWarn: true, durationMs: 9000 });
          } else if (resp.refreshed) {
            setTransientSummary(`✓ Refreshed ${name}${lvl} from poe.ninja`, { isWarn: false, durationMs: 5500 });
          } else {
            const fetchedPart = resp.lastFetched ? ` (fetched ${resp.lastFetched})` : "";
            setTransientSummary(`✓ Synced ${name}${lvl}${fetchedPart}`, { isWarn: false, durationMs: 5000 });
          }
          if (!resp.build?.updatedAt || state.activeBuild?.updatedAt !== resp.build.updatedAt) {
            await initState(true);
          }
        } else if (resp?.openedForLogin) {
          setTransientSummary(`⚠ ${resp.error || "Sign in to poe.ninja in the opened tab."}`, { isWarn: true, durationMs: 12000 });
        } else if (resp?.needsPageSync && resp.syncUrl) {
          const base = String(resp.syncUrl).replace(/#.*$/, "");
          window.open(`${base}#pe_auto_sync=1`, "_blank", "noopener");
          setTransientSummary("Opened poe.ninja tab to auto-sync latest character...", { isWarn: true, durationMs: 8000 });
        } else {
          setTransientSummary(`⚠ ${resp?.error || "Refresh failed"}`, { isWarn: true, durationMs: 8000 });
        }
      } finally {
        btn.disabled = false;
        btn.textContent = "↻";
      }
    });

    root.querySelector("#peGuideSelect")?.addEventListener("change", async (e) => {
      await updateSettings({ activeGuideId: e.target.value, activeGuideStageIdx: null }, true);
      await initState(true);
    });

    root.querySelector("#peGuideStageSelect")?.addEventListener("change", async (e) => {
      const val = e.target.value === "auto" ? null : Number(e.target.value);
      await updateSettings({ activeGuideStageIdx: val }, true);
      await initState(true);
    });

    root.querySelector("#peBudgetAmt")?.addEventListener("change", async (e) => {
      const input = e.target;
      if (!input.value || !input.reportValidity()) {
        input.value = state.settings.hunterBudgetAmount || 5;
        return;
      }
      const amt = input.valueAsNumber;
      const currency = root.querySelector("#peBudgetCur").value;
      // Do not tear down the next button between pointerdown and click on blur.
      state.settings.hunterBudgetAmount = amt;
      root.querySelectorAll("[data-pe-preset-amt]").forEach((btn) => {
        btn.classList.toggle("is-active", btn.dataset.pePresetCur === currency && Number(btn.dataset.pePresetAmt) === amt);
      });
      await safeSendMessage({ type: "UPDATE_SETTINGS", settings: { hunterBudgetAmount: amt } });
    });

    root.querySelector("#peBudgetCur")?.addEventListener("change", async (e) => {
      const cur = e.target.value;
      const amt = cur === "any" ? 0 : Number(state.settings.hunterBudgetAmount || 5);
      await updateSettings({ hunterBudgetCurrency: cur, hunterBudgetAmount: amt }, false);
    });

    root.querySelectorAll("[data-pe-preset-cur]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const amt = Number(btn.getAttribute("data-pe-preset-amt") || 0);
        const cur = btn.getAttribute("data-pe-preset-cur") || "any";
        await updateSettings({ hunterBudgetAmount: amt, hunterBudgetCurrency: cur }, false);
      });
    });

    root.querySelector("#peInstantBuyout")?.addEventListener("change", e => setInstantBuyout(e.target.checked));
    root.querySelector("#peEnforceMaxLevel")?.addEventListener("change", async (e) => {
      await updateSettings({ enforceMaxLevel: Boolean(e.target.checked) }, false);
    });

    const runSlotSearch = async (btn, openInNewTab) => {
      if (!root.querySelector("#peBudgetAmt").reportValidity()) return;
      adoptSelectedStatus();
      const slot = btn.getAttribute("data-pe-hunt-slot");
      const charLvl = Number(state.activeBuild?.level || 0);
      const isLeveling = charLvl > 0 && charLvl <= 60;
      const priceCurrency = state.settings.hunterBudgetCurrency ?? (isLeveling ? "exalted" : "divine");
      const maxPrice = priceCurrency === "any"
        ? 0
        : Number(root.querySelector("#peBudgetAmt")?.value || state.settings.hunterBudgetAmount || 5);
      const enforceLvl = state.settings.enforceMaxLevel !== false;
      const searchGoal = resolveEffectiveSearchGoal();
      const league = detectLeagueFromPath();
      const requestEpoch = epoch;
      btn.disabled = true;
      btn.textContent = preview ? "Testing…" : "...";
      try {
        const resp = await safeSendMessage({
          type: "BUILD_SLOT_SEARCH_URL",
          instantBuyout: instantBuyout === true,
          slot,
          league,
          maxPrice,
          priceCurrency,
          enforceMaxLevel: enforceLvl,
          relaxFactor: 1.0,
          searchGoal,
          mode: state.settings.mode,
        });
        if (epoch !== requestEpoch || contextDead) return;
        if (resp?.ok && resp.url) {
          if (!openInNewTab) {
            saveLastHunt({
              slot,
              league,
              maxPrice,
              priceCurrency,
              enforceMaxLevel: enforceLvl,
              searchGoal,
              relaxFactor: resp.relaxFactor || 1.0,
              recommendedGggSort: resp.recommendedGggSort || null,
              url: resp.url,
              ts: Date.now(),
              gggSorted: false,
            });
            window.location.assign(resp.url);
          } else {
            window.open(resp.url, "_blank", "noopener");
          }
        } else if (resp?.error) {
          setTransientSummary(`⚠ ${resp.error}`, { isWarn: true, durationMs: 6000 });
        }
      } finally {
        btn.disabled = false;
        btn.textContent = "Search ↗";
      }
    };

    root.querySelectorAll("[data-pe-hunt-slot]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        const newTab = Boolean(e.ctrlKey || e.metaKey || e.shiftKey);
        runSlotSearch(btn, newTab);
      });
      btn.addEventListener("auxclick", (e) => {
        if (e.button === 1) {
          e.preventDefault();
          runSlotSearch(btn, true);
        }
      });
    });

    root.querySelector("#peImportSubmit")?.addEventListener("click", async () => {
      const input = root.querySelector("#peImportInput")?.value || "";
      const status = root.querySelector("#peImportStatus");
      if (status) status.textContent = "Importing & parsing build...";
      try {
        const resp = await safeSendMessage({ type: "IMPORT_BUILD", input });
        if (!resp?.ok) throw new Error(resp?.error || "Import failed.");
        const refreshed = await safeSendMessage({ type: "GET_STATE" });
        if (refreshed?.ok) state = { ...state, ...refreshed };
        activeDrawerTab = "hunter";
        invalidateScores();
        renderDrawer(root);
        queueVisibleRows(true);
      } catch (err) {
        if (status) status.textContent = `⚠ ${err?.message || "Import failed"}`;
      }
    });

    root.querySelector("#peSaveSettings")?.addEventListener("click", async () => {
      const exPerDivine = Math.max(1, Number(root.querySelector("#peExRate")?.value || 150));
      const chaosPerDivine = Math.max(1, Number(root.querySelector("#peChaosRate")?.value || 45));
      const liveAlertMinPct = Math.max(1, Number(root.querySelector("#peDealMinPct")?.value || 5));
      const liveAlertMaxAmount = Math.max(0, Number(root.querySelector("#peDealMaxAmt")?.value || 0));
      const liveAlertCurrency = root.querySelector("#peDealMaxCur")?.value || "divine";
      await updateSettings(
        { exPerDivine, chaosPerDivine, liveAlertMinPct, liveAlertMaxAmount, liveAlertCurrency },
        true
      );
    });
  }

  async function updateSettings(patch, rescore = false) {
    state.settings = { ...state.settings, ...patch };
    await safeSendMessage({ type: "UPDATE_SETTINGS", settings: patch });
    ensureDrawer();
    if (rescore && !contextDead) {
      invalidateScores();
      queueVisibleRows(true);
    }
  }

  // Listen for passively intercepted /api/trade2/fetch/ items from trade-intercept.js
  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || msg.source !== "poe-engine-trade-intercept" || msg.type !== "POE_ENGINE_TRADE_FETCH") {
      return;
    }
    if (Array.isArray(msg.items)) {
      for (const entry of msg.items) {
        if (entry?.id) {
          preview?.invalidate(entry.id);
          if (preview) {
            evalCache.delete(entry.id);
            const row = document.querySelector('.resultset .row[data-id="'+CSS.escape(entry.id)+'"]');
            row?.querySelector(".pe-trade-strip")?.remove();
            row?.classList.remove("pe-trade-row-gem","pe-verified-upgrade");
          }
          apiCache.set(entry.id, entry);
          pendingIds.add(entry.id);
        }
      }
      scheduleBatchFlush();
    }
  });

  // Refresh if user updates build or scoring settings from popup or another tab
  const SCORING_SETTING_KEYS = [
    "mode", "combatSimTier", "exPerDivine", "chaosPerDivine",
    "liveAlertMinPct", "liveAlertMaxAmount", "liveAlertCurrency",
    "activeGuideId", "activeGuideStageIdx",
  ];
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (contextDead || area !== "local") return;
      if (changes[INSTANT_BUYOUT]) setInstantBuyout(changes[INSTANT_BUYOUT].newValue === true, false);
      if (changes[SCORING_OPEN]) {
        scoringOpen = changes[SCORING_OPEN].newValue === true;
        const panel = document.getElementById("peScoring");
        if (panel) panel.open = scoringOpen;
      }
      if (changes[OPEN_LISTINGS]) {
        openListings = new Set(changes[OPEN_LISTINGS].newValue || []);
      }
      if (changes.pe_trade_builds_v1 || changes.pe_trade_active_id_v1) {
        initState(true);
        return;
      }
      if (changes.pe_trade_settings_v1) {
        const prev = changes.pe_trade_settings_v1.oldValue || {};
        const next = changes.pe_trade_settings_v1.newValue || {};
        const scoringChanged = SCORING_SETTING_KEYS.some((k) => prev[k] !== next[k]);
        if (scoringChanged) {
          initState(true);
        } else {
          state.settings = { ...state.settings, ...next };
          const root = document.getElementById("pe-trade-copilot");
          if (root && !root.classList.contains("pe-is-dragging")) {
            if (
              Boolean(prev.drawerCollapsed) !== Boolean(next.drawerCollapsed) ||
              prev.upgradesOnly !== next.upgradesOnly ||
              prev.autoSort !== next.autoSort ||
              prev.searchGoal !== next.searchGoal
            ) {
              currentSort = resolveEffectiveSort();
              ensureDrawer();
            } else {
              applyDrawerPosition(root);
            }
          }
        }
      }
    });
  } catch {}

  async function initState(forceRescore = false) {
    if (document.readyState === "loading") return;
    const version = ++epoch;
    if (preview && forceRescore) {preview.reset(); clearComparisons();}
    const resp = await safeSendMessage({ type: "GET_STATE" });
    if (preview && version !== epoch) return;
    if (preview && !resp?.ok) return;
    if (resp?.ok) {
      if (state.activeBuild?.id !== resp.activeBuild?.id) forcedSlot = "";
      state = { ...state, ...resp };
    }
    currentSort = resolveEffectiveSort();
    ensureDrawer();
    if (contextDead) return;
    if (forceRescore) evalCache.clear();
    preview?.start(state.activeBuild?.pobCode);
    queueVisibleRows(forceRescore);
    inspectHuntResults();
  }

  // Watch `.resultset` dynamically for new search results, pagination, and live search updates
  const domObserver = new MutationObserver((mutations) => {
    let sawRow = false;
    let sawHeader = false;
    for (const m of mutations) {
      if (preview && m.type === "attributes" && m.target.matches(".resultset .row")) {
        m.target.classList.remove("pe-verified-upgrade","pe-trade-row-gem");
        m.target.querySelector(".pe-trade-strip")?.remove();
        sawRow = true;
      }
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.matches?.(".row[data-id]") || node.querySelector?.(".row[data-id]")) {
          sawRow = true;
        }
        if (
          node.matches?.(".resultset-header, .row-total, .results h3") ||
          node.querySelector?.(".resultset-header, .row-total, .results h3")
        ) {
          sawHeader = true;
        }
      }
    }
    if (preview && (sawRow || mutations.some(m => m.removedNodes.length))) preview.prune();
    if (sawRow) queueVisibleRows(false);
    if (sawHeader) inspectHuntResults();
  });

  domObserver.observe(document, {
    childList: true,
    subtree: true,
    ...(preview ? { attributeFilter: ["data-id"] } : {}),
  });

  function adoptSelectedStatus() {
    if (instantBuyout == null && [...document.querySelectorAll("select option:checked,.multiselect__single")].some(isInstantOption)) {
      setInstantBuyout(true);
    }
  }
  // Capture complete item copies from the first Trade response, even when
  // it arrives before the drawer can mount. DOM-only rows cannot be verified.
  function mount() {
    restoreView().then(() => initState(false));
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount, {once:true});
  else mount();
})();
