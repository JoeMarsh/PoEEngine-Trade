// MV3 Service Worker for PoE Engine Trade Copilot.
// Hosts a single warm `poe2_accel.wasm` instance shared across all `/trade2` tabs and popup,
// handles local character storage, and performs user-triggered pobb.in / poe.ninja fetches.

import { instantiateWasmAccel } from "./lib/wasm-accel.js";
import {
  buildProfileFromPob,
  classifyImportInput,
  extractPobCodeFromNinjaHtml,
  fetchPobbinCode,
} from "./lib/pob-codec.js";
import { attachCombatSimBatch, evaluateListingForBuild } from "./lib/item-analyzer.js";
import {
  buildUpgradeSearchUrl,
  DEFAULT_POE2_LEAGUES,
  rankSlotsForUpgrade,
} from "./lib/trade-search.js";
import {
  extractTargetGuideFromBuild,
  extractTargetGuideFromPoeEngine,
  selectGuideStageForLevel,
} from "./lib/guide-matcher.js";

const STORAGE_KEYS = {
  BUILDS: "pe_trade_builds_v1",
  ACTIVE_ID: "pe_trade_active_id_v1",
  GUIDES: "pe_trade_guides_v1",
  SETTINGS: "pe_trade_settings_v1",
};

const DEFAULT_SETTINGS = Object.freeze({
  mode: "balanced",       // balanced | dps | hc
  combatSimTier: "auto",  // auto | t15 | early | campaign | uber | off
  exPerDivine: 150,
  chaosPerDivine: 45,
  league: DEFAULT_POE2_LEAGUES[0],
  liveAlertMinPct: 5,
  liveAlertMaxAmount: 10,
  liveAlertCurrency: "divine",
  hunterBudgetAmount: null,
  hunterBudgetCurrency: null,
  enforceMaxLevel: true,
  activeGuideId: "",
  activeGuideStageIdx: null,
  drawerCollapsed: false,
  drawerPos: null,        // { x, y } viewport coords or null for default top-right
  autoSort: "none",       // none | upgrade | value | dps | ehp
});

let accelPromise = null;
let wasmMetaCache = null;

async function getWasmAccel() {
  if (!accelPromise) {
    accelPromise = (async () => {
      const wasmUrl = chrome.runtime.getURL("wasm/poe2_accel.wasm");
      const resp = await fetch(wasmUrl);
      if (!resp.ok) {
        throw new Error(`Failed to load bundled poe2_accel.wasm (${resp.status})`);
      }
      const bytes = new Uint8Array(await resp.arrayBuffer());
      const handle = await instantiateWasmAccel(bytes);

      try {
        const mfResp = await fetch(chrome.runtime.getURL("wasm/wasm-manifest.json"));
        if (mfResp.ok) wasmMetaCache = await mfResp.json();
      } catch {
        wasmMetaCache = null;
      }

      return handle;
    })().catch((err) => {
      accelPromise = null;
      throw err;
    });
  }
  return accelPromise;
}

async function readStorage() {
  const data = await chrome.storage.local.get([
    STORAGE_KEYS.BUILDS,
    STORAGE_KEYS.ACTIVE_ID,
    STORAGE_KEYS.GUIDES,
    STORAGE_KEYS.SETTINGS,
  ]);
  const builds = Array.isArray(data[STORAGE_KEYS.BUILDS]) ? data[STORAGE_KEYS.BUILDS] : [];
  const activeId = data[STORAGE_KEYS.ACTIVE_ID] || (builds[0]?.id ?? "");
  const guides = Array.isArray(data[STORAGE_KEYS.GUIDES]) ? data[STORAGE_KEYS.GUIDES] : [];
  const rawSettings = data[STORAGE_KEYS.SETTINGS] || {};
  // Migrate legacy liveAlertMaxDiv gracefully
  const migrated = { ...rawSettings };
  if (migrated.liveAlertMaxAmount === undefined && migrated.liveAlertMaxDiv !== undefined) {
    migrated.liveAlertMaxAmount = Number(migrated.liveAlertMaxDiv);
    migrated.liveAlertCurrency = "divine";
  }
  const settings = { ...DEFAULT_SETTINGS, ...migrated };
  return { builds, activeId, guides, settings };
}

