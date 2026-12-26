/**
 * Content script for `https://poe.ninja/*`.
 * Injects a 1-click "Sync to PoE Engine Trade" button on PoE2 character pages
 * so players who linked their account at poe.ninja/account never need to copy-paste.
 */
(() => {
  const BTN_ID = "pe-ninja-sync-btn";

  function isCharacterPage() {
    return /\/(?:poe2\/)?(?:profile|builds)\/.+\/character\/[^/?#]+/i.test(window.location.pathname);
  }

  function extractCharacterName() {
    const parts = window.location.pathname.split("/").filter(Boolean);
    const charIdx = parts.findIndex((p) => p.toLowerCase() === "character");
    if (charIdx >= 0) {
      // /poe2/builds/{league}/character/{account}/{name} vs /poe2/profile/{account}/{league}/character/{name}
      const candidate = parts[charIdx + 2] || parts[charIdx + 1];
      if (candidate) return decodeURIComponent(candidate);
    }
    const h1 = document.querySelector("h1");
    return h1 ? h1.textContent.trim().slice(0, 48) : "poe.ninja Character";
  }

  function findPobCodeInPage() {
    // 1. Check ALL inputs & textareas (React/Svelte sets .value property, not always the HTML attribute!)
    const inputs = document.querySelectorAll("input, textarea, a[href*='pobb.in']");
    for (const el of inputs) {
      if (el.tagName === "A") {
        const href = el.getAttribute("href") || "";
        if (/pobb\.in\/[A-Za-z0-9_-]{4,32}/i.test(href)) return href;
      } else {
        const val = String(el.value || el.getAttribute("value") || el.textContent || "").trim();
        if (/^https?:\/\/pobb\.in\/[A-Za-z0-9_-]{4,32}/i.test(val)) return val;
        if (val.length >= 80 && /^e[NJ][A-Za-z0-9+/=_-]+$/.test(val)) return val;
      }
    }

    // 2. Scan embedded scripts / page markup for pobb.in or pobCode
    const html = document.documentElement?.innerHTML || "";
    const pobb = /https?:\/\/pobb\.in\/[A-Za-z0-9_-]{4,32}/i.exec(html);
    if (pobb) return pobb[0];
    const jsonHit = /"(?:pobCode|pathOfBuildingCode|pobExport|exportCode)"\s*:\s*"([A-Za-z0-9+/=_-]{80,})"/i.exec(html);
    if (jsonHit) return jsonHit[1];

    // 3. Fallback: pass current poe.ninja URL to service worker
    return window.location.href;
  }

  function injectButton() {
    if (!isCharacterPage()) {
      document.getElementById(BTN_ID)?.remove();
      return;
    }
    if (document.getElementById(BTN_ID)) return;

    const btn = document.createElement("button");
    btn.id = BTN_ID;
    btn.type = "button";
    btn.textContent = "⚡ Sync to PoE Engine Trade";
    Object.assign(btn.style, {
      position: "fixed",
      right: "18px",
      bottom: "18px",
      zIndex: "99999",
      padding: "10px 15px",
      borderRadius: "9px",
      border: "1px solid #c89b3c",
      background: "linear-gradient(180deg, #25201a 0%, #141210 100%)",
      color: "#f5d78c",
      fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif",
      fontSize: "13px",
      fontWeight: "600",
      cursor: "pointer",
      boxShadow: "0 8px 24px rgba(0,0,0,0.55)",
      transition: "transform 0.12s ease, border-color 0.12s ease",
    });

    btn.addEventListener("mouseenter", () => {
      btn.style.borderColor = "#f5d78c";
      btn.style.transform = "translateY(-1px)";
    });
    btn.addEventListener("mouseleave", () => {
      btn.style.borderColor = "#c89b3c";
      btn.style.transform = "none";
    });

    btn.addEventListener("click", async () => {
      btn.disabled = true;
      btn.textContent = "Syncing character...";
      try {
        if (!chrome?.runtime?.id) {
          throw new Error("Extension updated - refresh this tab (F5)");
        }
        const input = findPobCodeInPage();
        const resp = await chrome.runtime.sendMessage({
          type: "IMPORT_BUILD",
          input,
          name: extractCharacterName(),
          source: "poe.ninja",
          sourceUrl: window.location.href,
        });
        if (!resp?.ok) {
          throw new Error(resp?.error || "Could not extract PoB2 code from page.");
        }
        btn.textContent = `✓ Synced ${resp.build.name} (${resp.build.equippedSlots?.length || 0} slots)`;
        btn.style.borderColor = "#4ade80";
        btn.style.color = "#86efac";
        setTimeout(() => {
          btn.disabled = false;
          btn.textContent = "⚡ Re-Sync to PoE Engine Trade";
          btn.style.borderColor = "#c89b3c";
          btn.style.color = "#f5d78c";
        }, 3500);
      } catch (err) {
        btn.textContent = `⚠ ${err?.message?.slice(0, 60) || "Copy PoB code & paste in popup"}`;
        btn.style.borderColor = "#f87171";
        btn.style.color = "#fca5a5";
        setTimeout(() => {
          btn.disabled = false;
          btn.textContent = "⚡ Sync to PoE Engine Trade";
          btn.style.borderColor = "#c89b3c";
          btn.style.color = "#f5d78c";
        }, 4500);
      }
    });

    document.body.appendChild(btn);
  }

  // SPA navigation observer (poe.ninja uses client-side routing)
  let lastPath = "";
  const checkRoute = () => {
    if (window.location.pathname !== lastPath) {
      lastPath = window.location.pathname;
      setTimeout(injectButton, 450);
    }
  };

  const obs = new MutationObserver(checkRoute);
  obs.observe(document.documentElement, { childList: true, subtree: true });
  checkRoute();
})();
