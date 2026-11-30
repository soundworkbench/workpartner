/* Runs synchronously before Orca's module graph. Verified with Orca 1.4.281. */
(() => {
  "use strict";
  try {
    const key = "orca.web.settings.v1";
    const settings = JSON.parse(localStorage.getItem(key) || "{}");
    if (settings && typeof settings === "object" && !Array.isArray(settings)
        && !Object.hasOwn(settings, "uiLanguage")) {
      localStorage.setItem(key, JSON.stringify({ ...settings, uiLanguage: "zh" }));
    }
  } catch { /* Restricted/corrupt storage must not prevent Orca from starting. */ }

  const controller = new AbortController();
  const state = { interacted: false, stop: () => controller.abort() };
  window.__wpOrcaBoot = state;
  for (const type of ["pointerdown", "click", "keydown", "touchstart"]) {
    document.addEventListener(type, event => {
      if (event.isTrusted) {
        state.interacted = true;
        controller.abort();
      }
    }, { capture: true, passive: true, signal: controller.signal });
  }
})();
