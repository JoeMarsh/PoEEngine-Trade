/**
 * Content script for `https://poeengine.com/*`.
 * Automatically syncs saved builds from PoE Engine's local IndexedDB (`poeengine_saved_builds_v1`)
 * and active trade league (`localStorage.poe2_trade_league`) into PoE Engine Trade Copilot.
 */
(() => {
  const DB_NAME = "poeengine_saved_builds_v1";
  const STORE_NAME = "snapshots";
  const LS_FALLBACK_KEY = "poeengine_saved_snapshots_fallback_v1";

  function normalizeVariantKey(raw) {
    const key = String(raw || "").trim().toLowerCase();
    if (key === "hardcore" || key === "hc") return "hardcore";
    if (key === "softcore" || key === "sc") return "softcore";
    if (key === "balanced") return "balanced";
    return "";
  }

  function normalizePartnerMode(variantKey) {
    return variantKey === "hardcore" ? "hardcore" : "softcore";
  }

  function nonEmptyArray(arr) {
    return Array.isArray(arr) && arr.length > 0 ? arr : null;
  }

  function firstValidObject(candidates) {
    for (const c of candidates) {
      if (c && typeof c === "object" && !Array.isArray(c)) return c;
    }
    return null;
  }

  function firstNonEmptyString(candidates) {
    for (const c of candidates) {
      if (typeof c === "string" && c.trim()) return c.trim();
    }
    return "";
  }

  function getPartnerVariantRecord(exp, mode, partnerName) {
    const partner = String(partnerName || "").trim();
    if (!partner || !exp?.partnerVariants || typeof exp.partnerVariants !== "object") return null;
    const maps = mode === "softcore"
      ? [exp.partnerVariants.softcore, exp.partnerVariants.balanced]
      : [exp.partnerVariants.hardcore];
    const low = partner.toLowerCase();
    for (const modeMap of maps) {
      if (!modeMap || typeof modeMap !== "object") continue;
      if (modeMap[partner] && typeof modeMap[partner] === "object") return modeMap[partner];
      for (const [k, v] of Object.entries(modeMap)) {
        if (v && typeof v === "object") {
          if (k.toLowerCase() === low || String(v.comboPartner || "").trim().toLowerCase() === low) {
            return v;
          }
        }
      }
    }
    return null;
  }

  function firstPartnerVariantFallback(exp, mode) {
    if (!exp?.partnerVariants || typeof exp.partnerVariants !== "object") return null;
    const modes = mode === "hardcore"
      ? ["hardcore", "softcore", "balanced"]
      : ["softcore", "balanced", "hardcore"];
    for (const m of modes) {
      const modeMap = exp.partnerVariants[m];
      if (!modeMap || typeof modeMap !== "object") continue;
      for (const v of Object.values(modeMap)) {
        if (v && typeof v === "object" && typeof v.pobCode === "string" && v.pobCode.trim()) {
          return v;
        }
      }
    }
    return null;
  }

  /**
   * Resolve PoB2 code, gearSlots, and levelingStages from a PoEEngine-Web saved snapshot,
   * honoring real export keys (`variants.{balanced,softcore,hardcore}`, `routes.{softcore,hardcore}`,
   * and `partnerVariants[mode][partner]` when an active partner/variant is present) with graceful
   * fallback to top-level `exp.pobCode`, `exp.gearSlots`, and `exp.levelingStages`.
   */
  function resolvePoeEngineSavedExport(rec) {
    const exp = rec?.exportData && typeof rec.exportData === "object" ? rec.exportData : {};
    const b = rec?.build && typeof rec.build === "object" ? rec.build : {};

    const explicitVariant = normalizeVariantKey(
      rec?.activeVariant ||
      rec?.variant ||
      exp.routeVariant ||
      exp.activeVariant ||
      b.optimizerPlaystyle ||
      b.activeVariant ||
      b.variant
    );
    const mode = normalizePartnerMode(explicitVariant || "softcore");
    const activePartner = String(
      rec?.activePartner ||
      rec?.partner ||
      exp.activePartner ||
      b.activePartner ||
      ""
    ).trim();

    const routes = exp.routes && typeof exp.routes === "object" ? exp.routes : null;
    const variants = exp.variants && typeof exp.variants === "object" ? exp.variants : null;

    const activeRoute = routes
      ? firstValidObject([routes[mode], explicitVariant ? routes[explicitVariant] : null])
      : null;
    const fallbackRoute = routes
      ? firstValidObject([routes.softcore, routes.balanced, routes.hardcore])
      : null;

    const orderedVariants = explicitVariant === "hardcore"
      ? [variants?.hardcore, variants?.balanced, variants?.softcore]
      : explicitVariant === "softcore"
        ? [variants?.softcore, variants?.balanced, variants?.hardcore]
        : [variants?.balanced, variants?.softcore, variants?.hardcore];
    const validOrderedVariants = orderedVariants.filter((v) => v && typeof v === "object" && !Array.isArray(v));
    const activeVariantRec = explicitVariant
      ? firstValidObject([variants?.[explicitVariant], variants?.[mode]])
      : null;
    const fallbackVariantRec = validOrderedVariants[0] || null;

    const partnerRec = activePartner
      ? (getPartnerVariantRecord(exp, mode, activePartner) ||
         (activeRoute ? getPartnerVariantRecord(activeRoute, mode, activePartner) : null))
      : null;

    const pobCode = firstNonEmptyString([
      partnerRec?.pobCode,
      ...(explicitVariant ? [activeVariantRec?.pobCode, activeRoute?.pobCode] : []),
      activeRoute?.pobCode,
      exp.pobCode,
      ...validOrderedVariants.map((v) => v.pobCode),
      fallbackRoute?.pobCode,
      firstPartnerVariantFallback(exp, mode)?.pobCode,
    ]);

    const gearSlots =
      nonEmptyArray(partnerRec?.gearSlots) ||
      nonEmptyArray(activeRoute?.gearSlots) ||
      (explicitVariant ? nonEmptyArray(activeVariantRec?.gearSlots) : null) ||
      nonEmptyArray(exp.gearSlots) ||
      validOrderedVariants.map((v) => nonEmptyArray(v.gearSlots)).find(Boolean) ||
      nonEmptyArray(fallbackRoute?.gearSlots) ||
      [];

    const levelingStages =
      nonEmptyArray(partnerRec?.levelingStages) ||
      nonEmptyArray(activeRoute?.levelingStages) ||
      (explicitVariant ? nonEmptyArray(activeVariantRec?.levelingStages) : null) ||
      nonEmptyArray(exp.levelingStages) ||
      validOrderedVariants.map((v) => nonEmptyArray(v.levelingStages)).find(Boolean) ||
      nonEmptyArray(fallbackRoute?.levelingStages) ||
      [];

    return {
      pobCode,
      gearSlots,
      levelingStages,
      mode,
      variant: explicitVariant || mode,
      partner: partnerRec?.comboPartner || (partnerRec ? activePartner : ""),
      explicitVariantRecord: partnerRec || activeVariantRec || null,
      variantRecord: partnerRec || activeVariantRec || fallbackVariantRec || null,
    };
  }

  function buildSyncPayloadItem(rec, origin = "") {
    const resolved = resolvePoeEngineSavedExport(rec);
    if (!resolved.pobCode) return null;
    const b = rec?.build && typeof rec.build === "object" ? rec.build : {};
    const explicitRec = resolved.explicitVariantRecord;
    const fallbackRec = resolved.variantRecord;
    const baseName = b.title || b.name || `${b.ascendancy || "PoE2"} ${b.mainSkill || ""}`.trim();
    const partnerSuffix =
      resolved.partner && !String(baseName).toLowerCase().includes(resolved.partner.toLowerCase())
        ? ` (${resolved.partner})`
        : "";

    return {
      id: String(rec.savedId || b.id || ""),
      name: `${baseName}${partnerSuffix}`,
      ascendancy: b.ascendancy || "",
      mainSkill: b.mainSkill || "",
      pobCode: resolved.pobCode,
      sourceUrl: origin || (typeof window !== "undefined" ? window.location.origin : "https://poeengine.com"),
      savedRecord: {
        savedId: rec.savedId,
        activeVariant: resolved.variant,
        ...(resolved.partner ? { activePartner: resolved.partner } : {}),
        build: {
          id: b.id,
          title: b.title,
          name: b.name,
          ascendancy: b.ascendancy,
          mainSkill: b.mainSkill,
          weaponType: b.weaponType,
          charLevel: b.charLevel,
          life: explicitRec?.life ?? b.life ?? fallbackRec?.life,
          es: explicitRec?.es ?? b.es ?? fallbackRec?.es,
        },
        exportData: {
          gearSlots: resolved.gearSlots,
          levelingStages: resolved.levelingStages.map((st) => ({
            stage: st.stage,
            level: st.level,
            label: st.label,
            skill: st.skill,
            life: st.life,
            es: st.es,
            gearSlots: Array.isArray(st.gearSlots) ? st.gearSlots : [],
            tradeEarlyUniques: Array.isArray(st.tradeEarlyUniques) ? st.tradeEarlyUniques : [],
          })),
        },
      },
    };
  }

  function readFallbackSnapshots() {
    try {
      if (typeof localStorage === "undefined") return [];
      const raw = localStorage.getItem(LS_FALLBACK_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? Object.values(parsed) : [];
    } catch {
      return [];
    }
  }

  function readSavedSnapshots() {
    return new Promise((resolve) => {
      if (typeof indexedDB === "undefined") return resolve(readFallbackSnapshots());
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onerror = () => resolve(readFallbackSnapshots());
        req.onupgradeneeded = () => {
          // Do not create schema on an empty site visit — abort cleanly
          try {
            req.transaction?.abort();
          } catch {}
        };
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.close();
            return resolve(readFallbackSnapshots());
          }
          try {
            const tx = db.transaction(STORE_NAME, "readonly");
            const getAll = tx.objectStore(STORE_NAME).getAll();
            getAll.onsuccess = () => {
              const rows = Array.isArray(getAll.result) ? getAll.result : [];
              db.close();
              resolve(rows.length ? rows : readFallbackSnapshots());
            };
            getAll.onerror = () => {
              db.close();
              resolve(readFallbackSnapshots());
            };
          } catch {
            db.close();
            resolve(readFallbackSnapshots());
          }
        };
      } catch {
        resolve(readFallbackSnapshots());
      }
    });
  }

  async function syncBuilds() {
    try {
      const league = localStorage.getItem("poe2_trade_league") || "";
      const rows = await readSavedSnapshots();
      const payload = [];

      rows.sort((a, b) => String(b.savedAt || "").localeCompare(String(a.savedAt || "")));

      for (const rec of rows.slice(0, 6)) {
        const item = buildSyncPayloadItem(rec, window.location.origin);
        if (item) payload.push(item);
      }

      if (payload.length || league) {
        await chrome.runtime.sendMessage({
          type: "SYNC_FROM_POEENGINE",
          league,
          builds: payload,
        });
      }
    } catch {
      // extension context may be reloading
    }
  }

  // Also prefill PoE Engine's Optimizer/Trade Checker if opened via `?pe_trade_item=` hash
  function checkDeepLinkPrefill() {
    if (!window.location.hash.includes("pe_trade_check=")) return;
    try {
      const raw = new URLSearchParams(window.location.hash.slice(1)).get("pe_trade_check");
      if (!raw) return;
      const decoded = decodeURIComponent(escape(atob(raw)));
      // Copy candidate item straight to clipboard helper notice so the user can Ctrl+V in 1 step
      const banner = document.createElement("div");
      banner.style.cssText =
        "position:fixed;bottom:16px;right:16px;z-index:99999;background:#161411;color:#f5d78c;border:1px solid #c89b3c;border-radius:10px;padding:12px 14px;font:13px/1.4 system-ui,sans-serif;box-shadow:0 10px 28px rgba(0,0,0,.6);max-width:340px;";
      banner.innerHTML =
        `<div style="font-weight:700;margin-bottom:6px;">⚡ PoE Engine Trade Copilot</div>` +
        `<div style="color:#d6d0c4;margin-bottom:8px;">Ready for exact PoB2 verification. Click below to copy the trade item and paste into the Trade Checker tab.</div>` +
        `<div style="display:flex;gap:8px;">` +
        `<button id="peCopyVerifyItem" style="flex:1;padding:6px 10px;border-radius:6px;border:1px solid #c89b3c;background:#2a2216;color:#f5d78c;font-weight:600;cursor:pointer;">Copy Trade Item</button>` +
        `<button id="peDismissVerify" style="padding:6px 10px;border-radius:6px;border:1px solid #444;background:transparent;color:#aaa;cursor:pointer;">Dismiss</button>` +
        `</div>`;
      document.body.appendChild(banner);
      banner.querySelector("#peCopyVerifyItem")?.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(decoded);
          banner.querySelector("#peCopyVerifyItem").textContent = "✓ Copied!";
        } catch {}
      });
      banner.querySelector("#peDismissVerify")?.addEventListener("click", () => banner.remove());
    } catch {
      // ignore invalid hash
    }
  }

  if (typeof globalThis !== "undefined" && typeof globalThis.__PE_TEST_HOOK__ === "function") {
    globalThis.__PE_TEST_HOOK__({
      resolvePoeEngineSavedExport,
      buildSyncPayloadItem,
    });
  } else {
    setTimeout(syncBuilds, 1200);
    checkDeepLinkPrefill();
  }
})();
