#!/usr/bin/env node
/**
 * Zero-dependency Chrome Web Store publisher for PoE Engine Trade Copilot (Node 20+).
 *
 * Uses Google's official Chrome Web Store Publish API v1.1:
 *   - OAuth2 token refresh: https://oauth2.googleapis.com/token
 *   - Package upload (PUT): https://chromewebstore.googleapis.com/upload/chromewebstore/v1.1/items/{id}
 *   - Publish (POST):       https://chromewebstore.googleapis.com/chromewebstore/v1.1/items/{id}/publish
 *
 * Credentials are read from environment variables (or an optional gitignored local `.env.cws` file):
 *   CWS_EXTENSION_ID
 *   CWS_CLIENT_ID
 *   CWS_CLIENT_SECRET
 *   CWS_REFRESH_TOKEN
 *
 * Usage:
 *   node scripts/publish-cws.mjs --dry-run
 *   node scripts/publish-cws.mjs --publish-target default
 *   node scripts/publish-cws.mjs --publish-target trustedTesters
 *   node scripts/publish-cws.mjs --zip dist/poeengine-trade-v0.3.0.zip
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
export const VALID_PUBLISH_TARGETS = new Set(["default", "trustedTesters"]);
export const REQUIRED_ENV_VARS = Object.freeze([
  "CWS_EXTENSION_ID",
  "CWS_CLIENT_ID",
  "CWS_CLIENT_SECRET",
  "CWS_REFRESH_TOKEN",
]);
const ALLOWED_PUBLISH_STATUSES = new Set([
  "OK",
  "OK_WITH_WARNINGS",
  "PENDING_REVIEW",
  "PUBLISHED_WITH_FRICTION_DIALOG",
]);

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
    } else if (arg === "--no-publish") {
      opts.noPublish = true;
    } else if (arg === "--publish-target") {
      if (!argv[i + 1]) throw new Error("Missing value for --publish-target (expected 'default' or 'trustedTesters').");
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
      `Invalid --publish-target "${opts.publishTarget}". Expected "default" or "trustedTesters".`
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

  // Locate End of Central Directory (EOCD) record near end of buffer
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

  for (const requiredEntry of ["manifest.json", "wasm/poe2_accel.wasm", "wasm/wasm-manifest.json"]) {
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
    manifest,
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

export function buildCwsUrls(extensionId, publishTarget) {
  const id = extensionId === "<CWS_EXTENSION_ID>" ? extensionId : encodeURIComponent(extensionId);
  const target = encodeURIComponent(publishTarget);
  return {
    uploadUrl: `${CWS_API_ORIGIN}/upload/chromewebstore/v1.1/items/${id}`,
    itemStatusUrl: `${CWS_API_ORIGIN}/chromewebstore/v1.1/items/${id}?projection=DRAFT`,
    publishUrl: `${CWS_API_ORIGIN}/chromewebstore/v1.1/items/${id}/publish?publishTarget=${target}`,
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

async function waitForUploadCompletion(urls, accessToken, fetchImpl, sleepImpl, maxAttempts = 6) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await sleepImpl(5000);
    const resp = await fetchImpl(urls.itemStatusUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "x-goog-api-version": "2",
      },
    });
    const { json, rawText } = await readResponsePayload(resp);
    if (!resp.ok) {
      const detail = formatItemErrors(json) || rawText.slice(0, 240);
      throw new Error(`Draft status poll failed (HTTP ${resp.status}): ${detail}`);
    }
    const state = json?.uploadState || "UNKNOWN";
    if (state === "SUCCESS") return json;
    if (state !== "IN_PROGRESS") {
      const detail = formatItemErrors(json) || "no error detail returned";
      throw new Error(`Upload ended in state ${state}: ${detail}`);
    }
  }
  throw new Error("Upload remained IN_PROGRESS after polling; check Chrome Web Store Developer Dashboard.");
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

  const previewId = env.CWS_EXTENSION_ID || "<CWS_EXTENSION_ID>";
  const urls = buildCwsUrls(previewId, opts.publishTarget);

  if (opts.dryRun) {
    logger.log("Chrome Web Store publish dry-run (no network calls):");
    logger.log(`  Extension:      ${pkg.manifest.name} v${pkg.manifest.version}`);
    logger.log(`  Package:        ${path.relative(REPO_ROOT, pkg.zipPath)} (${pkg.sizeBytes.toLocaleString()} bytes, ${pkg.entryCount} files)`);
    logger.log(`  SHA-256:        ${pkg.sha256}`);
    logger.log(`  Extension ID:   ${env.CWS_EXTENSION_ID || "(not set)"}`);
    logger.log(`  Publish target: ${opts.noPublish ? "upload-only (--no-publish)" : opts.publishTarget}`);
    logger.log(`  Upload URL:     PUT ${urls.uploadUrl}`);
    if (!opts.noPublish) {
      logger.log(`  Publish URL:    POST ${urls.publishUrl}`);
    }
    if (loadedEnvFile) {
      logger.log(`  Local env file: ${path.relative(REPO_ROOT, loadedEnvFile)}`);
    }
    if (missing.length > 0) {
      logger.log(`  Missing env:    ${missing.join(", ")} (required for live publish)`);
    } else {
      logger.log("  Credentials:    all 4 required CWS_* env vars present");
    }
    return { dryRun: true, pkg, missing, publishTarget: opts.publishTarget, urls };
  }

  if (missing.length > 0) {
    throw new Error(
      `Missing required Chrome Web Store environment variable(s): ${missing.join(", ")}. ` +
      `Set them in GitHub Actions secrets or a local gitignored .env.cws file (see docs/CWS_AUTO_PUBLISH.md).`
    );
  }

  if (/[\s/]/.test(env.CWS_EXTENSION_ID)) {
    throw new Error(
      "CWS_EXTENSION_ID must be the 32-character extension ID, not a full URL or whitespace-padded value."
    );
  }

  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch() is unavailable; Node.js 20+ is required.");
  }

  logger.log(`Publishing ${pkg.manifest.name} v${pkg.manifest.version} (${pkg.sizeBytes.toLocaleString()} bytes)...`);
  const accessToken = await fetchAccessToken(env, fetchImpl);

  // 1. Upload zip to existing Chrome Web Store item
  const uploadResp = await fetchImpl(urls.uploadUrl, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "x-goog-api-version": "2",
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
    logger.log("Upload accepted (IN_PROGRESS); polling draft status...");
    uploadResult = await waitForUploadCompletion(urls, accessToken, fetchImpl, sleepImpl);
    uploadState = uploadResult.uploadState || "UNKNOWN";
  }

  if (uploadState !== "SUCCESS") {
    const detail = formatItemErrors(uploadResult) || uploadBody.rawText.slice(0, 300) || "no error detail returned";
    throw new Error(`Upload rejected with uploadState=${uploadState}: ${detail}`);
  }

  logger.log(`Uploaded draft successfully (item=${env.CWS_EXTENSION_ID}, state=${uploadState}).`);

  if (opts.noPublish) {
    logger.log("Skipping publish step (--no-publish). Draft is ready in Developer Dashboard.");
    return { dryRun: false, pkg, uploadResult, publishResult: null };
  }

  // 2. Publish uploaded draft to requested target
  const pubResp = await fetchImpl(urls.publishUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "x-goog-api-version": "2",
      "Content-Length": "0",
    },
  });
  const pubBody = await readResponsePayload(pubResp);
  if (!pubResp.ok) {
    const detail = formatItemErrors(pubBody.json) || pubBody.rawText.slice(0, 300);
    throw new Error(`Publish request failed (HTTP ${pubResp.status}): ${detail}`);
  }

  const publishResult = pubBody.json || {};
  const statuses = Array.isArray(publishResult.status) ? publishResult.status : [];
  const statusOk = statuses.length > 0 && statuses.every((s) => ALLOWED_PUBLISH_STATUSES.has(s));
  if (!statusOk) {
    const detail = formatItemErrors(publishResult) || pubBody.rawText.slice(0, 300);
    throw new Error(
      `Publish rejected (status=${statuses.join(",") || "UNKNOWN"}): ${detail || "check Developer Dashboard"}`
    );
  }

  const detailText = Array.isArray(publishResult.statusDetail) && publishResult.statusDetail.length
    ? ` (${publishResult.statusDetail.join("; ")})`
    : "";
  logger.log(
    `Published v${pkg.manifest.version} to Chrome Web Store [target=${opts.publishTarget}, status=${statuses.join(",")}]${detailText}.`
  );

  return { dryRun: false, pkg, uploadResult, publishResult };
}

function printUsage() {
  console.log(
    [
      "Usage: node scripts/publish-cws.mjs [options]",
      "",
      "Options:",
      "  --dry-run                               Verify zip & manifest without calling network",
      "  --publish-target <default|trustedTesters>  Target audience (default: default)",
      "  --zip <path>                            Explicit path to extension .zip",
      "  --cws-env <path>                        Optional local dotenv file (default: .env.cws)",
      "  --no-publish                            Upload draft only without submitting for publish",
      "  -h, --help                              Show this help text",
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
