(() => {
  "use strict";
  const config = /* __WP_CONFIG__ */ {};
  const boot = window.__wpOrcaBoot || { interacted: true, stop() {} };
  let finished = false;
  let sawLanding = false;
  let pending = null;

  // Preserve React-owned nodes and handlers: only change leaf text/attributes.
  function replaceText(element, pattern, replacement) {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const value = node.data.replace(pattern, () => replacement);
      if (value !== node.data) node.data = value;
    }
  }

  function brandTitle() {
    if (/^(Orca Web|Orca)$/.test(document.title)) document.title = config.name;
  }

  function landing() {
    for (const heading of document.querySelectorAll("h1.text-4xl")) {
      const column = heading.parentElement;
      const frame = column?.querySelector(":scope > div.size-20");
      const logo = frame?.querySelector("img");
      const surface = column?.parentElement?.parentElement;
      if (!logo || !surface?.matches(".absolute.inset-0")
          || !/^(ORCA|Orca)$/.test(heading.textContent.trim()) && !heading.hasAttribute("data-wp-orca-heading")) continue;
      heading.setAttribute("data-wp-orca-heading", "");
      replaceText(heading, /^(ORCA|Orca)$/, config.name);
      if (logo.getAttribute("src") !== config.logo) logo.setAttribute("src", config.logo);
      if (logo.alt !== config.name) logo.alt = config.name;
      if (!frame.hasAttribute("data-wp-orca-logo-frame")) frame.setAttribute("data-wp-orca-logo-frame", "");
      // The landing footer contains the upstream star/open button in every locale.
      for (const button of surface.querySelectorAll(".absolute.bottom-6 button, .absolute.bottom-6 a")) {
        if (!button.hasAttribute("data-wp-orca-github")) button.setAttribute("data-wp-orca-github", "");
      }
      return surface;
    }
    return null;
  }

  function stop() {
    finished = true;
    clearTimeout(pending);
    pending = null;
    boot.stop();
  }

  function hasRestoredWorkspace() {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key === "orca.web.workspaceSession.v1" || key?.startsWith("orca.web.workspaceSession.v1.")) {
          if (JSON.parse(localStorage.getItem(key))?.activeWorktreeId) return true;
        }
      }
    } catch { return true; }
    return false;
  }
  if (hasRestoredWorkspace()) stop();

  function homeRow() {
    const matches = [];
    for (const entry of document.querySelectorAll("[data-bot-sidebar-entry]")) {
      const card = entry.querySelector('[data-worktree-card-surface="true"]');
      if (!card || !Array.from(card.querySelectorAll("span,div")).some(node =>
        node.childElementCount === 0 && node.textContent.trim() === config.defaultBot)) continue;
      // Home Chat rows may be folded. In 1.4.281 the bot card itself opens Home Chat.
      const home = Array.from(entry.querySelectorAll("[data-bot-sidebar-chat]")).find(node =>
        /^(Home Chat|主聊天|主对话)(?:\s|$)/.test(node.getAttribute("aria-label") || node.textContent.trim()));
      matches.push(home || card);
    }
    // Ambiguous names on paired hosts are left for the user to choose.
    return matches.length === 1 ? matches[0] : null;
  }

  function hasActiveChat() {
    return document.querySelector('[data-worktree-card-active="primary"], [data-bot-sidebar-chat][aria-current="true"]');
  }

  function autoOpen(surface) {
    if (finished) return;
    if (boot.interacted || (sawLanding && !surface)) return stop();
    if (!surface || surface.getClientRects().length === 0) return;
    sawLanding = true;
    if (hasActiveChat()) return stop();
    const target = homeRow();
    if (!target || pending !== null) return;
    // Give initial workspace restoration a chance to settle, then recheck all guards.
    pending = setTimeout(() => {
      pending = null;
      if (finished || boot.interacted || !surface.isConnected || !homeRow() || hasActiveChat()
          || hasRestoredWorkspace() || document.querySelector('[role="dialog"]')) return stop();
      if (homeRow() !== target || target.getClientRects().length === 0) return;
      stop();
      target.click();
    }, 350);
  }

  function refresh() {
    brandTitle();
    for (const name of document.querySelectorAll(".titlebar-app-name-main")) {
      if (name.textContent.trim() !== "Orca" && !name.classList.contains("wp-orca-name")) continue;
      replaceText(name, /^Orca$/, config.name);
      name.classList.add("wp-orca-name");
      const container = name.closest(".titlebar-app-name");
      if (container?.getAttribute("aria-label") !== config.name) container?.setAttribute("aria-label", config.name);
    }
    autoOpen(landing());
  }
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; refresh(); });
  }).observe(document.documentElement, {
    childList: true, subtree: true, characterData: true,
    attributes: true, attributeFilter: ["data-worktree-card-active", "aria-current", "src"],
  });
  refresh();
})();