async function upsertGuide(guide) {
  if (!guide || !guide.id) return null;
  const { guides } = await readStorage();
  const idx = guides.findIndex((g) => g.id === guide.id);
  if (idx >= 0) guides.splice(idx, 1);
  guides.unshift(guide);
  await chrome.storage.local.set({ [STORAGE_KEYS.GUIDES]: guides.slice(0, 15) });
  return guide;
}

function resolveActiveGuideStage(guides, builds, activeBuild, settings, accel) {
  const gid = String(settings?.activeGuideId || "");
  if (!gid) return { guide: null, stage: null, stageIndex: -1 };
  let guide = guides.find((g) => g.id === gid) || null;
  if (!guide && gid.startsWith("guide_build_")) {
    const bid = gid.slice("guide_build_".length);
    const b = builds.find((x) => x.id === bid);
    if (b) guide = extractTargetGuideFromBuild(b, accel);
  }
  if (!guide) return { guide: null, stage: null, stageIndex: -1 };
  const picked = selectGuideStageForLevel(
    guide,
    activeBuild?.level || 95,
    settings?.activeGuideStageIdx
  );
  return { guide, stage: picked?.stage || null, stageIndex: picked?.index ?? -1 };
}

async function writeBuilds(builds, activeId) {
  const capped = builds.slice(0, 20);
  await chrome.storage.local.set({
    [STORAGE_KEYS.BUILDS]: capped,
    [STORAGE_KEYS.ACTIVE_ID]: activeId || (capped[0]?.id ?? ""),
  });
}

async function upsertBuildProfile(profile) {
  const { builds } = await readStorage();
  const idx = builds.findIndex(
    (b) =>
      b.id === profile.id ||
      (profile.sourceUrl && b.sourceUrl && b.sourceUrl === profile.sourceUrl) ||
      (profile.source === "poeengine" && b.source === "poeengine" && b.name === profile.name)
  );
  if (idx >= 0) {
    profile.id = builds[idx].id;
    builds.splice(idx, 1);
  }
  builds.unshift(profile);
  await writeBuilds(builds, profile.id);
  return profile;
}

async function fetchPoeNinjaPob(url) {
  const resp = await fetch(url, { cache: "no-store" });
  if (!resp.ok) {
    throw new Error(`Could not fetch poe.ninja character page (HTTP ${resp.status}).`);
  }
  const html = await resp.text();
  const hit = extractPobCodeFromNinjaHtml(html);
  if (!hit) {
    throw new Error(
      "Could not find a PoB2 code on that poe.ninja page directly. Open the character page in Chrome and click 'Sync to PoE Engine', or copy the PoB code from poe.ninja."
    );
  }
  if (hit.kind === "pobbin") {
    return fetchPobbinCode(hit.id);
  }
  return hit.value;
}

async function handleImportBuild(msg) {
  const rawInput = String(msg.input || msg.pobCode || "").trim();
  const meta = {
    name: msg.name || "",
    source: msg.source || "pob",
    sourceUrl: msg.sourceUrl || "",
    id: msg.id || "",
    ascendancy: msg.ascendancy || "",
    mainSkill: msg.mainSkill || "",
  };

  let pobOrXml = rawInput;
  const kind = classifyImportInput(rawInput);

  if (kind.kind === "empty") {
    throw new Error("Paste a PoB2 share code, pobb.in link, or poe.ninja character URL.");
  } else if (kind.kind === "pobbin") {
    pobOrXml = await fetchPobbinCode(kind.id);
    meta.source = meta.source === "pob" ? "pobb.in" : meta.source;
    meta.sourceUrl = kind.url;
  } else if (kind.kind === "poeninja") {
    pobOrXml = await fetchPoeNinjaPob(kind.url);
    meta.source = "poe.ninja";
    meta.sourceUrl = kind.url;
    if (!meta.name) meta.name = kind.character;
  }

  const profile = await buildProfileFromPob(pobOrXml, meta);
  const saved = await upsertBuildProfile(profile);

  const accel = await getWasmAccel();
  const slotRankings = rankSlotsForUpgrade(accel, saved);

  return {
    ok: true,
    build: saved,
    slotRankings,
  };
}

