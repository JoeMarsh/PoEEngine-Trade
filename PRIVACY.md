# Privacy Policy — PoE Engine Trade Copilot

**Last updated:** 2026-12-26

PoE Engine Trade Copilot is an open-source browser extension licensed under the Apache License 2.0.

## What This Extension Does NOT Do
- **No cookies or session tokens read:** This extension never accesses `POESESSID`, authentication cookies, or private account credentials.
- **No analytics or tracking:** Zero telemetry, zero ad trackers, zero third-party analytics SDKs.
- **No background scraping of Path of Exile servers:** On `pathofexile.com/trade2/*`, the extension only evaluates listings already loaded by your browser in your active search tab.

## What Data Is Processed & Stored
- **Local storage only (`chrome.storage.local`):** Your imported Path of Building 2 share codes, synced `poe.ninja` / `poeengine.com` build snapshots, active slot selection, Instant Buyout preference, currency conversion ratio, live-search alert preferences, open panels, and up to 50 expanded listing IDs are stored strictly on your own device in Chrome local storage.
- **Clipboard.** Copy item and Copy PoB2 for overlay write the selected item or active build code to the system clipboard when clicked. You decide where to paste it.
  When you sync a character on poe.ninja, the extension can activate **Copy PoB code** and capture the outgoing export locally for up to 1.2 seconds. It never reads the clipboard or needs clipboard permissions.
- **Local WebAssembly evaluation:** All item parsing, upgrade percentage math, build-breaker checks, and rune/socket potential calculations execute 100% locally inside the bundled Rust WebAssembly module (`extension/wasm/poe2_accel.wasm`).
- **Explicit user-triggered fetches only:**
  - When you paste a `pobb.in` link, the extension fetches the public raw PoB2 share code from `https://pobb.in/<id>/raw` (falling back to `https://poeengine.com/api/pobb?id=<id>` if needed).
  - When you click **Sync** on a public `poe.ninja` character URL, the extension fetches that character's public PoB2 code from `poe.ninja`.
  - When you click **Verify Exact on PoE Engine**, it opens `https://poeengine.com` in a new tab so you can inspect the item in full headless PoB2.

## Permissions Justification
- `storage`: Save your active character builds and display settings locally.
- Host access strictly limited to:
  - `https://www.pathofexile.com/trade2/*` — Render inline upgrade badges and the Trade Copilot drawer on PoE2 Trade.
  - `https://poe.ninja/*` — Provide a 1-click "Sync to Trade Copilot" button on PoE2 character pages.
  - `https://poeengine.com/*` — Automatically sync your saved/active builds from PoE Engine.
  - `https://pobb.in/*` — Fetch public PoB2 share codes when you paste a `pobb.in` link.

## Contact
Questions or privacy reports can be filed via GitHub Issues on `JoeMarsh/PoEEngine-Trade`.
