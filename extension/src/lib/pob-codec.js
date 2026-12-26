// Zero-dependency PoB2 share code / XML / pobb.in / poe.ninja decoder & profile builder.
// Uses native Web Streams CompressionStream / DecompressionStream (Chrome MV3 & Node.js 20+).

import { extractPobBuildContext } from "./wasm-accel.js";

const POBBIN_RE = /^(?:https?:\/\/)?(?:www\.)?pobb\.in\/([A-Za-z0-9_-]{4,32})(?:\/raw)?\/?(?:[?#].*)?$/i;
const POENINJA_BUILDS_RE = /^https?:\/\/(?:www\.)?poe\.ninja\/(?:poe2\/)?builds\/[^/]+\/character\/([^/?#]+)\/([^/?#]+)/i;
const POENINJA_PROFILE_RE = /^https?:\/\/(?:www\.)?poe\.ninja\/(?:poe2\/)?profile\/([^/?#]+)\/[^/]+\/character\/([^/?#]+)/i;

export function base64UrlToBytes(b64) {
  let clean = String(b64 || "").trim().replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4;
  if (pad) clean += "=".repeat(4 - pad);
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function bytesToBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function streamTransform(bytes, format, mode = "decompress") {
  const Ctor = mode === "compress" ? CompressionStream : DecompressionStream;
  if (typeof Ctor === "undefined") {
    throw new Error(`Environment missing native ${mode === "compress" ? "CompressionStream" : "DecompressionStream"}.`);
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new Ctor(format));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

export async function decodePobCodeToXml(rawInput) {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed) {
    throw new Error("Paste a Path of Building 2 share code, pobb.in URL, or poe.ninja character URL.");
  }
  if (trimmed.startsWith("<?xml") || trimmed.startsWith("<PathOfBuilding")) {
    return trimmed;
  }
  const bytes = base64UrlToBytes(trimmed);
  for (const fmt of ["deflate", "deflate-raw", "gzip"]) {
    try {
      const out = await streamTransform(bytes, fmt, "decompress");
      const text = new TextDecoder("utf-8").decode(out);
      if (text.includes("<PathOfBuilding")) return text;
    } catch {
      // try next deflate framing
    }
  }
  throw new Error("Could not decode PoB2 share code. Make sure you copied the full export string.");
}

export async function encodeXmlToPobCode(xmlText) {
  const raw = new TextEncoder().encode(String(xmlText || ""));
  const deflated = await streamTransform(raw, "deflate", "compress");
  return bytesToBase64Url(deflated);
}

/**
 * Classify raw user paste input into pobbin / poeninja / pobcode / xml.
 */
export function classifyImportInput(rawInput) {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed) return { kind: "empty", value: "" };

  const pobb = POBBIN_RE.exec(trimmed);
  if (pobb) {
    return { kind: "pobbin", id: pobb[1], url: `https://pobb.in/${pobb[1]}` };
  }

  const ninja = POENINJA_BUILDS_RE.exec(trimmed) || POENINJA_PROFILE_RE.exec(trimmed);
  if (ninja) {
    return {
      kind: "poeninja",
      url: trimmed,
      account: decodeURIComponent(ninja[1]),
      character: decodeURIComponent(ninja[2]),
    };
  }

  if (trimmed.startsWith("<?xml") || trimmed.startsWith("<PathOfBuilding")) {
    return { kind: "xml", value: trimmed };
  }

  // Raw base64url PoB2 string (generally > 60 chars, no spaces/newlines except wrap)
  const compact = trimmed.replace(/\s+/g, "");
  if (compact.length >= 40 && /^[A-Za-z0-9+/=_-]+$/.test(compact)) {
    return { kind: "pobcode", value: compact };
  }

  return { kind: "unknown", value: trimmed };
}

/**
 * Fetch a raw PoB2 code from pobb.in (direct first, falling back to poeengine.com/api/pobb).
 */
export async function fetchPobbinCode(id, fetchFn = globalThis.fetch) {
  const cleanId = String(id || "").trim();
  if (!/^[A-Za-z0-9_-]{4,32}$/.test(cleanId)) {
    throw new Error(`Invalid pobb.in ID: "${cleanId}"`);
  }

  try {
    const direct = await fetchFn(`https://pobb.in/${encodeURIComponent(cleanId)}/raw`, {
      cache: "no-store",
    });
    if (direct.ok) {
      const text = (await direct.text()).trim();
      if (text.length >= 40 && !text.startsWith("<html") && !text.startsWith("<!DOCTYPE")) {
        return text;
      }
    }
  } catch {
    // fallback to poeengine proxy
  }

  const fallback = await fetchFn(
    `https://poeengine.com/api/pobb?id=${encodeURIComponent(cleanId)}`,
    { cache: "no-store" }
  );
  if (!fallback.ok) {
    throw new Error(`Could not fetch pobb.in/${cleanId} (HTTP ${fallback.status}).`);
  }
  const payload = await fallback.json();
  if (!payload?.ok || !payload?.code) {
    throw new Error(payload?.error || `pobb.in/${cleanId} did not return a PoB2 code.`);
  }
  return String(payload.code).trim();
}

/**
 * Extract a PoB2 share code embedded in a poe.ninja character HTML page or API response.
 */
export function extractPobCodeFromNinjaHtml(htmlText) {
  const html = String(htmlText || "");
  if (!html) return null;

  // Match pobb.in URL embedded on character page
  const pobbHit = /https?:\/\/pobb\.in\/([A-Za-z0-9_-]{4,32})/i.exec(html);
  if (pobbHit) {
    return { kind: "pobbin", id: pobbHit[1] };
  }

  // Match embedded JSON field `"pobCode":"..."` or `pathOfBuildingCode`
  const jsonHit = /"(?:pobCode|pathOfBuildingCode|pobExport|exportCode)"\s*:\s*"([A-Za-z0-9+/=_-]{80,})"/i.exec(html);
  if (jsonHit) {
    return { kind: "pobcode", value: jsonHit[1] };
  }

  // Match long zlib-header base64 PoB string (`eNr...` or `eJz...` or `eJ...`)
  const zlibHit = /\b(e[NJ][A-Za-z0-9_-]{120,})\b/.exec(html);
  if (zlibHit) {
    return { kind: "pobcode", value: zlibHit[1] };
  }

  return null;
}

/**
 * Build a complete normalized character profile from a PoB2 code or XML string.
 */
export async function buildProfileFromPob(rawPobOrXml, meta = {}) {
  const trimmed = String(rawPobOrXml || "").trim();
  const xml = await decodePobCodeToXml(trimmed);
  const ctx = extractPobBuildContext(xml, meta);

  const pobCode = trimmed.startsWith("<") ? await encodeXmlToPobCode(xml) : trimmed.replace(/\s+/g, "");
  const fallbackName = [
    ctx.ascendancy || ctx.className || "PoE2 Character",
    ctx.mainSkill ? `— ${ctx.mainSkill}` : (ctx.level ? `Lv ${ctx.level}` : ""),
  ].filter(Boolean).join(" ");

  const name = String(meta.name || "").trim() || fallbackName;
  const id = String(meta.id || "").trim() || `build_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

  return {
    id,
    name,
    source: meta.source || "pob",
    sourceUrl: meta.sourceUrl || "",
    updatedAt: new Date().toISOString(),
    ascendancy: ctx.ascendancy,
    className: ctx.className,
    level: ctx.level,
    mainSkill: ctx.mainSkill,
    hasStats: ctx.hasStats,
    pobCode,
    stats: ctx.stats,
    rawStats: ctx.rawStats,
    attributes: ctx.attributes,
    resistances: ctx.resistances,
    combat: ctx.combat,
    equippedSlots: ctx.equippedSlots,
  };
}
