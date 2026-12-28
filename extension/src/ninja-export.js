// Only the page world can see the write issued by the site's Copy PoB button.
// No extension APIs here. Never read the clipboard or leave a permanent hook.
(() => {
  let active = false;
  document.addEventListener("pe-request-pob", event => {
    const button = event.target;
    const path = location.pathname;
    if (active || !/^\/(?:poe2\/)?(?:profile|builds)\/.+\/character\//i.test(path) ||
        !button.matches?.("button,a,[role=button]") ||
        !/^copy (?:to )?pob2?(?: code)?$/i.test((button.textContent || button.ariaLabel || "").trim())) return;
    const clipboard = navigator.clipboard;
    const original = clipboard?.writeText;
    if (!original) return;
    const previous = Object.getOwnPropertyDescriptor(clipboard, "writeText");
    let timer;
    function restore() {
      clearTimeout(timer);
      document.removeEventListener("pointerdown", restore, true);
      document.removeEventListener("keydown", restore, true);
      active = false;
      if (clipboard.writeText !== capture) return;
      if (previous) Object.defineProperty(clipboard, "writeText", previous);
      else delete clipboard.writeText;
    }
    async function capture(value) {
      const code = String(value).trim();
      if (!active || location.pathname !== path || code.length > 153580 || !/^[\w+/=-]{80,}$/.test(code))
        return original.call(clipboard, value);
      restore();
      button.dispatchEvent(new CustomEvent("pe-pob-result", {detail:code}));
    }
    try {
      Object.defineProperty(clipboard, "writeText", {value:capture, configurable:true, writable:true});
      active = true;
      document.addEventListener("pointerdown", restore, true);
      document.addEventListener("keydown", restore, true);
      timer = setTimeout(restore, 1200);
      button.click();
    } catch { restore(); }
  }, true);
})();
