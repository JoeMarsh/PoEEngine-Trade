/**
 * Content script for `https://poeengine.com/*`.
 * Automatically syncs saved builds from PoE Engine's local IndexedDB (`poeengine_saved_builds_v1`)
 * and active trade league (`localStorage.poe2_trade_league`) into PoE Engine Trade Copilot.
 */
(() => {
  const DB_NAME = "poeengine_saved_builds_v1";
  const STORE_NAME = "snapshots";

  function readSavedSnapshots() {
    return new Promise((resolve) => {
      if (typeof indexedDB === "undefined") return resolve([]);
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onerror = () => resolve([]);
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
            return resolve([]);
          }
          try {
            const tx = db.transaction(STORE_NAME, "readonly");
            const getAll = tx.objectStore(STORE_NAME).getAll();
            getAll.onsuccess = () => {
              const rows = Array.isArray(getAll.result) ? getAll.result : [];
              db.close();
              resolve(rows);
            };
            getAll.onerror = () => {
              db.close();
              resolve([]);
            };
          } catch {
            db.close();
            resolve([]);
          }
        };
      } catch {
        resolve([]);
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
        const exp = rec?.exportData || {};
        const pobCode = exp.pobCode || exp.variants?.endgame?.pobCode || "";
        if (!pobCode) continue;
        const b = rec.build || {};
        payload.push({
          id: String(rec.savedId || b.id || ""),
          name: b.title || b.name || `${b.ascendancy || "PoE2"} ${b.mainSkill || ""}`.trim(),
          ascendancy: b.ascendancy || "",
          mainSkill: b.mainSkill || "",
          pobCode,
          sourceUrl: window.location.origin,
          savedRecord: {
            savedId: rec.savedId,
            build: {
              id: b.id,
              title: b.title,
              name: b.name,
              ascendancy: b.ascendancy,
              mainSkill: b.mainSkill,
              weaponType: b.weaponType,
              charLevel: b.charLevel,
              life: b.life,
              es: b.es,
            },
            exportData: {
              gearSlots: Array.isArray(exp.gearSlots) ? exp.gearSlots : [],
              levelingStages: Array.isArray(exp.levelingStages)
                ? exp.levelingStages.map((st) => ({
                    stage: st.stage,
                    level: st.level,
                    label: st.label,
                    skill: st.skill,
                    life: st.life,
                    es: st.es,
                    gearSlots: Array.isArray(st.gearSlots) ? st.gearSlots : [],
                    tradeEarlyUniques: Array.isArray(st.tradeEarlyUniques) ? st.tradeEarlyUniques : [],
                  }))
                : [],
            },
          },
        });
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

  setTimeout(syncBuilds, 1200);
  checkDeepLinkPrefill();
})();
