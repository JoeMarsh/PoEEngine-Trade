#!/usr/bin/env node
/**
 * Zero-dependency Chrome Web Store publisher for PoE Engine Trade Copilot (Node 20+).
 *
 * Uses Google's official Chrome Web Store API v2:
 *   - OAuth2 token refresh: https://oauth2.googleapis.com/token
 *   - Package upload (POST): https://chromewebstore.googleapis.com/upload/v2/publishers/{publisherId}/items/{itemId}:upload
 *   - Status poll (GET):     https://chromewebstore.googleapis.com/v2/publishers/{publisherId}/items/{itemId}:fetchStatus
 *   - Publish (POST):        https://chromewebstore.googleapis.com/v2/publishers/{publisherId}/items/{itemId}:publish
 *
 * Credentials are read from environment variables (or an optional gitignored local `.env.cws` file):
 *   CWS_PUBLISHER_ID
 *   CWS_EXTENSION_ID
 *   CWS_CLIENT_ID
 *   CWS_CLIENT_SECRET
 *   CWS_REFRESH_TOKEN
 *
 * Usage:
 *   node scripts/publish-cws.mjs --dry-run
 *   node scripts/publish-cws.mjs --publish-target default
 *   node scripts/publish-cws.mjs --publish-target staged
 *   node scripts/publish-cws.mjs --zip dist/poeengine-trade-v0.3.1.zip
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const EXT_DIR = path.join(REPO_ROOT, "extension");
const DIST_DIR = path.join(REPO_ROOT, "dist");
const DEFAULT_ENV_FILE = path.join(REPO_ROOT, ".env.cws");

export const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const CWS_API_ORIGIN = "https://chromewebstore.googleapis.com";
export const VALID_PUBLISH_TARGETS = new Set(["default", "staged", "trustedTesters"]);
export const REQUIRED_ENV_VARS = Object.freeze([
  "CWS_PUBLISHER_ID",
  "CWS_EXTENSION_ID",
  "CWS_CLIENT_ID",
  "CWS_CLIENT_SECRET",
  "CWS_REFRESH_TOKEN",
]);
const ALLOWED_UPLOAD_STATES = new Set(["SUCCEEDED", "SUCCESS"]);
const ALLOWED_PUBLISH_STATES = new Set([
  "PENDING_REVIEW",
  "SUBMITTED",
  "STAGED",
  "PUBLISHED",
  "PUBLISHED_TO_TESTERS",
  "OK",
  "OK_WITH_WARNINGS",
]);

export function resolvePublishType(publishTarget) {
  if (publishTarget === "staged") return "STAGED_PUBLISH";
  return "DEFAULT_PUBLISH";
}

export function parseArgs(argv) {
  const opts = {
    dryRun: false,
    noPublish: false,
    publishTarget: "default",
    zipPath: null,
    envFile: DEFAULT_ENV_FILE,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--replace-pending") {
      opts.replacePending = argv[++i];
      if (!/^\d+(?:\.\d+){1,3}$/.test(opts.replacePending)) throw new Error("Specify the exact pending version.");
    } else if (arg === "--no-publish") {
      opts.noPublish = true;
    } else if (arg === "--publish-target") {
      if (!argv[i + 1]) throw new Error("Missing value for --publish-target (expected 'default', 'staged', or 'trustedTesters').");
      opts.publishTarget = argv[++i];
    } else if (arg.startsWith("--publish-target=")) {
      opts.publishTarget = arg.slice("--publish-target=".length);
    } else if (arg === "--zip") {
      if (!argv[i + 1]) throw new Error("Missing value for --zip.");
      opts.zipPath = argv[++i];
    } else if (arg.startsWith("--zip=")) {
      opts.zipPath = arg.slice("--zip=".length);
    } else if (arg === "--cws-env") {
      if (!argv[i + 1]) throw new Error("Missing value for --cws-env.");
      opts.envFile = argv[++i];
    } else if (arg.startsWith("--cws-env=")) {
      opts.envFile = arg.slice("--cws-env=".length);
    } else if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!VALID_PUBLISH_TARGETS.has(opts.publishTarget)) {
    throw new Error(
      `Invalid --publish-target "${opts.publishTarget}". Expected "default", "staged", or "trustedTesters".`
    );
  }

  return opts;
}

export function parseDotEnv(content) {
  const parsed = {};
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const withoutExport = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIdx = withoutExport.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = withoutExport.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = withoutExport.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      const commentIdx = val.indexOf(" #");
      if (commentIdx >= 0) val = val.slice(0, commentIdx).trim();
    }
    parsed[key] = val;
  }
  return parsed;
}

export function loadCwsEnv(baseEnv = process.env, envFile = DEFAULT_ENV_FILE) {
  let fileVars = {};
  let loadedEnvFile = null;
  if (envFile && fs.existsSync(envFile)) {
    fileVars = parseDotEnv(fs.readFileSync(envFile, "utf8"));
    loadedEnvFile = envFile;
  }

  const resolved = {};
  const missing = [];
  for (const key of REQUIRED_ENV_VARS) {
    const val = String(baseEnv?.[key] ?? fileVars[key] ?? "").trim();
    resolved[key] = val;
    if (!val) missing.push(key);
  }
  return { env: resolved, missing, loadedEnvFile };
}

function readZipEntries(zipBuf) {
  if (!zipBuf || zipBuf.length < 22) {
    throw new Error("Package file is too small to be a valid ZIP archive.");
  }
  if (zipBuf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error("Package file does not start with a valid ZIP header.");
  }

  const minPos = Math.max(0, zipBuf.length - 65557);
  let eocdPos = -1;
  for (let i = zipBuf.length - 22; i >= minPos; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    throw new Error("ZIP archive is missing an End of Central Directory record.");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdPos + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdPos + 16);
  const entries = new Map();

  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > zipBuf.length || zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Corrupted ZIP central directory.");
    }
    const method = zipBuf.readUInt16LE(cursor + 10);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const lfhOffset = zipBuf.readUInt32LE(cursor + 42);
    const name = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");

    entries.set(name, { name, method, compSize, uncompSize, lfhOffset });
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function readZipEntryBuffer(zipBuf, entry) {
  const off = entry.lfhOffset;
  if (off + 30 > zipBuf.length || zipBuf.readUInt32LE(off) !== 0x04034b50) {
    throw new Error(`Invalid local file header for ZIP entry "${entry.name}".`);
  }
  const nameLen = zipBuf.readUInt16LE(off + 26);
  const extraLen = zipBuf.readUInt16LE(off + 28);
  const dataStart = off + 30 + nameLen + extraLen;
  const payload = zipBuf.subarray(dataStart, dataStart + entry.compSize);
  if (entry.method === 0) return payload;
  if (entry.method === 8) return zlib.inflateRawSync(payload);
  throw new Error(`Unsupported ZIP compression method ${entry.method} for "${entry.name}".`);
}

export function verifyZipPackage({
  manifestPath = path.join(EXT_DIR, "manifest.json"),
  zipPath = null,
} = {}) {
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Extension manifest not found at ${manifestPath}.`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.manifest_version !== 3) {
    throw new Error(`Expected manifest_version 3, got ${manifest.manifest_version}.`);
  }
  if (!manifest.version || typeof manifest.version !== "string") {
    throw new Error("extension/manifest.json is missing a valid version string.");
  }

  const resolvedZip = zipPath
    ? path.resolve(zipPath)
    : path.join(DIST_DIR, `poeengine-trade-v${manifest.version}.zip`);

  if (!fs.existsSync(resolvedZip)) {
    throw new Error(
      `Release zip not found at ${resolvedZip}. Run 'npm run package' first.`
    );
  }

  const zipBytes = fs.readFileSync(resolvedZip);
  const entries = readZipEntries(zipBytes);

  for (const requiredEntry of [
    "manifest.json", "wasm/poe2_accel.wasm", "wasm/wasm-manifest.json",
    "src/ninja-export.js", "src/content-poeninja.js", "src/content-trade.js",
    "lab/controller.js", "lab/connect.js", "lab/rows.js", "lab/offscreen.html",
    "lab/pool.js", "lab/worker.js", "lab/runtime.js", "lab/glue.wasm", "lab/index.js",
    "lab/compare.lua", "lab/pob.gz", "lab/comparison-version.json",
  ]) {
    if (!entries.has(requiredEntry)) {
      throw new Error(`Release zip is missing required file "${requiredEntry}".`);
    }
  }

  const zippedManifest = JSON.parse(
    readZipEntryBuffer(zipBytes, entries.get("manifest.json")).toString("utf8")
  );
  if (zippedManifest.version !== manifest.version) {
    throw new Error(
      `Zip manifest.json version (${zippedManifest.version}) does not match extension/manifest.json (${manifest.version}). Rebuild with 'npm run package'.`
    );
  }

  const sha256 = crypto.createHash("sha256").update(zipBytes).digest("hex");
  return {
    manifest: zippedManifest,
    zipPath: resolvedZip,
    zipBytes,
    sizeBytes: zipBytes.length,
    entryCount: entries.size,
    sha256,
  };
}

export function formatItemErrors(payload) {
  if (!payload || typeof payload !== "object") return "";
  if (Array.isArray(payload.itemError) && payload.itemError.length > 0) {
    return payload.itemError
      .map((e) => {
        const code = e?.error_code || "UNKNOWN_ERROR";
        const detail = e?.error_detail || "";
        return detail ? `${code}: ${detail}` : code;
      })
      .join("; ");
  }
  if (payload.error && typeof payload.error === "object") {
    const code = payload.error.code ? `[${payload.error.code}] ` : "";
    return `${code}${payload.error.message || JSON.stringify(payload.error)}`;
  }
  if (typeof payload.error === "string") {
    return payload.error_description ? `${payload.error}: ${payload.error_description}` : payload.error;
  }
  if (Array.isArray(payload.statusDetail) && payload.statusDetail.length > 0) {
    return payload.statusDetail.join("; ");
  }
  return "";
}

async function readResponsePayload(resp) {
  const rawText = await resp.text();
  if (!rawText) return { json: null, rawText: "" };
  try {
    return { json: JSON.parse(rawText), rawText };
  } catch {
    return { json: null, rawText };
  }
}

export function buildCwsUrls(publisherId, extensionId) {
  const pub = publisherId === "<CWS_PUBLISHER_ID>" ? publisherId : encodeURIComponent(publisherId);
  const id = extensionId === "<CWS_EXTENSION_ID>" ? extensionId : encodeURIComponent(extensionId);
  const resource = `publishers/${pub}/items/${id}`;
  return {
    uploadUrl: `${CWS_API_ORIGIN}/upload/v2/${resource}:upload`,
    cancelUrl: `${CWS_API_ORIGIN}/v2/${resource}:cancelSubmission`,
    itemStatusUrl: `${CWS_API_ORIGIN}/v2/${resource}:fetchStatus`,
    publishUrl: `${CWS_API_ORIGIN}/v2/${resource}:publish`,
  };
}

async function fetchAccessToken(env, fetchImpl) {
  const body = new URLSearchParams({
    client_id: env.CWS_CLIENT_ID,
    client_secret: env.CWS_CLIENT_SECRET,
    refresh_token: env.CWS_REFRESH_TOKEN,
    grant_type: "refresh_token",
  });

  const resp = await fetchImpl(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const { json, rawText } = await readResponsePayload(resp);
  if (!resp.ok || !json?.access_token) {
    const detail = formatItemErrors(json) || rawText.slice(0, 240) || "missing access_token";
    throw new Error(`OAuth2 token refresh failed (HTTP ${resp.status}): ${detail}`);
  }
  return String(json.access_token);
}

async function waitForUploadCompletion(urls, accessToken, fetchImpl, sleepImpl, maxAttempts = 12) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await sleepImpl(5000);
    const resp = await fetchImpl(urls.itemStatusUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
    const { json, rawText } = await readResponsePayload(resp);
    if (!resp.ok) {
      const detail = formatItemErrors(json) || rawText.slice(0, 240);
      throw new Error(`Status poll failed (HTTP ${resp.status}): ${detail}`);
    }
    const state = json?.lastAsyncUploadState || json?.uploadState || "UNKNOWN";
    if (ALLOWED_UPLOAD_STATES.has(state)) return { ...json, uploadState: state };
    if (state !== "IN_PROGRESS") {
      const detail = formatItemErrors(json) || "no error detail returned";
      throw new Error(`Upload ended in state ${state}: ${detail}`);
    }
  }
  throw new Error("Upload remained IN_PROGRESS after polling; check Chrome Web Store Developer Dashboard.");
}

async function replacePendingReview(urls, token, expected, fetchImpl, sleepImpl, logger) {
  const headers = { Authorization: `Bearer ${token}` };
  async function status() {
    const r = await fetchImpl(urls.itemStatusUrl, { method:"GET", headers });
    if (!r.ok) throw new Error(`Store status check failed (HTTP ${r.status}).`);
    const item = await r.json();
    if (item.takenDown || item.lastAsyncUploadState === "IN_PROGRESS") {
      throw new Error("Store item unavailable or upload already in progress.");
    }
    return item;
  }
  const current = await status();
  const pending = current.submittedItemRevisionStatus;
  if (!pending) {
    logger.log("No review pending. Continuing without cancellation.");
    return;
  }
  const channels = pending.distributionChannels;
  if (pending.state !== "PENDING_REVIEW" || !Array.isArray(channels) || !channels.length ||
      !channels.every(channel => channel.crxVersion === expected)) {
    throw new Error("Cannot confirm the authorized pending version. No review cancelled.");
  }
  const result = await fetchImpl(urls.cancelUrl, {method:"POST", headers});
  if (!result.ok) throw new Error(`Review cancellation failed (HTTP ${result.status}).`);
  logger.log(`Cancelled pending review of v${expected}.`);
  for (let i=0; i<6; i++) {
    await sleepImpl(2000);
    if (!(await status()).submittedItemRevisionStatus) return;
  }
  throw new Error("A submission is still present. Check store status before uploading.");
}

export async function publishToCws({
  opts,
  baseEnv = process.env,
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logger = console,
} = {}) {
  const pkg = verifyZipPackage({ zipPath: opts.zipPath });
  const { env, missing, loadedEnvFile } = loadCwsEnv(baseEnv, opts.envFile);

  const previewPub = env.CWS_PUBLISHER_ID || "<CWS_PUBLISHER_ID>";
  const previewId = env.CWS_EXTENSION_ID || "<CWS_EXTENSION_ID>";
  const urls = buildCwsUrls(previewPub, previewId);
  const publishType = resolvePublishType(opts.publishTarget);

  if (opts.dryRun) {
    logger.log("Chrome Web Store API v2 publish dry-run (no network calls):");
    logger.log(`  Extension:      ${pkg.manifest.name} v${pkg.manifest.version}`);
    logger.log(`  Package:        ${path.relative(REPO_ROOT, pkg.zipPath)} (${pkg.sizeBytes.toLocaleString()} bytes, ${pkg.entryCount} files)`);
    logger.log(`  SHA-256:        ${pkg.sha256}`);
    logger.log(`  Publisher ID:   ${env.CWS_PUBLISHER_ID || "(not set)"}`);
    logger.log(`  Extension ID:   ${env.CWS_EXTENSION_ID || "(not set)"}`);
    logger.log(`  Publish target: ${opts.noPublish ? "upload-only (--no-publish)" : `${opts.publishTarget} (${publishType})`}`);
    logger.log(`  Upload URL:     POST ${urls.uploadUrl}`);
    if (!opts.noPublish) {
      logger.log(`  Publish URL:    POST ${urls.publishUrl}`);
    }
    if (loadedEnvFile) {
      logger.log(`  Local env file: ${path.relative(REPO_ROOT, loadedEnvFile)}`);
    }
    if (missing.length > 0) {
      logger.log(`  Missing env:    ${missing.join(", ")} (required for live publish)`);
    } else {
      logger.log("  Credentials:    all 5 required CWS_* env vars present");
    }
    return { dryRun: true, pkg, missing, publishTarget: opts.publishTarget, publishType, urls };
  }

  if (missing.length > 0) {
    throw new Error(
      `Missing required Chrome Web Store environment variable(s): ${missing.join(", ")}. ` +
      `Set them in GitHub Actions secrets or a local gitignored .env.cws file (see docs/CWS_AUTO_PUBLISH.md).`
    );
  }

  if (/[\s/]/.test(env.CWS_PUBLISHER_ID)) {
    throw new Error("CWS_PUBLISHER_ID must be the UUID publisher ID, not a full URL.");
  }
  if (/[\s/]/.test(env.CWS_EXTENSION_ID)) {
    throw new Error("CWS_EXTENSION_ID must be the 32-character extension ID, not a full URL or whitespace-padded value.");
  }

  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch() is unavailable; Node.js 20+ is required.");
  }

  logger.log(`Publishing ${pkg.manifest.name} v${pkg.manifest.version} (${pkg.sizeBytes.toLocaleString()} bytes) via CWS API v2...`);
  const accessToken = await fetchAccessToken(env, fetchImpl);
  if (opts.replacePending) {
    if (opts.noPublish || opts.publishTarget !== "default" ||
        pkg.manifest.version.localeCompare(opts.replacePending, "en", {numeric:true}) <= 0) {
      throw new Error("A replacement requires a newer release for default publication.");
    }
    await replacePendingReview(urls, accessToken, opts.replacePending, fetchImpl, sleepImpl, logger);
  }

  // 1. Upload zip to existing Chrome Web Store item (API v2)
  const uploadResp = await fetchImpl(urls.uploadUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/zip",
    },
    body: pkg.zipBytes,
  });
  const uploadBody = await readResponsePayload(uploadResp);
  if (!uploadResp.ok) {
    const detail = formatItemErrors(uploadBody.json) || uploadBody.rawText.slice(0, 300);
    throw new Error(`Upload failed (HTTP ${uploadResp.status}): ${detail}`);
  }

  let uploadResult = uploadBody.json || {};
  let uploadState = uploadResult.uploadState || "UNKNOWN";
  if (uploadState === "IN_PROGRESS") {
    logger.log("Upload accepted (IN_PROGRESS); polling item status via :fetchStatus...");
    uploadResult = await waitForUploadCompletion(urls, accessToken, fetchImpl, sleepImpl);
    uploadState = uploadResult.uploadState || "UNKNOWN";
  }

  if (!ALLOWED_UPLOAD_STATES.has(uploadState)) {
    const detail = formatItemErrors(uploadResult) || uploadBody.rawText.slice(0, 300) || "no error detail returned";
    throw new Error(`Upload rejected with uploadState=${uploadState}: ${detail}`);
  }

  if (uploadResult.crxVersion && uploadResult.crxVersion !== pkg.manifest.version) {
    throw new Error("The uploaded version does not match the release package.");
  }
  logger.log(`Uploaded draft successfully (item=${env.CWS_EXTENSION_ID}, crxVersion=${uploadResult.crxVersion || pkg.manifest.version}, state=${uploadState}).`);

  if (opts.noPublish) {
    logger.log("Skipping publish step (--no-publish). Draft is ready in Developer Dashboard.");
    return { dryRun: false, pkg, uploadResult, publishResult: null };
  }

  // 2. Publish uploaded draft via CWS API v2 (:publish)
  const pubResp = await fetchImpl(urls.publishUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ publishType }),
  });
  const pubBody = await readResponsePayload(pubResp);
  if (!pubResp.ok) {
    const detail = formatItemErrors(pubBody.json) || pubBody.rawText.slice(0, 300);
    throw new Error(`Publish request failed (HTTP ${pubResp.status}): ${detail}`);
  }

  const publishResult = pubBody.json || {};
  const state = publishResult.state || (Array.isArray(publishResult.status) ? publishResult.status[0] : "") || "UNKNOWN";
  if (!ALLOWED_PUBLISH_STATES.has(state)) {
    const detail = formatItemErrors(publishResult) || pubBody.rawText.slice(0, 300);
    throw new Error(
      `Publish rejected (state=${state}): ${detail || "check Developer Dashboard"}`
    );
  }

  logger.log(
    `Published v${pkg.manifest.version} to Chrome Web Store [publishType=${publishType}, state=${state}].`
  );

  return { dryRun: false, pkg, uploadResult, publishResult };
}

function printUsage() {
  console.log(
    [
      "Usage: node scripts/publish-cws.mjs [options]",
      "",
      "Options:",
      "  --dry-run                                 Verify zip & manifest without calling network",
      "  --replace-pending <version>               Cancel only that exact pending review before submitting a newer release",
      "  --publish-target <default|staged|trustedTesters>  Publish mode (default: default)",
      "  --zip <path>                              Explicit path to extension .zip",
      "  --cws-env <path>                          Optional local dotenv file (default: .env.cws)",
      "  --no-publish                              Upload draft only without submitting for publish",
      "  -h, --help                                Show this help text",
    ].join("\n")
  );
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  (async () => {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printUsage();
      return;
    }
    await publishToCws({ opts });
  })().catch((err) => {
    console.error(`publish-cws failed: ${err.message}`);
    process.exit(1);
  });
}
