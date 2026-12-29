# Privacy Policy — PoE Engine Trade Copilot

**Last updated:** 2026-12-29

PoE Engine Trade Copilot is an open-source browser extension licensed under the Apache License 2.0.

## What This Extension Does NOT Do
- **No cookies or session tokens read:** This extension never accesses `POESESSID`, authentication cookies, or private account credentials.
- **No analytics or tracking:** Zero telemetry, zero ad trackers, zero third-party analytics SDKs.
- **No background scraping of Path of Exile servers:** On `pathofexile.com/trade2/*`, the extension only evaluates listings already loaded by your browser in your active search tab.

## What Data Is Processed & Stored
- **Saved preferences and builds.** Your imported Path of Building 2 share codes, synced `poe.ninja` / `poeengine.com` build snapshots, active slot selection, Instant Buyout preference, currency conversion ratio, live-search alert preferences, open panels, and up to 50 expanded listing IDs are stored strictly on your own device in Chrome local storage.
- **Clipboard.** Copy item and Copy PoB2 for overlay write the selected item or active build code to the system clipboard when clicked. You decide where to paste it.
  When you sync a character on poe.ninja, the extension can activate **Copy PoB code** and capture the outgoing export locally for up to 1.2 seconds. It never reads the clipboard or needs clipboard permissions.
- The bundled Rust and PoB2 calculators process imported builds and copied items locally. A hidden extension document hosts the browser calculation workers. They stop after an idle period.
- **Optional Overlay connection.** Choosing Use Overlay requests access to 127.0.0.1. The extension stores the port, browser assistance preference and user-entered pairing token in trusted browser session storage. It sends a build digest, calculator revision and item text with the token to the selected local Overlay. Choose Browser only to clear the token, revoke the optional permission and reload Trade tabs.
- **Explicit user-triggered fetches only:**
  - When you paste a `pobb.in` link, the extension fetches the public raw PoB2 share code from `https://pobb.in/<id>/raw` (falling back to `https://poeengine.com/api/pobb?id=<id>` if needed).
  - When you click **Sync** on a public `poe.ninja` character URL, the extension fetches that character's public PoB2 code from `poe.ninja`.
  - When you click **Verify Exact on PoE Engine**, it opens `https://poeengine.com` in a new tab so you can inspect the item in full headless PoB2.

## Permissions Justification
- `storage`: Save your active character builds and display settings locally.
- The offscreen permission lets the calculation run in a worker while the page remains responsive.
- Optional localhost access allows pairing with Overlay.
- Required host access covers the following sites.
  - `https://www.pathofexile.com/trade2/*` — Render inline upgrade badges and the Trade Copilot drawer on PoE2 Trade.
  - `https://poe.ninja/*` — Provide a 1-click "Sync to Trade Copilot" button on PoE2 character pages.
  - `https://poeengine.com/*` — Automatically sync your saved/active builds from PoE Engine.
  - `https://pobb.in/*` — Fetch public PoB2 share codes when you paste a `pobb.in` link.

## Contact
Questions or privacy reports can be filed via GitHub Issues on `JoeMarsh/PoEEngine-Trade`.