async function handleGetState() {
  const { builds, activeId, guides, settings } = await readStorage();
  const activeBuild = builds.find((b) => b.id === activeId) || builds[0] || null;
  const accel = await getWasmAccel();
  const slotRankings = activeBuild ? rankSlotsForUpgrade(accel, activeBuild) : [];
  const { guide: activeGuide, stage: activeGuideStage, stageIndex: activeGuideStageIdx } =
    resolveActiveGuideStage(guides, builds, activeBuild, settings, accel);

  // Combine PoE Engine multi-stage guides + saved PoB2 builds as selectable Target Guides
  const availableGuides = [
    ...guides.map((g) => ({
      id: g.id,
      name: g.name,
      source: g.source,
      stageCount: g.stages?.length || 1,
      stages: (g.stages || []).map((s, idx) => ({ index: idx, level: s.level, label: s.label, skill: s.skill })),
    })),
    ...builds
      .filter((b) => b.id !== activeBuild?.id)
      .map((b) => ({
        id: `guide_build_${b.id}`,
        name: `${b.name} (Build Target)`,
        source: b.source || "pob",
        stageCount: 1,
        stages: [{ index: 0, level: b.level || 95, label: `Target (Lv ${b.level || 95})`, skill: b.mainSkill || "" }],
      })),
  ];

  // Attach guide slot target hint onto each ranked slot when a Target Guide stage is active
  const enrichedRankings = slotRankings.map((s) => {
    const gSlot = activeGuideStage?.gearSlots?.find((g) => g.slot === s.slot);
    const earlyUniq = (activeGuideStage?.tradeEarlyUniques || []).find((u) => u.slot === s.slot);
    let guideHint = "";
    if (gSlot) {
      guideHint = gSlot.rarity === "UNIQUE"
        ? `Guide unique: ${gSlot.name}`
        : (gSlot.tradeSummary || `Guide target: ${gSlot.base || gSlot.slot}`);
    } else if (earlyUniq) {
      guideHint = `Guide early unique: ${earlyUniq.name}`;
    }
    return { ...s, guideHint };
  });

  return {
    ok: true,
    activeBuild,
    builds: builds.map((b) => ({
      id: b.id,
      name: b.name,
      ascendancy: b.ascendancy,
      level: b.level,
      mainSkill: b.mainSkill,
      source: b.source,
      sourceUrl: b.sourceUrl,
      updatedAt: b.updatedAt,
      slotCount: b.equippedSlots?.length || 0,
    })),
    guides: availableGuides,
    activeGuide: activeGuide
      ? {
          id: activeGuide.id,
          name: activeGuide.name,
          stageIndex: activeGuideStageIdx,
          stage: activeGuideStage
            ? {
                level: activeGuideStage.level,
                label: activeGuideStage.label,
                skill: activeGuideStage.skill,
                tradeEarlyUniques: activeGuideStage.tradeEarlyUniques || [],
              }
            : null,
        }
      : null,
    settings,
    slotRankings: enrichedRankings,
    wasm: {
      version: accel.version,
      templateCount: accel.templateCount,
      hasCombatSim: Boolean(accel.hasCombatSim),
      engineVersion: wasmMetaCache?.engineVersion || "3.2.0",
      accelSha256: wasmMetaCache?.accelSha256 || "",
    },
  };
}

