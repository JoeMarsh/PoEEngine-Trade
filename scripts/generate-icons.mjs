#!/usr/bin/env node
/**
 * Zero-dependency pure Node.js PNG icon generator for PoE Engine Trade Copilot.
 * Renders crisp obsidian + antique gold hexagonal Trade Copilot icons at 16, 32, 48, 128px.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ICONS_DIR = path.resolve(__dirname, "..", "extension", "icons");

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

// Signed distance to a regular pointy-top hexagon centered at (0, 0) with apothem r
function sdHex(px, py, r) {
  const x = Math.abs(px);
  const y = Math.abs(py);
  const d = Math.max(x * 0.8660254 + y * 0.5, y) - r;
  return d;
}

// Distance from point to segment AB
function distSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp01((pax * bax + pay * bay) / (bax * bax + bay * bay + 1e-9));
  const dx = pax - bax * h;
  const dy = pay - bay * h;
  return Math.hypot(dx, dy);
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const aa = 1.6 / size;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Normalized [-1, 1] coordinates
      const u = ((x + 0.5) / size) * 2 - 1;
      const v = ((y + 0.5) / size) * 2 - 1;

      const dOuter = sdHex(u, v, 0.88);
      const outerAlpha = 1 - smoothstep(-aa, aa, dOuter);

      if (outerAlpha <= 0.001) continue;

      // Dark obsidian radial gradient base
      const rad = Math.hypot(u, v + 0.12);
      let r = 18 + (1 - clamp01(rad)) * 18;
      let g = 17 + (1 - clamp01(rad)) * 15;
      let b = 22 + (1 - clamp01(rad)) * 18;

      // Outer antique gold metallic rim
      const rimBand = 1 - smoothstep(0.0, aa * 1.4, Math.abs(dOuter + 0.065) - 0.048);
      const sheen = 0.78 + 0.28 * clamp01(0.55 - v * 0.65 - u * 0.25);
      r = r * (1 - rimBand) + (214 * sheen) * rimBand;
      g = g * (1 - rimBand) + (168 * sheen) * rimBand;
      b = b * (1 - rimBand) + (78 * sheen) * rimBand;

      // Subtle inner warm glow behind upward upgrade chevron
      const glow = Math.exp(-((u * u + (v + 0.05) * (v + 0.05)) * 4.5)) * 0.22;
      r += 210 * glow;
      g += 150 * glow;
      b += 55 * glow;

      // Crisp upward double-chevron / diamond emblem (symbolizing "Upgrade")
      const w = size <= 16 ? 0.115 : 0.088;
      const dTopL = distSegment(u, v, -0.40, 0.06, 0.0, -0.40);
      const dTopR = distSegment(u, v, 0.0, -0.40, 0.40, 0.06);
      const dBotL = distSegment(u, v, -0.32, 0.36, 0.0, 0.00);
      const dBotR = distSegment(u, v, 0.0, 0.00, 0.32, 0.36);

      const dTop = Math.min(dTopL, dTopR) - w;
      const dBot = Math.min(dBotL, dBotR) - (w * 0.85);

      const topMask = 1 - smoothstep(-aa, aa, dTop);
      const botMask = 1 - smoothstep(-aa, aa, dBot);

      // Emerald-gold lower accent chevron (upgrade gain green)
      r = r * (1 - botMask) + 84 * botMask;
      g = g * (1 - botMask) + 218 * botMask;
      b = b * (1 - botMask) + 148 * botMask;

      // Bright PoE2 gold upper chevron
      const goldHi = 0.85 + 0.22 * clamp01(-v);
      r = r * (1 - topMask) + (244 * goldHi) * topMask;
      g = g * (1 - topMask) + (198 * goldHi) * topMask;
      b = b * (1 - topMask) + (98 * goldHi) * topMask;

      const idx = (y * size + x) * 4;
      rgba[idx] = Math.min(255, Math.max(0, Math.round(r)));
      rgba[idx + 1] = Math.min(255, Math.max(0, Math.round(g)));
      rgba[idx + 2] = Math.min(255, Math.max(0, Math.round(b)));
      rgba[idx + 3] = Math.min(255, Math.max(0, Math.round(outerAlpha * 255)));
    }
  }

  return encodePng(size, size, rgba);
}

fs.mkdirSync(ICONS_DIR, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const png = renderIcon(size);
  const outPath = path.join(ICONS_DIR, `icon${size}.png`);
  fs.writeFileSync(outPath, png);
  console.log(`Generated ${path.relative(path.resolve(__dirname, ".."), outPath)} (${png.length} bytes)`);
}
