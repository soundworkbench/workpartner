# Orca web branding

`rebrand-orca.py` runs after the official Orca package is copied into the image.
It changes only `web-index.html`, the static-file allowlist and its own generated
`assets/wp-*` files. Upstream bundles, desktop `index.html` and LICENSE stay intact.
Re-running removes old generated hashes and their allowlist entries.

The brand assets and resolved `skin.json` come from the selected organization.
`productName.zh` defaults to 工作伙伴; `productName.en` is carried in the runtime
configuration. `orcaDefaultBotName` is materialized from
`features.orca.defaultBot.name` (default 工作伙伴). Direct callers can also supply
`brand/organization.json`. No organization identity is embedded in these sources.

## Verified upstream contract: 1.4.281

- The browser bridge in `web-*.js` reads `orca.web.settings.v1` and normalizes
  `uiLanguage`; `settings.get` merges selected server settings, **not** the server's
  language. `client-*.js` applies that preference and loads the `zh` catalog.
  `boot.js` is an external, content-hashed **synchronous** script before the module
  entry. It adds `uiLanguage: "zh"` only when the property is absent, retaining
  other settings and all existing choices (including `system` and `zh-Hant`).
  Storage failures do not prevent the original page from starting.
- The titlebar uses `.titlebar-app-name-main`. Landing uses an `h1.text-4xl`
  beside a `div.size-20 > img`, inside the empty `.absolute.inset-0` surface.
  Its `.absolute.bottom-6` footer is the GitHub star/open control. Only that footer
  is hidden; Projects and Orca Mobile remain untouched.
- Bot groups expose `data-bot-sidebar-entry`. Their native home card uses
  `data-worktree-card-surface="true"`; expanded chat rows use
  `data-bot-sidebar-chat` and the Home Chat / 主聊天 label. In this release the
  bot card's click handler also opens its Home Chat, so folded chat lists work.
  Matching is scoped to the exact configured bot name. Ambiguous names do nothing.
- Navigation is attempted once per page load, after a 350 ms restoration grace
  period, only while the empty landing is present. Saved workspaces, active chat
  cards or trusted pointer/keyboard input prevent it. Input is observed
  from the synchronous bootstrap, including while Orca is loading. Returning to
  the landing later does not navigate again.
- The provisioning utility has English UI selectors. Its disposable browser
  profile explicitly saves English before navigation; it does not change the
  default for users or write any server language setting. It selects the blank
  page target instead of Chromium's internal toolbar, scrolls the agent picker
  into view and retries it if a delayed first-run tip covered its initial click.

There are no imports from private React stores, network interceptors, global
fetch/WebSocket patches or minified bundle edits. DOM branding preserves the
original text nodes and click handlers. An upstream DOM change may disable these
enhancements; repeat the optional real-package browser check when upgrading Orca.

## Checks

```sh
python3 image/tests/rebrand-orca.test.py
npm ci --prefix tools/browser-tests --ignore-scripts
CHROMIUM_BIN=/path/to/chrome node tools/browser-tests/orca-brand.mjs
```

The Python suite also checks a temporary copy of `/opt/orca/out/web` when present.
The repository's `*.test.py` naming requires direct invocation; Python's
`-m unittest image/tests/rebrand-orca.test.py` interprets `.test` as a module and
cannot import that filename. `tools/check.sh` already invokes these files directly.

For the real web UI and allowlist server check, additionally set `ORCA_WEB_DIR`
and `ORCA_REAL_BIN` to a matching official package. This starts a temporary
loopback daemon with isolated home/data directories, pairs a browser, creates a
test bot and checks Chinese, automatic Home Chat entry, and an English preference
surviving reload. The installed package and running service are never changed.
`PLAYWRIGHT_MODULE` optionally names an already installed `playwright-core`.
Screenshots are written to `tools/browser-tests/output` (ignored by Git).
