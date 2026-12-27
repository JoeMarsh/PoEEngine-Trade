#!/usr/bin/env node
/**
 * Single sync script for PoE Engine Trade Copilot.
 *
 * Syncs the compiled Rust WebAssembly evaluator (`poe2_accel.wasm`) and its
 * provenance manifest from either:
 *   1. A local sibling checkout (`../PoEEngine-Web` or `../Pathofexile2BuildEngine`),
 *   2. An explicit local path (`--from <file-or-dir>`), or
 *   3. The live PoE Engine release endpoint (`--remote [manifest-url]`).
 *
 * Also verifies WASM magic bytes, SHA-256 integrity, required exports, and live
 * `poe2_wasm_template_count()` before writing to `extension/wasm/`.
 *
 * Usage:
 *   node scripts/sync-wasm.mjs
 *   node scripts/sync-wasm.mjs --from G:/PoEEngine-Web/site/data/wasm
 *   node scripts/sync-wasm.mjs --remote
 *   node scripts/sync-wasm.mjs --verify-only
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const DEST_DIR = path.join(REPO_ROOT, "extension", "wasm");
const DEST_WASM = path.join(DEST_DIR, "poe2_accel.wasm");
const DEST_MANIFEST = path.join(DEST_DIR, "wasm-manifest.json");

const DEFAULT_REMOTE_MANIFEST = "https://poeengine.com/data/wasm/manifest.json";
const REQUIRED_EXPORTS = [
  "memory",
  "wasm_alloc",
  "wasm_free",
  "poe2_wasm_version",
  "poe2_wasm_template_count",
  "poe2_wasm_paste_parse_item",
  "poe2_wasm_paste_evaluate_upgrade",
  "poe2_wasm_sim_combat_batch",
];

function parseArgs(argv) {
  const opts = {
    from: null,
    remote: false,
    remoteUrl: DEFAULT_REMOTE_MANIFEST,
    verifyOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--from" && argv[i + 1]) {
      opts.from = argv[++i];
    } else if (arg === "--remote") {
      opts.remote = true;
      if (argv[i + 1] && !argv[i + 1].startsWith("--")) {
        opts.remoteUrl = argv[++i];
      }
    } else if (arg === "--verify-only") {
      opts.verifyOnly = true;
    } else if (arg === "-h" || arg === "--help") {
      console.log(`Usage: node scripts/sync-wasm.mjs [--from <path>] [--remote [url]] [--verify-only]`);
      process.exit(0);
    }
  }
  return opts;
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function assertWasmMagic(buf, label) {
  if (!buf || buf.length < 8 || buf[0] !== 0x00 || buf[1] !== 0x61 || buf[2] !== 0x73 || buf[3] !== 0x6d) {
    throw new Error(`${label} is not a valid WebAssembly binary (bad magic bytes).`);
  }
}

async function probeWasm(buf) {
  assertWasmMagic(buf, "poe2_accel.wasm");
  const { instance } = await WebAssembly.instantiate(buf, {});
  const ex = instance.exports;
  for (const name of REQUIRED_EXPORTS) {
    if (!ex || typeof ex[name] === "undefined") {
      throw new Error(`poe2_accel.wasm missing required export "${name}".`);
    }
  }
  const wasmVersion = Number(ex.poe2_wasm_version());
  const templateCount = Number(ex.poe2_wasm_template_count());
  const hasCombatSim = typeof ex.poe2_wasm_sim_combat_batch === "function";
  if (!Number.isFinite(templateCount) || templateCount < 100) {
    throw new Error(`Unexpected templateCount from poe2_accel.wasm: ${templateCount}`);
  }
  return { wasmVersion, templateCount, hasCombatSim };
}

function readEngineVersionFromPyproject(pyprojectPath) {
  if (!pyprojectPath || !fs.existsSync(pyprojectPath)) return null;
  try {
    const text = fs.readFileSync(pyprojectPath, "utf8");
    let inProject = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("[")) {
        inProject = line === "[project]";
        continue;
      }
      if (inProject) {
        const m = /^version\s*=\s*["']([^"']+)["']/.exec(line);
        if (m && m[1]) return m[1].trim();
      }
    }
    const fallback = /^version\s*=\s*["']([^"']+)["']/m.exec(text);
    return fallback?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

function findEngineVersionForLocal(local) {
  if (local?.pyprojectPath) {
    const v = readEngineVersionFromPyproject(local.pyprojectPath);
    if (v) return v;
  }
  if (local?.wasmPath) {
    let dir = path.dirname(path.resolve(local.wasmPath));
    for (let depth = 0; depth < 6; depth++) {
      const v = readEngineVersionFromPyproject(path.join(dir, "pyproject.toml"));
      if (v) return v;
      const next = path.dirname(dir);
      if (next === dir) break;
      dir = next;
    }
  }
  const siblingPyproject = path.resolve(REPO_ROOT, "..", "Pathofexile2BuildEngine", "pyproject.toml");
  return readEngineVersionFromPyproject(siblingPyproject);
}

function discoverLocalCandidate(explicitFrom) {
  const candidates = [];
  if (explicitFrom) {
    const resolved = path.resolve(explicitFrom);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      candidates.push({
        wasmPath: resolved,
        manifestPath: path.join(path.dirname(resolved), "manifest.json"),
        sourceLabel: resolved,
      });
    } else {
      candidates.push({
        wasmPath: path.join(resolved, "poe2_accel.wasm"),
        manifestPath: path.join(resolved, "manifest.json"),
        sourceLabel: resolved,
      });
    }
  } else {
    const parent = path.resolve(REPO_ROOT, "..");
    const enginePyproject = path.join(parent, "Pathofexile2BuildEngine", "pyproject.toml");
    candidates.push(
      {
        wasmPath: path.join(parent, "Pathofexile2BuildEngine", "native", "poe2_wasm", "dist", "poe2_accel.wasm"),
        manifestPath: path.join(parent, "Pathofexile2BuildEngine", "native", "poe2_wasm", "dist", "manifest.json"),
        pyprojectPath: enginePyproject,
        sourceLabel: "sibling:Pathofexile2BuildEngine/native/poe2_wasm/dist",
      },
      {
        wasmPath: path.join(parent, "PoEEngine-Web", "site", "data", "wasm", "poe2_accel.wasm"),
        manifestPath: path.join(parent, "PoEEngine-Web", "site", "data", "wasm", "manifest.json"),
        sourceLabel: "sibling:PoEEngine-Web/site/data/wasm",
      },
      {
        wasmPath: path.join(parent, "Pathofexile2BuildEngine", "site", "data", "wasm", "poe2_accel.wasm"),
        manifestPath: path.join(parent, "Pathofexile2BuildEngine", "site", "data", "wasm", "manifest.json"),
        pyprojectPath: enginePyproject,
        sourceLabel: "sibling:Pathofexile2BuildEngine/site/data/wasm",
      },
      {
        wasmPath: path.join(parent, "Pathofexile2BuildEngine", "dist", "poe2_accel.wasm"),
        manifestPath: path.join(parent, "Pathofexile2BuildEngine", "dist", "manifest.json"),
        pyprojectPath: enginePyproject,
        sourceLabel: "sibling:Pathofexile2BuildEngine/dist",
      }
    );
  }

  for (const c of candidates) {
    if (fs.existsSync(c.wasmPath)) return c;
  }
  return null;
}

async function fetchRemote(manifestUrl) {
  console.log(`Fetching remote WASM manifest from ${manifestUrl}...`);
  const mfResp = await fetch(manifestUrl, { headers: { "User-Agent": "PoEEngine-Trade-Sync/0.1" } });
  if (!mfResp.ok) {
    throw new Error(`Failed to fetch ${manifestUrl}: HTTP ${mfResp.status}`);
  }
  const sourceManifest = await mfResp.json();
  const bundleName = typeof sourceManifest.accelBundle === "string"
    ? sourceManifest.accelBundle
    : "poe2_accel.wasm";
  const wasmUrl = new URL(bundleName, manifestUrl).toString();
  console.log(`Downloading ${wasmUrl}...`);
  const wasmResp = await fetch(wasmUrl, { headers: { "User-Agent": "PoEEngine-Trade-Sync/0.1" } });
  if (!wasmResp.ok) {
    throw new Error(`Failed to fetch ${wasmUrl}: HTTP ${wasmResp.status}`);
  }
  const bytes = Buffer.from(await wasmResp.arrayBuffer());
  return { bytes, sourceManifest, sourceLabel: `remote:${wasmUrl}` };
}

async function verifyBundledOnly() {
  if (!fs.existsSync(DEST_WASM)) {
    throw new Error(`Bundled WASM missing at ${DEST_WASM}. Run 'npm run sync' or 'npm run sync:remote'.`);
  }
  const bytes = fs.readFileSync(DEST_WASM);
  const sha = sha256Hex(bytes);
  const probe = await probeWasm(bytes);
  if (fs.existsSync(DEST_MANIFEST)) {
    const mf = JSON.parse(fs.readFileSync(DEST_MANIFEST, "utf8"));
    if (mf.accelSha256 && mf.accelSha256 !== sha) {
      throw new Error(`SHA-256 mismatch: wasm-manifest.json has ${mf.accelSha256}, actual is ${sha}`);
    }
    if (mf.accelBytes && Number(mf.accelBytes) !== bytes.length) {
      throw new Error(`Byte size mismatch: wasm-manifest.json has ${mf.accelBytes}, actual is ${bytes.length}`);
    }
  }
  console.log(
    `OK: extension/wasm/poe2_accel.wasm verified (${bytes.length.toLocaleString()} bytes, v${probe.wasmVersion}, ${probe.templateCount} templates, sha256=${sha.slice(0, 12)}...).`
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.verifyOnly) {
    await verifyBundledOnly();
    return;
  }

  let bytes;
  let sourceManifest = {};
  let sourceLabel = "";
  let detectedEngineVersion = null;

  if (opts.remote) {
    ({ bytes, sourceManifest, sourceLabel } = await fetchRemote(opts.remoteUrl));
  } else {
    const local = discoverLocalCandidate(opts.from);
    if (!local) {
      if (opts.from) {
        throw new Error(`Could not find poe2_accel.wasm at ${opts.from}`);
      }
      console.log("No local sibling checkout found; falling back to remote poeengine.com release...");
      ({ bytes, sourceManifest, sourceLabel } = await fetchRemote(opts.remoteUrl));
    } else {
      bytes = fs.readFileSync(local.wasmPath);
      sourceLabel = local.sourceLabel;
      if (fs.existsSync(local.manifestPath)) {
        try {
          sourceManifest = JSON.parse(fs.readFileSync(local.manifestPath, "utf8"));
        } catch {
          sourceManifest = {};
        }
      }
      if (!sourceManifest.engineVersion) {
        detectedEngineVersion = findEngineVersionForLocal(local);
      }
    }
  }

  const sha = sha256Hex(bytes);
  if (sourceManifest.accelSha256 && sourceManifest.accelSha256 !== sha) {
    throw new Error(
      `Source manifest SHA-256 mismatch! Expected ${sourceManifest.accelSha256}, got ${sha}.`
    );
  }

  const probe = await probeWasm(bytes);

  fs.mkdirSync(DEST_DIR, { recursive: true });
  fs.writeFileSync(DEST_WASM, bytes);

  const outManifest = {
    accelBundle: "poe2_accel.wasm",
    accelBytes: bytes.length,
    accelSha256: sha,
    wasmAbiVersion: probe.wasmVersion,
    templateCount: probe.templateCount,
    hasCombatSim: probe.hasCombatSim,
    engineVersion: sourceManifest.engineVersion || detectedEngineVersion || "3.4.0",
    treeVersion: sourceManifest.treeVersion || "1_0",
    pobChannel: sourceManifest.pobChannel || "preview",
    sourceVersion: sourceManifest.version || null,
    source: sourceLabel.startsWith("remote:") ? sourceLabel : path.basename(sourceLabel),
    syncedAt: new Date().toISOString(),
  };

  fs.writeFileSync(DEST_MANIFEST, JSON.stringify(outManifest, null, 2) + "\n", "utf8");

  console.log(`Synced poe2_accel.wasm -> extension/wasm/poe2_accel.wasm`);
  console.log(`  Source:    ${sourceLabel}`);
  console.log(`  Size:      ${bytes.length.toLocaleString()} bytes`);
  console.log(`  SHA-256:   ${sha}`);
  console.log(`  Engine:    v${outManifest.engineVersion} (ABI v${probe.wasmVersion}, ${probe.templateCount} PoB2 templates)`);
}

main().catch((err) => {
  console.error(`sync-wasm failed: ${err.message}`);
  process.exit(1);
});