async function handleEvalBatch(msg) {
  const { builds, activeId, guides, settings } = await readStorage();
  const activeBuild = builds.find((b) => b.id === activeId) || builds[0] || null;
  if (!activeBuild) {
    return { ok: false, noBuild: true, error: "Import a character build first." };
  }

  const accel = await getWasmAccel();
  const { stage: guideStage } = resolveActiveGuideStage(guides, builds, activeBuild, settings, accel);
  const listings = Array.isArray(msg.listings) ? msg.listings : [];
  const opts = {
    mode: msg.mode || settings.mode,
    combatSimTier: msg.combatSimTier || settings.combatSimTier || "auto",
    exPerDivine: Number(msg.exPerDivine || settings.exPerDivine || 150),
    chaosPerDivine: Number(msg.chaosPerDivine || settings.chaosPerDivine || 45),
    forcedSlot: msg.forcedSlot || "",
    guideStage,
    deferCombatSim: true,
  };

  const results = {};
  const okItems = [];
  const t0 = performance.now();
  for (const listing of listings) {
    if (!listing || !listing.id) continue;
    try {
      const r = evaluateListingForBuild(accel, listing, activeBuild, opts);
      results[listing.id] = r;
      if (r?.ok) okItems.push(r);
    } catch (err) {
      results[listing.id] = { ok: false, id: listing.id, error: err?.message || String(err) };
    }
  }
  const simInfo = attachCombatSimBatch(accel, activeBuild, okItems, {
    mode: opts.mode,
    combatSimTier: opts.combatSimTier,
  });
  const totalMs = Number((performance.now() - t0).toFixed(2));
  return {
    ok: true,
    activeBuildId: activeBuild.id,
    results,
    count: Object.keys(results).length,
    totalMs,
    simMs: simInfo.elapsedMs,
    simTier: simInfo.tier?.label || null,
  };
}

async function handleEvalSingle(msg) {
  const { builds, activeId, settings } = await readStorage();
  const activeBuild = builds.find((b) => b.id === activeId) || builds[0] || null;
  const accel = await getWasmAccel();

  // Support quick Ctrl+C vs Ctrl+C item comparison even when no full PoB build is imported
  let profile = activeBuild;
  if (!profile) {
    profile = {
      id: "quick_compare",
      name: "Quick Compare",
      stats: { is_attack: msg.damageMode === "spell" ? 0 : 1, is_spell: msg.damageMode === "spell" ? 1 : 0 },
      equippedSlots: msg.equippedItemText
        ? [{ slot: "Equipped", name: "Equipped Item", base: "", raw: msg.equippedItemText }]
        : [],
    };
  } else if (msg.equippedItemText) {
    profile = {
      ...profile,
      equippedSlots: [
        { slot: "Custom Equipped", name: "Pasted Equipped", base: "", raw: msg.equippedItemText },
        ...(profile.equippedSlots || []),
      ],
    };
  }

  const result = evaluateListingForBuild(
    accel,
    { id: "quick", itemText: msg.candidateItemText || "", price: msg.price || null },
    profile,
    {
      mode: msg.mode || settings.mode,
      combatSimTier: settings.combatSimTier || "auto",
      includeCombatSim: Boolean(activeBuild),
      exPerDivine: Number(settings.exPerDivine || 150),
      forcedSlot: msg.equippedItemText ? (activeBuild ? "Custom Equipped" : "Equipped") : (msg.forcedSlot || ""),
    }
  );
  return { ok: true, result };
}

async function handleBuildSlotSearch(msg) {
  const { builds, activeId, guides, settings } = await readStorage();
  const activeBuild = builds.find((b) => b.id === activeId) || builds[0] || null;
  if (!activeBuild) {
    throw new Error("Import a character build first.");
  }
  const accel = await getWasmAccel();
  const { stage: guideStage } = resolveActiveGuideStage(guides, builds, activeBuild, settings, accel);
  const rankings = rankSlotsForUpgrade(accel, activeBuild);
  const slotInfo = rankings.find((s) => s.slot === msg.slot) || rankings[0];
  if (!slotInfo) {
    throw new Error(`No tradeable equipped item found for slot "${msg.slot}".`);
  }
  const spec = await buildUpgradeSearchUrl(slotInfo, activeBuild, {
    league: msg.league || settings.league,
    maxDivines: Number(msg.maxDivines || 0),
    maxPrice: msg.maxPrice != null ? Number(msg.maxPrice) : undefined,
    priceCurrency: msg.priceCurrency || undefined,
    maxLevel: msg.maxLevel != null ? Number(msg.maxLevel) : undefined,
    enforceMaxLevel: msg.enforceMaxLevel !== false,
    exPerDivine: Number(settings.exPerDivine || 150),
    mode: msg.mode || settings.mode,
    guideStage,
  });
  return { ok: true, ...spec, slotInfo };
}

