export function aiScoreClient(options = {}) {
  return `
;(${install.toString()})(${JSON.stringify({ autoPopupDaily: options.autoPopupDaily === true })});`;
}
function install(options = {}) {
  try {
    if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', () => install(options), { once: true }); return; }
    const label = '我的评分', node = (tag, text, cls) => { const el = document.createElement(tag); if (text !== undefined) el.textContent = text; if (cls) el.className = cls; return el; };
    let dialog, latestDate = null, manuallyOpened = false, pendingTimer = null, pendingChecks = 0;
    const style = () => {
      if (document.querySelector('style[data-wp-ai-score-style]')) return;
      const s = node('style'); s.dataset.wpAiScoreStyle = ''; s.textContent = '.wp-ai-score-dialog{position:fixed;inset:0;margin:auto;width:min(760px,calc(100vw - 20px));height:min(760px,calc(100dvh - 20px));max-width:calc(100vw - 20px);max-height:calc(100dvh - 20px);padding:0;border:0;border-radius:20px;background:#fff;box-shadow:0 20px 60px #0f172a55;overflow:hidden}.wp-ai-score-dialog::backdrop{background:#0f172a66}.wp-ai-score-box{height:100%;display:flex;flex-direction:column}.wp-ai-score-head{height:46px;flex:none;display:flex;align-items:center;justify-content:space-between;padding:0 12px 0 18px;border-bottom:1px solid #e5e7eb;font:600 15px/1.3 system-ui;color:#172033}.wp-ai-score-actions{display:flex;align-items:center;gap:8px}.wp-ai-score-open{color:#2563eb;text-decoration:none;font:13px system-ui}.wp-ai-score-close{border:0;background:transparent;color:#64748b;font-size:24px;line-height:1;cursor:pointer;padding:2px 8px}.wp-ai-score-frame{border:0;width:100%;flex:1;min-height:0}@media(max-width:390px){.wp-ai-score-dialog{width:100vw;height:100dvh;max-width:100vw;max-height:100dvh;border-radius:0}}'; document.head.append(s);
    };
    function mount() {
      if (dialog) return;
      style(); dialog = node('dialog', '', 'wp-ai-score-dialog');
      const box = node('div', undefined, 'wp-ai-score-box'), head = node('div', undefined, 'wp-ai-score-head'), title = node('strong', label), actions = node('div', undefined, 'wp-ai-score-actions');
      const open = node('a', '新窗口打开', 'wp-ai-score-open'); open.href = '/_wp/ai-score'; open.target = '_blank'; open.rel = 'noopener';
      const close = node('button', '×', 'wp-ai-score-close'); close.type = 'button'; close.setAttribute('aria-label', '关闭'); close.addEventListener('click', () => closeDialog());
      const frame = node('iframe', undefined, 'wp-ai-score-frame'); frame.src = '/_wp/ai-score?embed=1'; frame.title = label; frame.loading = 'lazy';
      actions.append(open, close); head.append(title, actions); box.append(head, frame); dialog.append(box); document.body.append(dialog);
      dialog.addEventListener('cancel', event => { event.preventDefault(); closeDialog(); });
      dialog.addEventListener('click', event => { if (event.target === dialog) closeDialog(); });
    }
    function closeDialog() {
      if (!dialog) return;
      dialog.close();
      if (latestDate) try { localStorage.setItem('wp-ai-score-seen', latestDate); } catch {}
    }
    function stopPendingReview() {
      if (pendingTimer !== null) { clearTimeout(pendingTimer); pendingTimer = null; }
    }
    function resetPickMenu() {
      document.querySelectorAll('.wp-pick-menu').forEach(menu => menu.remove?.() || menu.parentNode?.removeChild?.(menu));
      document.querySelectorAll('button.wp-user[aria-expanded="true"], .wp-pick-menu-trigger[aria-expanded="true"]').forEach(trigger => trigger.setAttribute('aria-expanded', 'false'));
    }
    function openDialog(date, manual = false) {
      if (manual) { manuallyOpened = true; stopPendingReview(); }
      if (date) latestDate = date;
      const existing = Boolean(dialog);
      mount();
      if (existing || dialog.open) { const frame = dialog.querySelector?.('.wp-ai-score-frame'); if (frame) frame.src = `/_wp/ai-score?embed=1&_=${Date.now()}`; }
      if (dialog.open) return;
      dialog.showModal();
    }
    function installMenu() {
      document.querySelectorAll('.wp-settings-menu').forEach(menu => {
        if (menu.querySelector('[data-wp-ai-score]')) return;
        const entry = node('button', label, 'wp-pick-item'); entry.type = 'button'; entry.setAttribute('role', 'menuitem'); entry.dataset.wpAiScore = '';
        entry.addEventListener('click', event => { event.stopPropagation(); resetPickMenu(); openDialog(undefined, true); });
        const logout = [...menu.querySelectorAll('[role="menuitem"]')].at(-1); menu.insertBefore(entry, logout || null);
      });
    }
    const observer = new MutationObserver(installMenu); observer.observe(document.documentElement, { childList: true, subtree: true }); installMenu();
    if (options.autoPopupDaily === true) {
      const checkDailyPopup = async () => {
        try {
          const response = await fetch('/_wp/api/ai-score/me', { credentials: 'same-origin', cache: 'no-store' }); if (!response.ok) return;
          const data = await response.json(), date = typeof data.latestDate === 'string' ? data.latestDate : '';
          if (!date || data.pending === true) {
            if (!date) { if (data.pending !== true) stopPendingReview(); return; }
            const seen = localStorage.getItem('wp-ai-score-seen') === date;
            if (manuallyOpened || dialog?.open || document.querySelector('dialog[open]') || seen) { stopPendingReview(); return; }
            if (pendingChecks < 3) {
              pendingChecks += 1;
              pendingTimer = setTimeout(() => { pendingTimer = null; void checkDailyPopup(); }, 120000);
            }
            return;
          }
          stopPendingReview();
          if (localStorage.getItem('wp-ai-score-seen') === date) return;
          if (manuallyOpened || document.querySelector('dialog[open]')) return;
          latestDate = date; openDialog(date);
        } catch {}
      };
      Promise.resolve().then(checkDailyPopup);
    }
  } catch {}
}
