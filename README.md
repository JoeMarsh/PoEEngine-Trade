# PoE Engine Trade Copilot (Path of Exile 2 Chrome Extension)

Trade Copilot uses the bundled Path of Building 2 calculator to test stat changes on your equipped gear before searching. PoB2 then checks each complete listing loaded by Trade against your active build. **PoB2 Full** uses Full DPS and **PoB2 Main** uses Combined DPS. Both use PoB2 effective health. The first calculation may take several seconds.

**Verified upgrades only** is on by default with an active build. It shows swaps that improve the selected mix of damage and effective health by more than 0.5%, meet requirements and have no severe warnings. A gain in one stat can outweigh a loss in another. Turn it off to inspect pending checks, estimates and downgrades. The counter covers loaded items. Use **Load More** on Trade to check another group.

PoE Engine supplies quick estimates and runs paired combat trials using the verified stats where supported. **Auto** selects Campaign at levels 1–64, Early Maps at 65–79 and T15 at 80+. **Best Combat Sim** sorts by the trial results. Turning trials off keeps PoB2 comparisons active.

The popup offers an optional connection to a local Overlay with Trade sync enabled. Use its port and pairing token, grant localhost access, then reload Trade. Only matching exports and calculator revisions share a worker. For lower memory use while paired, clear **Help Overlay with large searches** and reload Trade. If the connection fails, the bundled calculator takes over. Choose **Browser only** to revoke access and reload Trade.

## Features

- **Remember Instant Buyout.** Choose Instant Buyout on Trade or in Upgrade Hunter. Your slot searches and **Loosen Filter** use it until you choose another availability option or untick the box. This preference only filters results.

- **Instant Inline Upgrade & Value Badges on `/trade2`:** Every trade card shows net **DPS %**, **EHP %**, **Value per Divine (`% / Div`)**, and flat Life / ES / Spirit / Resist deltas against your equipped item in that slot (automatically comparing both Ring 1 & Ring 2 or Weapon 1 & Weapon 2 to highlight the best slot).
- **Build-Breaker Warnings:** Immediately flags items that drop Elemental/Chaos resistances below cap, lose required Str/Dex/Int attributes, or reduce Spirit.
- **Hidden Craft & Rune Potential Preview:** Detects empty Rune/Soul Core sockets, missing quality, and open prefix/suffix slots and simulates socketing optimal Runes/Quality right inside WASM so you spot underpriced craftable steals.
- **Weakest Slots** suggests places to start. Selecting Search tests individual modifiers on a copy of the active item. The results set trade weights or a minimum item stat, such as shield armour. The search respects budget, level and availability. A guide's named unique takes priority. Inactive weapons need an export with that set active.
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

1. Extract the release ZIP, or build it locally using the steps below.
2. Open Chrome's Extensions page and enable Developer mode.
3. Choose **Load unpacked** and select the extracted directory or the local build in **dist/pob-lab**.
4. Import your build via the toolbar popup (or visit `poe.ninja` / `poeengine.com` and click Sync), then open `https://www.pathofexile.com/trade2`.

## Development & Patch-Day Sync

Use Node 22+, Python 3.12+ with the engine dependencies, and local Git clones containing both revisions pinned in scripts/stage-hybrid.py. Set POE_ENGINE and POB_ROOT to override the default sibling engine and its vendored PoB checkout. Set PYTHON to the engine environment's Python executable.

```bash
npm ci --ignore-scripts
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
