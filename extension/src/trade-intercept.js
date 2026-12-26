/**
 * Passive MAIN-world listener for PoE2 Trade (`/api/trade2/fetch/`).
 *
 * Never makes extra requests to Grinding Gear Games and never reads cookies.
 * Simply clones the JSON response of `/api/trade2/fetch/` requests that the
 * user's own Trade2 page already executed and forwards item objects to our
 * isolated content script (`content-trade.js`) via window.postMessage.
 */
(() => {
  if (window.__POE_ENGINE_TRADE_INTERCEPT__) return;
  window.__POE_ENGINE_TRADE_INTERCEPT__ = true;

  const FETCH_RE = /\/api\/trade2\/fetch\//i;
  const MSG_TYPE = "POE_ENGINE_TRADE_FETCH";

  function emitPayload(json) {
    if (!json || !Array.isArray(json.result) || !json.result.length) return;
    try {
      window.postMessage(
        {
          source: "poe-engine-trade-intercept",
          type: MSG_TYPE,
          items: json.result,
        },
        window.location.origin
      );
    } catch {
      // ignore cross-origin or structured clone failures
    }
  }

  // Wrap window.fetch passively
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function (...args) {
      const url = typeof args[0] === "string" ? args[0] : (args[0]?.url || "");
      const promise = origFetch.apply(this, args);
      if (FETCH_RE.test(url)) {
        promise
          .then((resp) => {
            if (!resp || !resp.ok) return;
            resp.clone().json().then(emitPayload).catch(() => {});
          })
          .catch(() => {});
      }
      return promise;
    };
  }

  // Wrap XMLHttpRequest passively (PoE Trade uses XHR / axios in some views)
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__peTradeUrl = typeof url === "string" ? url : String(url || "");
    return origOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    if (this.__peTradeUrl && FETCH_RE.test(this.__peTradeUrl)) {
      this.addEventListener(
        "load",
        function () {
          if (this.status >= 200 && this.status < 300) {
            try {
              const data = typeof this.response === "string"
                ? JSON.parse(this.response)
                : (this.responseText ? JSON.parse(this.responseText) : null);
              emitPayload(data);
            } catch {
              // ignore non-JSON responses
            }
          }
        },
        { once: true }
      );
    }
    return origSend.apply(this, args);
  };
})();
