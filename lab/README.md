# Local Preview experiments

The package script stages the production scripts here in dist/pob-lab. The generated ZIP includes the reviewed browser worker, offline calculator and licenses. No native messaging registration is required. The experimental two-process native runner is excluded from the package.

Run the paired test harness described in the sibling Overlay lab README. Rerun the Trade package command before running the browser tests. Keep compare.lua synchronized with the Overlay bridge.

Standalone mode starts one worker. With at least 8 GB of reported memory, more than eight queued items can use two workers on four or more logical CPUs. At least 24 queued items can use three on twelve or more logical CPUs. The extra workers exit after 12 idle seconds and the primary after 45. Each lane keeps its export and accepts at most two pending items from the page. A different tab or an idle restart triggers a fresh export check.

Connected mode uses the active Overlay worker for matching builds and optionally one browser worker for large searches on the highest tier. Clear **Help Overlay with large searches** and reload Trade to minimize memory while connected. If Overlay becomes unavailable or the export or revision differs, the bundled calculator takes over.

The package script runs the pinned item loader once to index unique requirements. It checks the optimized 53-bit operators against the original implementations on 26,896 input pairs. These checks and the source replacement guards must pass before packaging. Rebuild before measuring. For paired tests, turn off browser help in the disposable popup before pairing when asserting every request uses Overlay. When testing assistance, check both transports, keep the full comparison assertions and compare the logs with the same reference.

Verified results replace the listing score and feed the Rust simulator, including the saved sorting modes. The popup can pair for the browser session. See the Overlay runbook for details and version checks.

The browser build uses local Wasmoon and the engine's Lua 5.4 transpiler. The runtime adapter formats integral roll values like LuaJIT before modifier parsing. Removing that conversion can turn a valid percentage into an unparsed modifier and change the entire baseline. Rerun parity checks after any engine, Preview, data or adapter change.
