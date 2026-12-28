# PoE Engine Trade Copilot (Path of Exile 2 Chrome Extension)

Open-source Chrome / Chromium extension for [`pathofexile.com/trade2`](https://www.pathofexile.com/trade2) powered by PoE Engine's local compiled Rust WebAssembly evaluator (`poe2_accel.wasm`).

Evaluate every listed item on PoE2 Trade against your actual character in `< 1 ms` per item — with zero cookie access, zero tracking, and zero external API spam.

## Features

- **Remember Instant Buyout.** Choose Instant Buyout on Trade or in Upgrade Hunter. Your slot searches and **Loosen Filter** use it until you choose another availability option or untick the box. This preference only filters results.

- **Instant Inline Upgrade & Value Badges on `/trade2`:** Every trade card shows net **DPS %**, **EHP %**, **Value per Divine (`% / Div`)**, and flat Life / ES / Spirit / Resist deltas against your equipped item in that slot (automatically comparing both Ring 1 & Ring 2 or Weapon 1 & Weapon 2 to highlight the best slot).
- **Build-Breaker Warnings:** Immediately flags items that drop Elemental/Chaos resistances below cap, lose required Str/Dex/Int attributes, or reduce Spirit.
- **Hidden Craft & Rune Potential Preview:** Detects empty Rune/Soul Core sockets, missing quality, and open prefix/suffix slots and simulates socketing optimal Runes/Quality right inside WASM so you spot underpriced craftable steals.
- **One-Click Weakest-Slot Upgrade Hunter:** Ranks all equipped gear slots by upgrade headroom and opens a native PoE2 `/trade2` weighted-sum search tailored to your build's exact stat priorities + Divine budget cap.
- **One-Click Page Sorting & Smart Live-Search Alerts:** Sort loaded `/trade2` results by **Best Overall Upgrade**, **Best DPS**, **Best EHP**, or **Best % per Divine**, and highlight live-search hits above your `%` upgrade threshold.
- **Honest Two-Tier Verification:** Marks items with exotic uniques, `+Skill Levels`, conversions, or unrecognized modifiers as `Needs exact PoB2 check` with a 1-click deep-link to verify in full headless PoB2 on [poeengine.com](https://poeengine.com).
- **Effortless Character Sync (No Cookie Hacks):**
  - 1-click **"Sync to Trade Copilot"** button injected directly on `poe.ninja` PoE2 character pages (connect your PoE account once at `poe.ninja/account` — works even if you're not on the ladder!).
  - Automatic background sync with your saved/active builds on [poeengine.com](https://poeengine.com).
  - Direct paste of any **PoB2 share code**, **`pobb.in` link**, or **`poe.ninja` character URL**.

## Privacy & Trust

- **Zero cookie access:** Never requests the `cookies` permission and never touches `POESESSID`.
- **100% local evaluation:** `poe2_accel.wasm` runs locally inside the extension's Manifest V3 service worker (`wasm-unsafe-eval` scoped strictly to extension pages).
- **Zero extra requests to GGG:** Passively reads listings already loaded in your active `/trade2` tab (with DOM fallback).
- See [PRIVACY.md](PRIVACY.md) for the complete permission breakdown.

## Install (Load Unpacked in Chrome / Edge / Brave)

1. Clone this repo (or download a release zip).
2. Ensure `extension/wasm/poe2_accel.wasm` is synced:
   ```bash
   npm run sync
   # Or fetch the latest verified WASM binary from poeengine.com without a local engine checkout:
   npm run sync:remote
   ```
3. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the `extension/` folder.
4. Import your build via the toolbar popup (or visit `poe.ninja` / `poeengine.com` and click Sync), then open `https://www.pathofexile.com/trade2`.

## Development & Patch-Day Sync

Zero external npm dependencies (requires Node.js 20+):

```bash
# Sync poe2_accel.wasm + manifest from sibling PoEEngine-Web / Pathofexile2BuildEngine checkout
npm run sync

# Sync from a custom path or directly from https://poeengine.com/data/wasm/manifest.json
node scripts/sync-wasm.mjs --from ../PoEEngine-Web/site/data/wasm
npm run sync:remote

# Verify bundled WASM hash, exports, and template count without modifying files
node scripts/sync-wasm.mjs --verify-only

# Run automated unit + real WASM integration tests
npm test

# Build a clean Chrome Web Store release zip in dist/
npm run package
```

## License

Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) for attribution details.