async function handleRefreshActiveBuild() {
  const { builds, activeId } = await readStorage();
  const activeBuild = builds.find((b) => b.id === activeId) || builds[0] || null;
  if (!activeBuild) throw new Error("No active build to refresh.");
  if (!activeBuild.sourceUrl || !/(?:poe\.ninja|pobb\.in)/i.test(activeBuild.sourceUrl)) {
    throw new Error("This build was pasted manually. Re-paste a fresh PoB code or sync from poe.ninja.");
  }
  return handleImportBuild({
    input: activeBuild.sourceUrl,
    id: activeBuild.id,
    name: activeBuild.name,
    source: activeBuild.source,
    sourceUrl: activeBuild.sourceUrl,
  });
}

async function handleSyncFromPoeEngine(msg) {
  const buildsIn = Array.isArray(msg.builds) ? msg.builds : [];
  if (msg.league) {
    const { settings } = await readStorage();
    if (settings.league !== msg.league) {
      await chrome.storage.local.set({
        [STORAGE_KEYS.SETTINGS]: { ...settings, league: msg.league },
      });
    }
  }
  let syncedCount = 0;
  let guidesCount = 0;
  let lastSaved = null;
  for (const b of buildsIn.slice(0, 6)) {
    if (b?.savedRecord) {
      try {
        const guide = extractTargetGuideFromPoeEngine(b.savedRecord);
        if (guide) {
          await upsertGuide(guide);
          guidesCount++;
        }
      } catch {
        // ignore guide parse errors
      }
    }
    if (!b?.pobCode) continue;
    try {
      const profile = await buildProfileFromPob(b.pobCode, {
        id: b.id ? `poeengine_${b.id}` : "",
        name: b.name || "",
        source: "poeengine",
        sourceUrl: b.sourceUrl || "https://poeengine.com",
        ascendancy: b.ascendancy || "",
        mainSkill: b.mainSkill || "",
      });
      lastSaved = await upsertBuildProfile(profile);
      syncedCount++;
    } catch {
      // skip malformed snapshot
    }
  }
  return { ok: true, syncedCount, guidesCount, activeBuild: lastSaved };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return false;

  (async () => {
    switch (msg.type) {
      case "GET_STATE":
        return handleGetState();

      case "IMPORT_BUILD":
        return handleImportBuild(msg);

      case "SELECT_BUILD": {
        const { builds } = await readStorage();
        const found = builds.find((b) => b.id === msg.id);
        if (!found) throw new Error("Build not found.");
        await chrome.storage.local.set({ [STORAGE_KEYS.ACTIVE_ID]: found.id });
        return handleGetState();
      }

      case "DELETE_BUILD": {
        const { builds, activeId } = await readStorage();
        const next = builds.filter((b) => b.id !== msg.id);
        const nextActive = activeId === msg.id ? (next[0]?.id ?? "") : activeId;
        await writeBuilds(next, nextActive);
        return handleGetState();
      }

      case "UPDATE_SETTINGS": {
        const { settings } = await readStorage();
        const merged = { ...settings, ...(msg.settings || {}) };
        await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: merged });
        return { ok: true, settings: merged };
      }

      case "EVAL_ITEMS_BATCH":
        return handleEvalBatch(msg);

      case "EVAL_SINGLE_ITEM":
        return handleEvalSingle(msg);

      case "BUILD_SLOT_SEARCH_URL":
        return handleBuildSlotSearch(msg);

      case "REFRESH_ACTIVE_BUILD":
        return handleRefreshActiveBuild();

      case "SYNC_FROM_POEENGINE":
        return handleSyncFromPoeEngine(msg);

      default:
        return { ok: false, error: `Unknown message type: ${msg.type}` };
    }
  })()
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));

  return true;
});
