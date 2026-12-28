/**
 * Content script for `https://poe.ninja/*`.
 * Injects a 1-click "Refresh & Sync" button right next to poe.ninja's
 * "Refresh character" button (falling back to bottom-right on ladder pages),
 * and also auto-syncs whenever the user clicks "Refresh character" directly.
 */
(() => {
  const BTN_ID = "pe-ninja-sync-btn";
  const TOAST_ID = "pe-ninja-sync-toast";

  function isCharacterPage() {
    return /\/(?:poe2\/)?(?:profile|builds)\/.+\/character\/[^/?#]+/i.test(window.location.pathname);
  }

  function isProfilePage() {
    return /\/(?:poe2\/)?profile\/.+\/character\/[^/?#]+/i.test(window.location.pathname);
  }

  function isVisibleElement(el) {
    if (!el) return false;
    try {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch {
      return true;
    }
  }

  function hasSignInPrompt() {
    const controls = document.querySelectorAll("a, button");
    for (const el of controls) {
      if (!isVisibleElement(el)) continue;
      const txt = String(el.textContent || "").replace(/\s+/g, " ").trim();
      if (/^(?:sign in|log in|login|sign in with path of exile|log in with path of exile)$/i.test(txt)) {
        return true;
      }
    }
    return false;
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
    // 1. Check ALL inputs, textareas, links, and data-* attributes (React/Svelte sets .value property)
    const nodes = document.querySelectorAll("input, textarea, a[href*='pobb.in'], [data-clipboard-text], [data-pob], [data-code]");
    for (const el of nodes) {
      if (el.tagName === "A") {
        const href = el.getAttribute("href") || "";
        if (/pobb\.in\/[A-Za-z0-9_-]{4,32}/i.test(href)) return href;
      } else {
        const val = String(
          el.value ||
          el.getAttribute("data-clipboard-text") ||
          el.getAttribute("data-pob") ||
          el.getAttribute("data-code") ||
          el.getAttribute("value") ||
          el.textContent ||
          ""
        ).trim();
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
    const rawZlib = /\b(e[NJ][A-Za-z0-9_-]{160,})\b/.exec(html);
    if (rawZlib) return rawZlib[1];

    return null;
  }

  function copyButtons() {
    return [...document.querySelectorAll("button,a,[role=button]")].filter(el =>
      isVisibleElement(el) && /^copy (?:to )?pob2?(?: code)?$/i.test(
        (el.textContent || el.ariaLabel || "").replace(/\s+/g," ").trim()));
  }

  function loginRequired() {
    return !findNinjaRefreshButton() && !copyButtons().length && hasSignInPrompt();
  }

  // Only accept a reply during a requested export. Page events are untrusted.
  function requestExport(button) {
    return new Promise(resolve => {
      function finish(value) {
        clearTimeout(timer);
        button.removeEventListener("pe-pob-result", receive);
        resolve(value);
      }
      function receive(event) {
        if (typeof event.detail === "string" && event.detail.length <= 153580 &&
            /^[\w+/=-]{80,}$/.test(event.detail)) finish(event.detail);
      }
      const timer = setTimeout(() => finish(null), 1500);
      button.addEventListener("pe-pob-result", receive);
      button.dispatchEvent(new CustomEvent("pe-request-pob", {bubbles:true}));
    });
  }

  async function validExport(code) {
    if (!code || code.length > 153580) return false;
    try {
      const data = atob(code.replace(/-/g,"+").replace(/_/g,"/"));
      const bytes = Uint8Array.from(data, c => c.charCodeAt(0));
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
      const reader = stream.getReader(), decoder = new TextDecoder();
      let size = 0, xml = "";
      for (;;) {
        const {value,done} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 4000000) { await reader.cancel(); return false; }
        xml += decoder.decode(value,{stream:true});
      }
      if (xml.includes("<!DOCTYPE")) return false;
      const root = new DOMParser().parseFromString(xml + decoder.decode(),"application/xml").documentElement;
      if (root.nodeName !== "PathOfBuilding2" || root.ownerDocument.doctype) return false;
      const builds = root.querySelectorAll(":scope > Build");
      return builds.length === 1 && /^(?:[1-9]\d?|100)$/.test(builds[0].getAttribute("level"));
    } catch { return false; }
  }

  function findNinjaRefreshButton() {
    const buttons = document.querySelectorAll("button");
    for (const b of buttons) {
      if (b.id === BTN_ID || !isVisibleElement(b)) continue;
      const txt = String(b.textContent || "").replace(/\s+/g, " ").trim();
      if (/^refresh/i.test(txt) && txt.length <= 36) {
        return b;
      }
    }
    return null;
  }

  function findToolbarRow(refreshBtn) {
    if (!refreshBtn) return null;
    let cur = refreshBtn.parentElement;
    for (let depth = 0; depth < 3 && cur && cur !== document.body; depth++) {
      const style = window.getComputedStyle(cur);
      const isRow = style.display.includes("flex") && style.flexDirection !== "column";
      if (isRow && cur.children.length >= 2) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function isRefreshButtonSpinning(b) {
    if (!b) return false;
    if (b.getAttribute("aria-busy") === "true") return true;
    const txt = String(b.textContent || "").trim();
    if (/refreshing|loading|fetching/i.test(txt)) return true;
    if (b.querySelector(".animate-spin, [class*='spin'], [aria-busy='true']")) return true;
    const svg = b.querySelector("svg");
    if (svg) {
      try {
        const anim = window.getComputedStyle(svg).animationName;
        if (anim && anim !== "none") return true;
      } catch {}
    }
    return false;
  }

  function isRefreshButtonDisabled(b) {
    if (!b) return false;
    if (b.disabled || b.getAttribute("aria-disabled") === "true") return true;
    const cls = String(b.className || "");
    if (/(?:^|\s)(?:disabled|cursor-not-allowed|pointer-events-none)(?:\s|$)/i.test(cls)) return true;
    try {
      const style = window.getComputedStyle(b);
      if (style.pointerEvents === "none" || style.cursor === "not-allowed") return true;
    } catch {}
    return false;
  }

  function isRefreshButtonOnCooldown(b) {
    if (!b) return false;
    if (/refresh\s+cooldown/i.test(b.textContent)) return true;
    if (isRefreshButtonSpinning(b)) return false;
    if (isRefreshButtonDisabled(b)) return true;
    const txt = String(b.textContent || "").replace(/\s+/g, " ").trim();
    if (/\b(?:wait|cooldown|ago)\b|\d+\s*[sm]\b|\d+\s*(?:sec|min)/i.test(txt)) return true;
    return false;
  }

  function findLastFetchedValue() {
    const candidates = document.querySelectorAll("div, span, p, dt, dd, label");
    for (const el of candidates) {
      if (el.children.length > 0) continue;
      const t = String(el.textContent || "").trim();
      if (/^last fetched$/i.test(t)) {
        const parent = el.parentElement;
        if (parent) {
          const full = String(parent.textContent || "").replace(/\s+/g, " ").trim();
          const stripped = full.replace(/^last fetched\s*:?\s*/i, "").trim();
          return stripped || full;
        }
      }
    }
    return "";
  }

  function findCooldownAlertText() {
    const nodes = document.querySelectorAll("[role='alert'], [role='status'], [class*='toast'], [class*='alert'], [class*='notification']");
    for (const el of nodes) {
      if (el.id === TOAST_ID || !isVisibleElement(el)) continue;
      const txt = String(el.textContent || "").replace(/\s+/g, " ").trim();
      if (txt && txt.length <= 180 && /cooldown|wait|too soon|recently|rate limit|try again/i.test(txt)) {
        return txt;
      }
    }
    return "";
  }

  function getCooldownNote(refreshBtn, lastFetched) {
    const alertTxt = findCooldownAlertText();
    if (alertTxt) return alertTxt;
    const candidates = [
      refreshBtn?.getAttribute("title"),
      refreshBtn?.getAttribute("aria-label"),
      refreshBtn?.parentElement?.getAttribute("title"),
    ]
      .map((s) => String(s || "").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    for (const c of candidates) {
      if (/cooldown|wait|minute|second|ago|recently|limit|again/i.test(c)) {
        return c;
      }
    }
    const btnTxt = String(refreshBtn?.textContent || "").replace(/\s+/g, " ").trim();
    if (btnTxt && !/^refresh character$/i.test(btnTxt) && /\d|wait|cooldown/i.test(btnTxt)) {
      return `poe.ninja cooldown (${btnTxt})`;
    }
    if (lastFetched) {
      return `poe.ninja cooldown (fetched ${lastFetched})`;
    }
    return "poe.ninja refresh on cooldown";
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  let syncInFlight = false;
  let clickingNinjaRefresh = false;
  let resetTimer = null;
  let toastTimer = null;
  let uiState = {
    text: null,
    title: null,
    borderColor: "#c89b3c",
    color: "#f5d78c",
    disabled: false,
  };

  function defaultIdleLabel() {
    return findNinjaRefreshButton() ? "⚡ Refresh & Sync" : "⚡ Sync to PoE Engine";
  }

  function defaultIdleTitle() {
    return findNinjaRefreshButton()
      ? "Clicks poe.ninja's Refresh character, waits for the update, then syncs to PoE Engine Trade. Clicking Refresh character directly also auto-syncs."
      : "Sync this PoE2 character build to PoE Engine Trade Copilot.";
  }

  function applyButtonUi(btn) {
    if (!btn) return;
    btn.textContent = uiState.text || defaultIdleLabel();
    btn.title = uiState.title || defaultIdleTitle();
    btn.style.borderColor = uiState.borderColor;
    btn.style.color = uiState.color;
    btn.disabled = Boolean(uiState.disabled);
    btn.style.opacity = uiState.disabled ? "0.78" : "1";
    btn.style.cursor = uiState.disabled ? "wait" : "pointer";
  }

  function setUiState(patch) {
    uiState = { ...uiState, ...patch };
    applyButtonUi(document.getElementById(BTN_ID));
  }

  function scheduleIdleReset(delayMs) {
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      resetTimer = null;
      setUiState({
        text: null,
        title: null,
        borderColor: "#c89b3c",
        color: "#f5d78c",
        disabled: false,
      });
    }, delayMs);
  }

  function showToast(message, tone = "info", durationMs = 4500) {
    if (!document.body) return;
    let el = document.getElementById(TOAST_ID);
    if (!el) {
      el = document.createElement("div");
      el.id = TOAST_ID;
      Object.assign(el.style, {
        position: "fixed",
        right: "18px",
        bottom: "18px",
        zIndex: "99999",
        maxWidth: "340px",
        padding: "10px 14px",
        borderRadius: "1px",
        border: "1px solid #c89b3c",
        background: "#161615",
        color: "#f5d78c",
        fontFamily: "Segoe UI, system-ui, sans-serif",
        fontSize: "12.5px",
        fontWeight: "500",
        lineHeight: "1.35",
        boxShadow: "0 10px 28px rgba(0,0,0,0.6)",
        pointerEvents: "none",
      });
      document.body.appendChild(el);
    }
    el.textContent = message;
    if (tone === "ok") {
      el.style.borderColor = "#4ade80";
      el.style.color = "#99ce9a";
    } else if (tone === "cooldown") {
      el.style.borderColor = "#f59e0b";
      el.style.color = "#fcd34d";
    } else if (tone === "warn") {
      el.style.borderColor = "#f87171";
      el.style.color = "#f19280";
    } else {
      el.style.borderColor = "#c89b3c";
      el.style.color = "#f5d78c";
    }
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastTimer = null;
      document.getElementById(TOAST_ID)?.remove();
    }, durationMs);
  }

  async function waitForNinjaRefresh(beforeCode, beforeFetched, { clickFirst = true } = {}) {
    const refreshBtn = findNinjaRefreshButton();
    if (clickFirst) {
      if (!refreshBtn) {
        return { triggered: false, updated: false, onCooldown: false, cooldownNote: "" };
      }
      if (isRefreshButtonOnCooldown(refreshBtn)) {
        return {
          triggered: false,
          updated: false,
          onCooldown: true,
          cooldownNote: getCooldownNote(refreshBtn, beforeFetched),
        };
      }
      if (!isRefreshButtonSpinning(refreshBtn)) {
        clickingNinjaRefresh = true;
        try {
          refreshBtn.click();
        } finally {
          setTimeout(() => { clickingNinjaRefresh = false; }, 0);
        }
      }
    }

    const start = Date.now();
    let sawSpin = false;
    let sawDisabled = false;
    while (Date.now() - start < 10000) {
      await sleep(250);
      const curCode = findPobCodeInPage();
      if (curCode && beforeCode && curCode !== beforeCode) {
        await sleep(150);
        return { triggered: true, updated: true, onCooldown: false, cooldownNote: "" };
      }
      const curFetched = findLastFetchedValue();
      if (beforeFetched && curFetched && curFetched !== beforeFetched) {
        await sleep(300);
        return { triggered: true, updated: true, onCooldown: false, cooldownNote: "" };
      }
      const alertTxt = findCooldownAlertText();
      if (alertTxt) {
        return { triggered: true, updated: false, onCooldown: true, cooldownNote: alertTxt };
      }
      const curBtn = findNinjaRefreshButton();
      const spinning = isRefreshButtonSpinning(curBtn);
      const disabled = isRefreshButtonDisabled(curBtn);
      if (spinning) {
        sawSpin = true;
      } else if (sawSpin) {
        // Spinner stopped (button may now be enabled or on post-refresh cooldown); let Svelte settle
        await sleep(350);
        return { triggered: true, updated: true, onCooldown: false, cooldownNote: "" };
      } else if (disabled) {
        sawDisabled = true;
        if (Date.now() - start >= 3500) {
          const freshNow = /^0\s*min|few\s*sec|just\s*now/i.test(curFetched) && curFetched !== beforeFetched;
          if (freshNow) {
            return { triggered: true, updated: true, onCooldown: false, cooldownNote: "" };
          }
          return {
            triggered: true,
            updated: false,
            onCooldown: true,
            cooldownNote: getCooldownNote(curBtn, curFetched),
          };
        }
      } else if (sawDisabled) {
        // Disabled-only fetch finished and re-enabled
        await sleep(350);
        return { triggered: true, updated: true, onCooldown: false, cooldownNote: "" };
      } else if (Date.now() - start >= 2600) {
        return { triggered: !clickFirst, updated: false, onCooldown: false, cooldownNote: "" };
      }
    }
    return { triggered: true, updated: sawSpin, onCooldown: false, cooldownNote: "" };
  }

  async function runSync({ auto = false, triggerNinjaRefresh = true, waitAfterExternalClick = false, bgMode = false } = {}) {
    if (syncInFlight) return { ok: false, error: "Sync already in progress." };
    if (resetTimer) {
      clearTimeout(resetTimer);
      resetTimer = null;
    }
    syncInFlight = true;
    setUiState({ disabled: true, borderColor: "#c89b3c", color: "#f5d78c" });

    try {
      if (!chrome?.runtime?.id) {
        throw new Error("Extension updated - press F5 to refresh this tab.");
      }

      const initialPath = window.location.pathname;
      const beforeCode = findPobCodeInPage();
      const beforeFetched = findLastFetchedValue();
      const refreshBtn = findNinjaRefreshButton();

      let refreshOutcome = { triggered: false, updated: false, onCooldown: false, cooldownNote: "" };

      if (waitAfterExternalClick) {
        setUiState({ text: "↻ Waiting to sync..." });
        refreshOutcome = await waitForNinjaRefresh(beforeCode, beforeFetched, { clickFirst: false });
      } else if (triggerNinjaRefresh && refreshBtn) {
        if (isRefreshButtonOnCooldown(refreshBtn)) {
          refreshOutcome = {
            triggered: false,
            updated: false,
            onCooldown: true,
            cooldownNote: getCooldownNote(refreshBtn, beforeFetched),
          };
        } else {
          setUiState({ text: "↻ Refreshing ninja..." });
          refreshOutcome = await waitForNinjaRefresh(beforeCode, beforeFetched, { clickFirst: true });
        }
      }

      setUiState({ text: auto ? "↻ Auto-syncing..." : "↻ Syncing..." });
      let input;
      for (let attempt = 0; attempt < 9; attempt++) {
        if (window.location.pathname !== initialPath) throw new Error("Character changed. Sync again.");
        const buttons = copyButtons();
        if (buttons.length > 1) throw new Error("More than one PoB export found. Open one character and retry.");
        if (buttons.length && !isRefreshButtonDisabled(buttons[0])) {
          const code = await requestExport(buttons[0]);
          input = code || findPobCodeInPage();
          break;
        }
        if (!buttons.length && (input = findPobCodeInPage())) break;
        await sleep(200);
      }
      if (window.location.pathname !== initialPath) throw new Error("Character changed. Sync again.");
      if (!input) {
        if (bgMode && loginRequired()) {
          const msg = "Sign in to poe.ninja in the opened tab, then click Refresh & Sync.";
          setUiState({
            text: "⚠ Sign in needed",
            title: msg,
            borderColor: "#f87171",
            color: "#f19280",
            disabled: false,
          });
          showToast(`⚠ ${msg}`, "warn", 7000);
          scheduleIdleReset(6000);
          return { ok: false, needsLogin: true, error: msg };
        }
        throw new Error("PoB export unavailable. Wait for Copy PoB code, then click Refresh & Sync.");
      }

      if (!/^https?:\/\/pobb\.in\//i.test(input) && !await validExport(input)) {
        throw new Error("Invalid PoB2 export. Your saved character is unchanged.");
      }
      if (window.location.pathname !== initialPath) throw new Error("Character changed. Sync again.");
      const cleanUrl = window.location.href.replace(/#.*$/, "");
      const resp = await chrome.runtime.sendMessage({
        type: "IMPORT_BUILD",
        input,
        name: extractCharacterName(),
        source: "poe.ninja",
        sourceUrl: cleanUrl,
      });
      if (!resp?.ok) {
        throw new Error(resp?.error || "Could not extract PoB2 code from page.");
      }

      const lastFetched = findLastFetchedValue();
      const lvl = resp.build?.level ? ` Lv ${resp.build.level}` : "";
      const slots = resp.build?.equippedSlots?.length || 0;
      const refreshedLabel = refreshOutcome.updated ? "Refreshed & Synced" : "Synced";
      const fullSummary = `${refreshedLabel} ${resp.build.name}${lvl} (${slots} slots) to PoE Engine Trade.`;

      if (refreshOutcome.onCooldown) {
        const note = refreshOutcome.cooldownNote || `poe.ninja cooldown${lastFetched ? ` (fetched ${lastFetched})` : ""}`;
        setUiState({
          text: "⏳ Synced (cooldown)",
          title: `${note} - synced cached snapshot (${resp.build.name}${lvl}).`,
          borderColor: "#f59e0b",
          color: "#fcd34d",
          disabled: false,
        });
        if (!bgMode) {
          showToast(`⏳ ${note} - synced current snapshot (${resp.build.name}${lvl}).`, "cooldown", 6500);
        }
      } else {
        setUiState({
          text: `✓ Synced${lvl}`,
          title: fullSummary,
          borderColor: "#4ade80",
          color: "#99ce9a",
          disabled: false,
        });
        if (!bgMode) {
          const hint = triggerNinjaRefresh && refreshBtn && !refreshOutcome.updated
            ? " If your level or gear looks old, click poe.ninja's Refresh character button directly and it will auto-sync."
            : "";
          showToast(`✓ ${fullSummary}${hint}`, "ok", hint ? 6500 : 4000);
        }
      }
      scheduleIdleReset(5000);
      return {
        ok: true,
        build: resp.build,
        refreshed: refreshOutcome.updated,
        onCooldown: refreshOutcome.onCooldown,
        cooldownNote: refreshOutcome.cooldownNote || "",
        lastFetched,
      };
    } catch (err) {
      const msg = err?.message || "Sync failed. Copy the PoB code and paste it in the extension popup.";
      setUiState({
        text: "⚠ Sync failed",
        title: msg,
        borderColor: "#f87171",
        color: "#f19280",
        disabled: false,
      });
      if (!bgMode) {
        showToast(`⚠ ${msg}`, "warn", 6000);
      }
      scheduleIdleReset(5000);
      return { ok: false, error: msg, revealTab: bgMode };
    } finally {
      syncInFlight = false;
    }
  }

  // Allow background.js to trigger a silent refresh & sync on an already-open poe.ninja tab
  if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || msg.type !== "PE_NINJA_TRIGGER_SYNC") return false;
      if (!isCharacterPage()) {
        sendResponse({
          ok: false,
          needsLogin: loginRequired(),
          revealTab: true,
          error: "Open the requested poe.ninja character page and retry.",
        });
        return false;
      }
      runSync({ auto: true, triggerNinjaRefresh: true, bgMode: true })
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    });
  }

  // Also auto-sync whenever the user clicks poe.ninja's own "Refresh character" button directly
  document.addEventListener("click", (e) => {
    if (clickingNinjaRefresh || syncInFlight || !isCharacterPage()) return;
    const clickedBtn = e.target?.closest?.("button");
    if (!clickedBtn || clickedBtn.id === BTN_ID) return;
    const txt = String(clickedBtn.textContent || "").replace(/\s+/g, " ").trim();
    if (!/^refresh character$/i.test(txt)) return;
    runSync({ auto: true, triggerNinjaRefresh: false, waitAfterExternalClick: true });
  }, true);

  function notifyBgSyncDone(payload) {
    try {
      if (chrome?.runtime?.id) {
        chrome.runtime.sendMessage({ type: "PE_BG_SYNC_DONE", ...payload }).catch(() => {});
      }
    } catch {}
  }

  let autoSyncStarted = false;
  function maybeRunAutoSync() {
    const hash = window.location.hash || "";
    if (autoSyncStarted || !hash.includes("pe_auto_sync=1")) return;
    const isBgMode = hash.includes("pe_bg=1");
    autoSyncStarted = true;
    try {
      history.replaceState(null, "", window.location.pathname + window.location.search);
    } catch {}

    if (!isCharacterPage()) {
      if (isBgMode) {
        notifyBgSyncDone({
          ok: false,
          needsLogin: loginRequired(),
          revealTab: true,
          error: "Open the requested poe.ninja character page and retry.",
        });
      }
      return;
    }

    const start = Date.now();
    let codeSeenAt = 0;
    const poll = setInterval(async () => {
      const elapsed = Date.now() - start;
      const foundCode = copyButtons().length > 0 || Boolean(findPobCodeInPage());
      const hasRefresh = Boolean(findNinjaRefreshButton());
      const needsSignIn = !foundCode && loginRequired();

      if (foundCode && !codeSeenAt) {
        codeSeenAt = Date.now();
      }

      // On /profile/ pages, allow up to 1.8s after PoB code mounts for Refresh character button to render
      const ready =
        (foundCode && (!isProfilePage() || hasRefresh || needsSignIn || Date.now() - codeSeenAt >= 1800)) ||
        (isBgMode && isProfilePage() && needsSignIn && elapsed >= 3500);

      if (ready) {
        clearInterval(poll);
        const res = await runSync({ auto: true, triggerNinjaRefresh: true, bgMode: isBgMode });
        if (isBgMode) {
          notifyBgSyncDone(res);
        }
      } else if (elapsed >= 14000) {
        clearInterval(poll);
        if (isBgMode) {
          notifyBgSyncDone({
            ok: false,
            needsLogin: needsSignIn,
            revealTab: true,
            error: needsSignIn ? "Sign in to poe.ninja, then click Refresh & Sync."
              : "PoB export not ready. Wait for Copy PoB code, then click Refresh & Sync.",
          });
        }
      }
    }, 350);
  }

  function applyPlacementStyles(btn, placement, refreshBtn) {
    btn.dataset.pePlacement = placement;
    const baseStyle = {
      border: `1px solid ${uiState.borderColor}`,
      background: "#292722",
      color: uiState.color,
      fontFamily: "Segoe UI, system-ui, sans-serif",
      fontSize: "13px",
      fontWeight: "600",
      whiteSpace: "nowrap",
      cursor: uiState.disabled ? "wait" : "pointer",
      transition: "transform 0.12s ease, border-color 0.12s ease, opacity 0.12s ease",
    };

    if (placement === "inline") {
      const refHeight = refreshBtn ? Math.round(refreshBtn.getBoundingClientRect().height) : 0;
      const parentGap = btn.parentElement ? window.getComputedStyle(btn.parentElement).columnGap : "";
      const needsMargin = !parentGap || parentGap === "normal" || parentGap === "0px";
      Object.assign(btn.style, baseStyle, {
        position: "static",
        right: "",
        bottom: "",
        zIndex: "",
        display: "inline-flex",
        alignItems: "center",
        gap: "5px",
        padding: "0 12px",
        marginLeft: needsMargin ? "8px" : "",
        height: refHeight >= 28 && refHeight <= 48 ? `${refHeight}px` : "36px",
        borderRadius: "1px",
        boxShadow: "none",
        flexShrink: "0",
      });
    } else {
      Object.assign(btn.style, baseStyle, {
        position: "fixed",
        right: "18px",
        bottom: "18px",
        zIndex: "99999",
        display: "inline-flex",
        alignItems: "center",
        gap: "5px",
        padding: "10px 15px",
        marginLeft: "",
        height: "auto",
        borderRadius: "1px",
        boxShadow: "0 8px 24px rgba(0,0,0,0.55)",
        flexShrink: "",
      });
    }
  }

  function createSyncButton() {
    const btn = document.createElement("button");
    btn.id = BTN_ID;
    btn.type = "button";
    btn.addEventListener("mouseenter", () => {
      if (!btn.disabled) {
        btn.style.borderColor = "#f5d78c";
        btn.style.transform = "translateY(-1px)";
      }
    });
    btn.addEventListener("mouseleave", () => {
      btn.style.borderColor = uiState.borderColor;
      btn.style.transform = "none";
    });
    btn.addEventListener("click", () => {
      runSync({ auto: false, triggerNinjaRefresh: true });
    });
    return btn;
  }

  function injectOrUpdateButton() {
    if (!isCharacterPage()) {
      document.getElementById(BTN_ID)?.remove();
      maybeRunAutoSync();
      return;
    }

    const refreshBtn = findNinjaRefreshButton();
    const toolbarRow = findToolbarRow(refreshBtn);
    let btn = document.getElementById(BTN_ID);

    if (!btn) {
      btn = createSyncButton();
    }

    if (toolbarRow) {
      if (btn.parentElement !== toolbarRow || btn.dataset.pePlacement !== "inline") {
        toolbarRow.appendChild(btn);
        applyPlacementStyles(btn, "inline", refreshBtn);
      }
    } else if (btn.parentElement !== document.body || btn.dataset.pePlacement !== "floating") {
      document.body?.appendChild(btn);
      applyPlacementStyles(btn, "floating", null);
    }

    applyButtonUi(btn);
    maybeRunAutoSync();
  }

  // SPA navigation + async Svelte toolbar mount observer
  let lastPath = "";
  let mutateTimer = null;
  const checkRouteAndButton = () => {
    if (window.location.pathname !== lastPath) {
      lastPath = window.location.pathname;
      autoSyncStarted = false;
      setTimeout(injectOrUpdateButton, 350);
      return;
    }
    if (!isCharacterPage()) {
      document.getElementById(BTN_ID)?.remove();
      return;
    }
    const existing = document.getElementById(BTN_ID);
    const needsMount = !existing || (existing.dataset.pePlacement === "floating" && Boolean(findNinjaRefreshButton()));
    if (needsMount && !mutateTimer) {
      mutateTimer = setTimeout(() => {
        mutateTimer = null;
        injectOrUpdateButton();
      }, 200);
    }
  };

  const obs = new MutationObserver(checkRouteAndButton);
  obs.observe(document.documentElement, { childList: true, subtree: true });
  checkRouteAndButton();
})();
