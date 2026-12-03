/* CASCADE Write — build a new PDF from scratch in pure JavaScript.
 * No DOM, no libraries: runs under Node for tests or in the browser.
 * Supports text (standard fonts + embedded Unicode TTF, auto-split),
 * JPEG/PNG images, Markdown blocks, DOCX blocks, and tables.
 */

import { latinToBytes, concatBytes, deflateRaw, inflateRaw } from './cascade.js';

export const WRITE_VERSION = 'cascade-write-1.3';

/* ── general helpers ───────────────────────────────────────────── */

const enc = new TextEncoder();
const utf8 = (s) => enc.encode(s);
const isAscii = (s) => /^[\x00-\x7f]*$/.test(s);
function hexStr(bytes) {
  let h = '';
  for (let i = 0; i < bytes.length; i++) h += bytes[i].toString(16).padStart(2, '0');
  return '<' + h + '>';
}
/* WinAnsi (CP1252) output map: typographic characters live in 0x80–0x9F and
 * must be written as those single bytes, or they turn into '?' (and then into
 * a missing glyph in the reader). */
const WIN_ANSI_ENCODE = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86,
  0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c,
  0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95,
  0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b,
  0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};
function latinTextBytes(s) {
  const out = new Uint8Array(s.length);
  let n = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    let b = cp;
    if (cp > 0xff) b = WIN_ANSI_ENCODE[cp];
    out[n++] = b == null ? 0x3f : b & 0xff;
  }
  return out.subarray(0, n);
}
const pack = (b) => deflateRaw(b);

/* Encode raw RGB(A) pixel rows as a PNG (zlib via the shared deflater). */
export async function encodePNG(w, h, pixels, alpha = null) {
  const ch = alpha ? 4 : 3;
  const stride = w * ch;
  const raw = new Uint8Array(h * (1 + stride));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + stride)] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 3, d = y * (1 + stride) + 1 + x * ch;
      raw[d] = pixels[s]; raw[d + 1] = pixels[s + 1]; raw[d + 2] = pixels[s + 2];
      if (alpha) raw[d + 3] = alpha[y * w + x];
    }
  }
  const z = await pack(raw);
  const chunk = (tag, data) => {
    const c = new Uint8Array(12 + data.length);
    u32w(c, 0, data.length);
    c.set(utf8(tag), 4);
    c.set(data, 8);
    u32w(c, 8 + data.length, crc32(concatBytes(utf8(tag), data)));
    return c;
  };
  const ihdr = new Uint8Array(13);
  u32w(ihdr, 0, w); u32w(ihdr, 4, h);
  ihdr[8] = 8; ihdr[9] = alpha ? 6 : 2;
  return concatBytes(
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', z), chunk('IEND', new Uint8Array()));
}
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (~c) >>> 0;
}

/* ── font metrics: WinAnsi width tables (values in 1/1000 em) ──── */

function widthMap(spec) {
  const m = Object.create(null);
  for (const part of spec.trim().split(/\s+/)) {
    const [code, w] = part.split(':').map(Number);
    m[code] = w;
  }
  return m;
}
const FONT_WIDTHS = {
  'Helvetica': { fallback: 556, space: 278, m: widthMap(`32:278 33:278 34:355 35:556 36:556 37:889 38:667 39:191 40:333 41:333 42:389 43:584 44:278 45:333 46:278 47:278 48:556 49:556 50:556 51:556 52:556 53:556 54:556 55:556 56:556 57:556 58:278 59:278 60:584 61:584 62:584 63:556 64:1015 65:667 66:667 67:722 68:722 69:667 70:611 71:778 72:722 73:278 74:500 75:667 76:556 77:833 78:722 79:778 80:667 81:778 82:722 83:667 84:611 85:722 86:667 87:944 88:667 89:667 90:611 91:278 92:278 93:278 94:469 95:556 96:333 97:556 98:556 99:500 100:556 101:556 102:278 103:556 104:556 105:222 106:222 107:500 108:222 109:833 110:556 111:556 112:556 113:556 114:333 115:500 116:278 117:556 118:500 119:722 120:500 121:500 122:500 123:334 124:260 125:334 126:584`) },
  'Helvetica-Bold': { fallback: 611, space: 278, fixed: null, m: widthMap(`32:278 33:333 34:474 35:556 36:556 37:889 38:722 39:238 40:333 41:333 42:389 43:584 44:278 45:333 46:278 47:278 48:556 49:556 50:556 51:556 52:556 53:556 54:556 55:556 56:556 57:556 58:333 59:333 60:584 61:584 62:584 63:611 64:975 65:722 66:722 67:722 68:722 69:667 70:611 71:778 72:722 73:278 74:556 75:722 76:611 77:833 78:722 79:778 80:667 81:778 82:722 83:667 84:611 85:722 86:667 87:944 88:667 89:667 90:611 91:333 92:278 93:333 94:584 95:556 96:333 97:556 98:611 99:556 100:611 101:556 102:333 103:611 104:611 105:278 106:278 107:556 108:278 109:889 110:611 111:611 112:611 113:611 114:389 115:556 116:333 117:611 118:556 119:778 120:556 121:556 122:500 123:389 124:280 125:389 126:584`) },
  'Courier': { fallback: 600, space: 600, fixed: 600, m: Object.create(null) },
  'Times-Roman': { fallback: 500, space: 250, m: widthMap(`32:250 33:333 34:408 35:500 36:500 37:833 38:778 39:180 40:333 41:333 42:500 43:564 44:250 45:333 46:250 47:278 48:500 49:500 50:500 51:500 52:500 53:500 54:500 55:500 56:500 57:500 58:278 59:278 60:564 61:564 62:564 63:444 64:921 65:722 66:667 67:667 68:722 69:611 70:556 71:722 72:722 73:333 74:389 75:722 76:611 77:889 78:722 79:722 80:556 81:722 82:667 83:556 84:611 85:722 86:722 87:944 88:722 89:722 90:611 91:333 92:278 93:333 94:469 95:500 96:333 97:444 98:500 99:444 100:500 101:444 102:333 103:500 104:500 105:278 106:278 107:500 108:278 109:778 110:500 111:500 112:500 113:500 114:333 115:389 116:278 117:500 118:500 119:722 120:500 121:500 122:444 123:480 124:200 125:480 126:541`) },
};
export function textWidth(s, font, size) {
  const f = FONT_WIDTHS[font] || FONT_WIDTHS.Helvetica;
  let w = 0;
  for (const c of s) {
    const cp = c.codePointAt(0);
    w += (cp > 0x7f ? 556 : f.fixed || f.m[cp] || f.fallback) * size / 1000;
  }
  return w;
}

/* ── minimal TrueType reader + subsetter ──────────────────────── */

const u16 = (b, o) => (b[o] << 8) | b[o + 1];
const s16 = (b, o) => { const v = u16(b, o); return v >= 0x8000 ? v - 65536 : v; };
const u32 = (b, o) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];

export function parseTTF(bytes) {
  if (u32(bytes, 0) === 0x4f54544f) throw new Error('OTF (CFF outlines) is not supported — use a TrueType font');
  const numTables = u16(bytes, 4);
  const tables = Object.create(null);
  for (let i = 0; i < numTables; i++) {
    const p = 12 + i * 16;
    const tag = String.fromCharCode(...bytes.subarray(p, p + 4));
    tables[tag] = { off: u32(bytes, p + 8), len: u32(bytes, p + 12) };
  }
  for (const t of ['head', 'cmap', 'glyf', 'loca', 'hmtx', 'hhea', 'maxp'])
    if (!tables[t]) throw new Error('TTF missing ' + t);

  const cm = tables.cmap;
  let best = cm.off;
  let rank = -1;
  for (let i = 0; i < u16(bytes, cm.off + 2); i++) {
    const p = cm.off + 4 + i * 8;
    const pid = u16(bytes, p), eid = u16(bytes, p + 2), sub = cm.off + u32(bytes, p + 4);
    const r = pid === 3 && eid === 10 ? 4 : pid === 3 && eid === 1 ? 3 : pid === 0 ? 2 : 1;
    if (r > rank) { rank = r; best = sub; }
  }
  const cps = Object.create(null);
  const fmt = u16(bytes, best);
  if (fmt === 12) {
    const groups = u32(bytes, best + 12);
    for (let i = 0; i < groups; i++) {
      const p = best + 16 + i * 12;
      const start = u32(bytes, p), end = u32(bytes, p + 4), gid = u32(bytes, p + 8);
      if (end - start > 100000) continue;
      for (let c = start; c <= end; c++) cps[c] = gid + (c - start);
    }
  } else if (fmt === 4) {
    const segCount = u16(bytes, best + 6) >> 1;
    const endBase = best + 14, startBase = endBase + segCount * 2 + 2;
    const deltaBase = startBase + segCount * 2, rangeBase = deltaBase + segCount * 2;
    for (let i = 0; i < segCount; i++) {
      const end = u16(bytes, endBase + i * 2), start = u16(bytes, startBase + i * 2);
      if (start > 0xffff) continue;
      const delta = s16(bytes, deltaBase + i * 2), ro = u16(bytes, rangeBase + i * 2);
      for (let c = start; c <= end && c <= 0xffff; c++) {
        let g;
        if (ro === 0) g = (c + delta) & 0xffff;
        else {
          const gp = rangeBase + i * 2 + ro + (c - start) * 2;
          if (gp + 1 >= bytes.length) continue;
          g = u16(bytes, gp);
          if (g) g = (g + delta) & 0xffff;
        }
        if (g) cps[c] = g;
      }
    }
  }
  const longLoc = s16(bytes, tables.head.off + 50) === 1;
  const loca = (gid) => longLoc
    ? u32(bytes, tables.loca.off + gid * 4)
    : u16(bytes, tables.loca.off + gid * 2) * 2;
  const numGlyphs = Math.floor(tables.loca.len / (longLoc ? 4 : 2)) - 1;
  const upem = u16(bytes, tables.head.off + 18) || 1000;
  const ascent = Math.round(s16(bytes, tables.hhea.off + 4) * 1000 / upem);
  const descent = Math.round(s16(bytes, tables.hhea.off + 6) * 1000 / upem);
  const bbox = [s16(bytes, tables.head.off + 36), s16(bytes, tables.head.off + 38),
    s16(bytes, tables.head.off + 40), s16(bytes, tables.head.off + 42)]
    .map((v) => Math.round(v * 1000 / upem));
  const numHMetrics = u16(bytes, tables.hhea.off + 34) || numGlyphs;
  /** advance width of a glyph id, in 1/1000 em */
  const glyphWidth = (gid) => {
    const i = Math.min(gid, numHMetrics - 1);
    const p = tables.hmtx.off + i * 4;
    if (p + 2 > bytes.length) return 1000;
    return Math.round(u16(bytes, p) * 1000 / upem);
  };
  return { bytes, tables, cps, loca, numGlyphs, upem, ascent, descent, bbox, glyphWidth };
}

/* Build a Type0/CIDFontType2 font whose cmap covers exactly the used chars. */
function subsetTTF(ttf, usedCodePoints) {
  const gids = [0];
  const seen = new Set([0]);
  const order = [];
  for (const cp of usedCodePoints) {
    const g = ttf.cps[cp];
    if (g != null && !seen.has(g)) { seen.add(g); gids.push(g); order.push(cp); }
  }
  const newOf = new Map(gids.map((g, i) => [g, i]));
  const parts = [];
  const offsets = [0];
  let len = 0;
  for (const g of gids) {
    const from = ttf.loca(g), to = ttf.loca(g + 1);
    const seg = ttf.bytes.subarray(ttf.tables.glyf.off + from, ttf.tables.glyf.off + to);
    parts.push(seg);
    len += seg.length;
    if (seg.length % 4) { const padN = 4 - seg.length % 4; parts.push(new Uint8Array(padN)); len += padN; }
    offsets.push(len);
  }
  const glyf = new Uint8Array(len);
  let at = 0;
  for (const p of parts) { glyf.set(p, at); at += p.length; }
  const loca = new Uint8Array((gids.length + 1) * 4);
  for (let i = 0; i <= gids.length; i++) u32w(loca, i * 4, offsets[i]);
  const hmtx = new Uint8Array(gids.length * 4);
  for (let i = 0; i < gids.length; i++) {
    const p = ttf.tables.hmtx.off + gids[i] * 4;
    if (p + 4 <= ttf.bytes.length) hmtx.set(ttf.bytes.subarray(p, p + 4), i * 4);
  }
  // cmap format 12: one group per (cp, newGid) pair; simple but compact enough
  const pairs = order
    .map((cp) => ({ cp, gid: newOf.get(ttf.cps[cp]) }))
    .filter((x) => x.gid != null && x.gid > 0)
    .sort((a, b) => a.cp - b.cp);
  let groups = [];
  for (const x of pairs) {
    const last = groups[groups.length - 1];
    if (last && x.cp === last.end + 1 && x.gid === last.gid + (x.cp - last.start)) last.end = x.cp;
    else groups.push({ start: x.cp, end: x.cp, gid: x.gid });
  }
  const cmapLen = 16 + groups.length * 12 + 12;
  const cmap = new Uint8Array(cmapLen);
  u16w(cmap, 0, 12); u16w(cmap, 2, 0); u32w(cmap, 4, cmapLen);
  u32w(cmap, 8, 0); u32w(cmap, 12, 1); u32w(cmap, 16, 0); u32w(cmap, 20, groups.length);
  let cp0 = 28;
  for (const x of groups) {
    u32w(cmap, cp0, x.start); u32w(cmap, cp0 + 4, x.end); u32w(cmap, cp0 + 8, x.gid); cp0 += 12;
  }
  u32w(cmap, cp0, 0xffff); u32w(cmap, cp0 + 4, 0xffff); u32w(cmap, cp0 + 8, 0);

  const copyTable = (tag) => {
    const d = new Uint8Array(ttf.tables[tag].len);
    d.set(ttf.bytes.subarray(ttf.tables[tag].off, ttf.tables[tag].off + d.length));
    return d;
  };
  const head = copyTable('head');
  u32w(head, 8, 0); head[50] = 1; head[51] = 0;
  const hhea = copyTable('hhea'); u16w(hhea, 34, gids.length);
  const maxp = copyTable('maxp'); u16w(maxp, 4, gids.length);
  const tables = [['cmap', cmap], ['glyf', glyf], ['head', head], ['hhea', hhea],
    ['hmtx', hmtx], ['loca', loca], ['maxp', maxp]];
  const n = tables.length;
  let off = 12 + n * 16;
  const recs = [], data = [];
  for (const [tag, d] of tables) {
    recs.push({ tag, len: d.length, off });
    const padded = new Uint8Array((d.length + 3) & ~3);
    padded.set(d); data.push(padded); off += padded.length;
  }
  const out = new Uint8Array(off);
  out.set([0, 1, 0, 0]); u16w(out, 4, n); u16w(out, 6, n * 16);
  for (let i = 0; i < n; i++) {
    const r = recs[i], at = 12 + i * 16;
    out.set(utf8(r.tag), at); u32w(out, at + 8, r.off); u32w(out, at + 12, r.len);
  }
  let o = 12 + n * 16;
  for (const d of data) { out.set(d, o); o += d.length; }
  let sum = 0;
  for (let i = 0; i < out.length; i += 4) sum = (sum + u32(out, i)) >>> 0;
  u32w(out, recs.find(r => r.tag === 'head').off + 8, (0xb1b0afba - sum) >>> 0);
  const gidMap = new Map(pairs.map((x) => [x.cp, x.gid]));
  return { bytes: out, gidMap, widths: new Map(pairs.map((x) => [x.cp, ttf.glyphWidth(ttf.cps[x.cp])])) };
}
function u16w(b, o, v) { b[o] = (v >> 8) & 255; b[o + 1] = v & 255; }
function u32w(b, o, v) { b[o] = (v >>> 24) & 255; b[o + 1] = (v >>> 16) & 255; b[o + 2] = (v >>> 8) & 255; b[o + 3] = v & 255; }

/* ── image helpers ────────────────────────────────────────────── */

export function parseJPEG(b) {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    while (b[i] === 0xff) i++;
    const m = b[i];
    if (m === 0xd9 || m === 0x01) { i += 1; continue; }
    if (m === 0xda) break;
    const len = u16(b, i + 1);
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) {
      const h = u16(b, i + 4), w = u16(b, i + 6), nc = b[i + 8];
      const cs = nc === 1 ? 'DeviceGray' : nc === 3 ? 'DeviceRGB' : nc === 4 ? 'DeviceCMYK' : null;
      if (!cs) throw new Error('unsupported JPEG components: ' + nc);
      return { w, h, cs, bpc: b[i + 3], filter: 'DCTDecode', data: b };
    }
    i += 1 + len;
  }
  throw new Error('cannot read JPEG dimensions');
}

/* Decode PNG bytes into raw pixels. Handles 8-bit gray/RGB/palette/alpha and
 * (by expanding) 1/2/4-bit gray and palette images, plus 16-bit by taking the
 * high byte, so screenshots and exported figures survive the trip. */
export async function parsePNG(b) {
  if (b.length < 33 || u32(b, 0) !== 0x89504e47) throw new Error('not PNG');
  let i = 8, w = 0, h = 0, depth = 8, ct = 6, interlace = 0;
  const idat = [];
  let palette = null, trns = null;
  while (i + 12 <= b.length) {
    const len = u32(b, i);
    const tag = String.fromCharCode(...b.subarray(i + 4, i + 8));
    const d = b.subarray(i + 8, i + 8 + len);
    if (tag === 'IHDR') { w = u32(d, 0); h = u32(d, 4); depth = d[8]; ct = d[9]; interlace = d[12]; }
    else if (tag === 'PLTE') palette = d;
    else if (tag === 'tRNS') trns = d;
    else if (tag === 'IDAT') idat.push(d);
    else if (tag === 'IEND') break;
    i += 12 + len;
  }
  if (!w || !h) throw new Error('PNG missing IHDR');
  if (interlace) throw new Error('interlaced PNG is not supported — re-save as a normal PNG');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  if (!channels) throw new Error('unsupported PNG colour type ' + ct);
  const bitsPerPixel = channels * depth;
  const stride = Math.ceil(w * bitsPerPixel / 8);
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const inflated = await inflateRaw(concatBytes(...idat));
  if (!inflated || inflated.length < h * (1 + stride)) throw new Error('short PNG image data');
  const raw = new Uint8Array(h * stride);
  let pos = 0;
  for (let y = 0; y < h; y++) {
    const ft = inflated[pos++];
    const row = inflated.subarray(pos, pos + stride); pos += stride;
    const dst = raw.subarray(y * stride, (y + 1) * stride);
    const prior = y ? raw.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? dst[x - bpp] : 0;
      const bb = prior ? prior[x] : 0;
      const c = prior && x >= bpp ? prior[x - bpp] : 0;
      let v = row[x];
      if (ft === 1) v = (v + a) & 255;
      else if (ft === 2) v = (v + bb) & 255;
      else if (ft === 3) v = (v + ((a + bb) >> 1)) & 255;
      else if (ft === 4) {
        const p = a + bb - c, pa = Math.abs(p - a), pb = Math.abs(p - bb), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? bb : c)) & 255;
      } else if (ft !== 0) throw new Error('unknown PNG filter ' + ft);
      dst[x] = v;
    }
  }
  /* Expand samples at `depth` bits to one byte each. */
  const sample = (rowIdx, sx) => {
    if (depth === 8) return raw[rowIdx * stride + sx];
    if (depth === 16) return raw[rowIdx * stride + sx * 2];
    const bit = sx * depth;
    const byte = raw[rowIdx * stride + (bit >> 3)];
    const shift = 8 - depth - (bit & 7);
    return (byte >> shift) & ((1 << depth) - 1);
  };
  const scale = depth === 8 || depth === 16 ? 1 : 255 / ((1 << depth) - 1);
  if (ct === 3) {
    if (!palette) throw new Error('PNG palette missing');
    const rgb = new Uint8Array(w * h * 3);
    let alpha = trns ? new Uint8Array(w * h) : null;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const idx = sample(y, x), k = (y * w + x) * 3;
      rgb[k] = palette[idx * 3] || 0;
      rgb[k + 1] = palette[idx * 3 + 1] || 0;
      rgb[k + 2] = palette[idx * 3 + 2] || 0;
      if (alpha) alpha[y * w + x] = idx < trns.length ? trns[idx] : 255;
    }
    return { w, h, cs: 'DeviceRGB', bpc: 8, pixels: rgb, smask: alpha };
  }
  if (ct === 6 || ct === 4) {
    const keep = ct === 6 ? 3 : 1;
    const pixels = new Uint8Array(w * h * keep);
    const alpha = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i0 = y * w + x;
      for (let k = 0; k < keep; k++) pixels[i0 * keep + k] = sample(y, x * channels + k) * scale;
      alpha[i0] = sample(y, x * channels + channels - 1) * scale;
    }
    return { w, h, cs: keep === 3 ? 'DeviceRGB' : 'DeviceGray', bpc: 8, pixels, smask: alpha };
  }
  const pixels = new Uint8Array(w * h * channels);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++)
    for (let k = 0; k < channels; k++) pixels[(y * w + x) * channels + k] = sample(y, x * channels + k) * scale;
  let smask = null;
  if (ct === 0 && trns && trns.length >= 2) {
    const key = u16(trns, 0);
    smask = new Uint8Array(w * h);
    for (let i0 = 0; i0 < w * h; i0++) smask[i0] = pixels[i0] === key ? 0 : 255;
  } else if (ct === 2 && trns && trns.length >= 6) {
    const key = [u16(trns, 0), u16(trns, 2), u16(trns, 4)];
    smask = new Uint8Array(w * h);
    for (let i0 = 0; i0 < w * h; i0++) {
      const eq = pixels[i0 * 3] === key[0] && pixels[i0 * 3 + 1] === key[1] && pixels[i0 * 3 + 2] === key[2];
      smask[i0] = eq ? 0 : 255;
    }
  }
  return { w, h, cs: ct === 0 ? 'DeviceGray' : 'DeviceRGB', bpc: 8, pixels, smask };
}

/* ── the document builder ─────────────────────────────────────── */

export const PAGE_SIZES = {
  a4: [595.28, 841.89],
  letter: [612, 792],
  a5: [419.53, 595.28],
};

export class PDFDoc {
  constructor(opts = {}) {
    this.pageW = opts.width || 595.28;
    this.pageH = opts.height || 841.89;
    this.fonts = [];
    this.objects = [];          // 1-based via obj()
    this.pages = [];            // { contentNum, draw, xobjs: Map(name->num) }
    this.uni = null;            // embedded Unicode font (CJK etc.)
    this.addFont('F1', 'Helvetica');
    this.addFont('F2', 'Helvetica-Bold');
    this.addFont('F3', 'Courier');
    this.addFont('F4', 'Times-Roman');
  }
  obj(body) { this.objects.push(body); return this.objects.length; }
  addFont(key, base) {
    const f = { key, base, num: this.obj(`<< /Type /Font /Subtype /Type1 /BaseFont /${base} /Encoding /WinAnsiEncoding >>`) };
    this.fonts.push(f); return f;
  }
  fontByKey(key) { return this.fonts.find(f => f.key === key) || this.fonts[0]; }

  /* Register a TrueType font used for every non-Latin-1 character. */
  addFontTTF(key, bytes) {
    const ttf = parseTTF(bytes);
    const f = { key, base: 'CascadeUnicode', ttf, used: new Set(), num: 0 };
    this.fonts.push(f);
    this.uni = f;
    return f;
  }

  /* Width of `s` in the font that will actually render it. */
  measure(s, fontKeyOrFace, size) {
    const font = this.fonts.find(f => f.key === fontKeyOrFace) || this.fontForFace(fontKeyOrFace);
    if (!font || !font.ttf) return textWidth(s, font ? font.base : 'Helvetica', size);
    let w = 0;
    for (const ch of s) {
      const cp = ch.codePointAt(0);
      const gid = font.ttf.cps[cp];
      w += (gid != null ? font.ttf.glyphWidth(gid) : (cp === 32 ? 250 : 1000)) * size / 1000;
    }
    return w;
  }
  fontForFace(face) {
    const map = { 'Helvetica': 'F1', 'Helvetica-Bold': 'F2', 'Courier': 'F3', 'Times-Roman': 'F4' };
    return this.fontByKey(map[face] || face || 'F1');
  }

  /* Split a string into runs that a single byte-oriented font can show.
   * Whitespace stays with the preceding run so the advance stays continuous. */
  runs(s) {
    if (!this.uni) return [{ text: s, uni: false }];
    const out = [];
    let buf = '', mode = null;
    for (const ch of s) {
      const cp = ch.codePointAt(0);
      const space = cp === 32 || cp === 9 || cp === 0xa0;
      const uni = !space && (cp > 0xff || (cp > 0x7e && this.uni.ttf.cps[cp] != null && cp > 0xa0));
      if (mode === null) { mode = uni; buf = ch; continue; }
      if (space || uni === mode) { buf += ch; continue; }
      out.push({ text: buf, uni: mode }); buf = ch; mode = uni;
    }
    if (buf) out.push({ text: buf, uni: mode });
    return out;
  }

  showBytes(s, font) {
    if (font.ttf) {
      const cps = [...s].map(c => c.codePointAt(0));
      // Identity-H: two bytes per glyph id, NO BOM (a BOM would be read as code 0xFEFF).
      const out = new Uint8Array(cps.length * 2);
      for (let i = 0; i < cps.length; i++) {
        const g = (font.gid && font.gid.get(cps[i])) || 0;
        out[i * 2] = (g >> 8) & 0xff;
        out[i * 2 + 1] = g & 0xff;
      }
      return out;
    }
    return latinTextBytes(s);
  }

  drawText(g, s, x, y, size, fontKey, color = [0, 0, 0]) {
    if (!s) return 0;
    const base = this.fontByKey(typeof fontKey === 'string' && /^F\d$/.test(fontKey) ? fontKey : this.fontForFace(fontKey).key);
    const chunks = this.runs(String(s));
    let cx = x, total = 0;
    for (const run of chunks) {
      const font = run.uni ? this.uni : base;
      if (font.ttf) for (const c of run.text) font.used.add(c.codePointAt(0));
      const w = this.measure(run.text, font.key, size);
      // Deferred: the glyph ids only exist after the font is subset in build().
      if (font.ttf) g.push({ op: 'text', text: run.text, x: cx, y, size, font, color });
      else g.push(`${color.map(v => Number(v).toFixed(3)).join(' ')} rg BT /${font.key} ${size} Tf 1 0 0 1 ${cx.toFixed(2)} ${y.toFixed(2)} Tm ${hexStr(this.showBytes(run.text, font))} Tj ET`);
      cx += w; total += w;
    }
    return total;
  }

  /* PDF operator for a deferred text run (call after fonts are finalised). */
  textOp(entry) {
    const font = entry.font;
    const col = entry.color.map(v => Number(v).toFixed(3)).join(' ');
    return `${col} rg BT /${font.key} ${entry.size} Tf 1 0 0 1 ${entry.x.toFixed(2)} ${entry.y.toFixed(2)} Tm ${hexStr(this.showBytes(entry.text, font))} Tj ET`;
  }

  wrap(text, font, size, maxWidth) {
    const measure = (s) => this.measure(s, typeof font === 'string' && /^F\d$/.test(font) ? font : this.fontForFace(font).key, size);
    const words = String(text).split(/(\s+)/).filter((w) => w !== '');
    const lines = [];
    let cur = '';
    for (const wd of words) {
      const test = cur + wd;
      if (cur && measure(test) > maxWidth) { lines.push(cur.trimEnd()); cur = wd.trimStart(); }
      else cur = test;
    }
    if (cur) lines.push(cur);
    const out = [];
    for (const line of lines) {
      if (measure(line) <= maxWidth) { out.push(line.replace(/\s+$/, '')); continue; }
      // No break opportunity (CJK runs, long URLs): break per character.
      let buf = '';
      for (const ch of line) {
        if (buf && measure(buf + ch) > maxWidth) { out.push(buf); buf = ch; }
        else buf += ch;
      }
      if (buf) out.push(buf);
    }
    return out;
  }

  async embedGray(data, w, h) {
    const z = await pack(data);
    return this.obj({ stream: z, dict: `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${z.length} >>` });
  }
  async embedImage(img) {
    const { w, h } = img;
    if (img.filter === 'DCTDecode') {
      return this.obj({ stream: img.data,
        dict: `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /${img.cs} /BitsPerComponent ${img.bpc || 8} /Filter /DCTDecode /Length ${img.data.length} >>` });
    }
    const z = await pack(img.pixels);
    const sm = img.smask ? await this.embedGray(img.smask, w, h) : null;
    return this.obj({ stream: z,
      dict: `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /${img.cs} /BitsPerComponent ${img.bpc || 8} /Filter /FlateDecode /Length ${z.length}${sm ? ` /SMask ${sm} 0 R` : ''} >>` });
  }

  /* Draw an image into a content stream at (x, y) with size w x h. */
  async drawImage(g, page, img, x, y, w, h) {
    const name = 'Im' + (page.xobjs.size + 1);
    await this.pageImage(page, name, img);
    g.push('q', `${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm`, `/${name} Do`, 'Q');
  }

  addPage(draw) {
    const p = { contentNum: this.obj('placeholder'), draw, xobjs: new Map() };
    this.pages.push(p);
    return this.pages.length - 1;
  }
  async pageImage(page, name, img) {
    const n = await this.embedImage(img);
    page.xobjs.set(name, n);
    return n;
  }

  async build() {
    const pageTree = this.obj('placeholder');
    const catalog = this.obj('placeholder');
    const res = this.obj('placeholder'); // patched after fonts finalised

    // Draw every page FIRST: the embedded font is subset from the characters
    // actually shown, so the glyph set must be complete before subsetting.
    for (const page of this.pages) {
      const g = [];
      await page.draw(g, this, page);
      page.g = g;
    }

    // Finalise the embedded TrueType font (if any) with only the used glyphs.
    for (const f of this.fonts) {
      if (!f.ttf) continue;
      for (const cp of [32, 0xa0]) if (f.ttf.cps[cp] != null) f.used.add(cp);
      const sub = subsetTTF(f.ttf, [...f.used]);
      // Shown codes become the SUBSET glyph ids, not the original ones.
      f.gid = sub.gidMap;
      f.width = sub.widths;
      const z = await pack(sub.bytes);
      const fileNum = this.obj({ stream: z,
        dict: `<< /Length ${z.length} /Filter /FlateDecode /Length1 ${sub.bytes.length} >>` });
      const bb = f.ttf.bbox;
      const descNum = this.obj(`<< /Type /FontDescriptor /FontName /${f.base} /Flags 4 /FontBBox [${bb.join(' ')}] `
        + `/ItalicAngle 0 /Ascent ${f.ttf.ascent} /Descent ${f.ttf.descent} /CapHeight ${Math.round(f.ttf.ascent * 0.7)} /StemV 80 /FontFile2 ${fileNum} 0 R >>`);
      const widths = [...sub.widths.entries()]
        .sort((a, b) => a[1] - b[1])
        .map(([cp, wd]) => `${sub.gidMap.get(cp)} [${wd}]`)
        .join(' ');
      const cidNum = this.obj(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${f.base} `
        + `/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> `
        + `/FontDescriptor ${descNum} 0 R /DW 1000 /CIDToGIDMap /Identity /W [${widths}] >>`);
      const toUni = this.toUnicodeCmap([...sub.gidMap.entries()].map(([cp, gid]) => ({ src: gid, dst: cp })));
      const toUniNum = this.obj({ stream: toUni, dict: `<< /Length ${toUni.length} >>` });
      f.num = this.obj(`<< /Type /Font /Subtype /Type0 /BaseFont /${f.base} /Encoding /Identity-H `
        + `/DescendantFonts [${cidNum} 0 R] /ToUnicode ${toUniNum} 0 R >>`);
    }

    const fontPairs = this.fonts.map(f => `/${f.key} ${f.num} 0 R`).join(' ');
    this.objects[res - 1] = `<< /Font << ${fontPairs} >> >>`;

    for (const page of this.pages) {
      const g = [];
      await page.draw(g, this, page);
      const xo = [...page.xobjs].map(([name, n]) => `/${name} ${n} 0 R`).join(' ');
      // A page with its own images needs its own resource dictionary: a shared
      // one would collide when two pages both name their image /Im1.
      page.resNum = xo ? this.obj(`<< /Font << ${fontPairs} >> /XObject << ${xo} >> >>`) : res;
      const raw = latinToBytes(page.g.map((e) => (typeof e === 'string' ? e : this.textOp(e))).join('\n'));
      const z = await pack(raw);
      this.objects[page.contentNum - 1] = { stream: z, dict: `<< /Length ${z.length} /Filter /FlateDecode >>` };
    }
    const kids = [];
    for (const page of this.pages) {
      kids.push(this.obj(`<< /Type /Page /Parent ${pageTree} 0 R /MediaBox [0 0 ${this.pageW} ${this.pageH}] /Resources ${page.resNum} 0 R /Contents ${page.contentNum} 0 R >>`));
    }
    this.objects[pageTree - 1] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.map(n => `${n} 0 R`).join(' ')}] >>`;
    this.objects[catalog - 1] = `<< /Type /Catalog /Pages ${pageTree} 0 R >>`;

    const out = [];
    let pos = 0;
    const push = (b) => { if (b == null || b.length == null) throw new Error('bad push part ' + typeof b + ' ' + String(b).slice(0, 40)); out.push(b); pos += b.length; };
    push(latinToBytes('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n'));
    const offsets = [0];
    for (let i = 0; i < this.objects.length; i++) {
      const o = this.objects[i];
      if (o == null) { offsets.push(0); continue; }
      offsets.push(pos);
      push(latinToBytes(`${i + 1} 0 obj\n`));
      if (typeof o === 'string') push(latinToBytes(o));
      else {
        if (!o.stream) throw new Error(`object ${i + 1} has no stream bytes`);
        push(latinToBytes((o.dict || '<< >>') + '\nstream\n')); push(o.stream); push(latinToBytes('\nendstream'));
      }
      push(latinToBytes('\nendobj\n'));
    }
    const xrefPos = pos;
    let xref = `xref\n0 ${this.objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 0; i < this.objects.length; i++)
      xref += offsets[i + 1] ? String(offsets[i + 1]).padStart(10, '0') + ' 00000 n \n' : '0000000000 00000 f \n';
    push(latinToBytes(xref));
    push(latinToBytes(`trailer\n<< /Size ${this.objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`));
    let total = 0;
    for (const p of out) total += p.length;
    if (total !== pos) throw new Error(`serialiser length mismatch ${total} != ${pos} parts=${out.length}`);
    const bytes = new Uint8Array(total);
    let w = 0;
    for (const p of out) { bytes.set(p, w); w += p.length; }
    return bytes;
  }

  /* ToUnicode CMap: `<gid> <unicode>` pairs (src MUST be the shown code). */
  toUnicodeCmap(entries) {
    const pairs = entries.filter((e) => e.dst > 0x1f && e.dst !== 0xffff)
      .sort((a, b) => a.src - b.src);
    const hex4 = (v) => v.toString(16).padStart(4, '0');
    const utf16 = (cp) => cp > 0xffff
      ? hex4(0xd800 + ((cp - 0x10000) >> 10)) + hex4(0xdc00 + ((cp - 0x10000) & 0x3ff))
      : hex4(cp);
    const lines = ['/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
      '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
      '/CMapName /Adobe-Identity-UCS def /CMapType 2 def', '1 begincodespacerange',
      '<0000> <FFFF> endcodespacerange'];
    for (let i = 0; i < pairs.length; i += 100) {
      const chunk = pairs.slice(i, i + 100);
      lines.push(`${chunk.length} beginbfchar`);
      for (const p of chunk) lines.push(`<${hex4(p.src)}> <${utf16(p.dst)}>`);
      lines.push('endbfchar');
    }
    lines.push('endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end');
    return latinToBytes(lines.join('\n'));
  }
}

/* ── high-level: images → PDF ─────────────────────────────────── */

export async function imagesToPDF(items, opts = {}) {
  if (!items.length) throw new Error('no images');
  const margin = opts.margin ?? 24;
  const fit = opts.pageSize !== 'image';
  const doc = new PDFDoc(fit ? {} : { width: 1, height: 1 });
  for (const item of items) {
    const b = item.bytes;
    let img;
    if (b[0] === 0xff && b[1] === 0xd8) img = parseJPEG(b);
    else if (b[0] === 0x89 && b[1] === 0x50) img = await parsePNG(b);
    else throw new Error(`${item.name || 'file'} is not a JPEG or PNG`);
    if (!fit) { doc.pageW = img.w + margin * 2; doc.pageH = img.h + margin * 2; }
    const maxW = doc.pageW - margin * 2, maxH = doc.pageH - margin * 2;
    const scale = Math.min(1, maxW / img.w, maxH / img.h);
    const w = img.w * scale, h = img.h * scale;
    const x = (doc.pageW - w) / 2, y = (doc.pageH - h) / 2;
    doc.addPage(async (g, d, page) => { await d.drawImage(g, page, img, x, y, w, h); });
  }
  return doc.build();
}

/* ── Markdown → PDF ───────────────────────────────────────────── */

export function parseMarkdown(src) {
  const blocks = [];
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  const starter = (s) => /^(#{1,6}\s|```|>\s?|\s*([*-+]|\d+\.)\s|([-=*_]\s*){3,}$)/.test(s);
  while (i < lines.length) {
    const ln = lines[i];
    if (/^```/.test(ln)) {
      const code = []; i++;
      while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]);
      i++; blocks.push({ type: 'code', text: code.join('\n') }); continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(ln);
    if (h) { blocks.push({ type: 'h' + h[1].length, text: h[2] }); i++; continue; }
    if (/^\s*$/.test(ln)) { i++; continue; }
    if (/^\s*([*-+]|\d+\.)\s+/.test(ln)) {
      const items = [];
      while (i < lines.length && /^\s*([*-+]|\d+\.)\s+/.test(lines[i]))
        items.push(lines[i++].replace(/^\s*([*-+]|\d+\.)\s+/, ''));
      blocks.push({ type: 'list', items }); continue;
    }
    if (/^>\s?/.test(ln)) {
      const t = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) t.push(lines[i++].replace(/^>\s?/, ''));
      blocks.push({ type: 'quote', text: t.join(' ') }); continue;
    }
    if (/^([-=*_]\s*){3,}$/.test(ln)) { blocks.push({ type: 'hr' }); i++; continue; }
    const para = [ln]; i++;
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !starter(lines[i])) para.push(lines[i++]);
    blocks.push({ type: 'p', text: para.join(' ') });
  }
  return blocks;
}

/** Inline markdown → plain text (bold/italic/code markers dropped, links kept). */
export function mdInline(s) {
  return String(s)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]*)\)/g, '$1 ($2)')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|\W)\*([^*\n]+)\*/g, '$1$2')
    .replace(/(^|\W)_([^_\n]+)_/g, '$1$2')
    .replace(/~~([^~]+)~~/g, '$1');
}

export async function markdownToPDF(src, opts = {}) {
  const doc = new PDFDoc();
  if (opts.fontBytes && doc) { try { doc.addFontTTF('FU', opts.fontBytes); } catch { /* ASCII only */ } }
  const M = 56, top = doc.pageH - 56, bottom = 56;
  let y = top, g = [];
  const newPage = () => { if (g.length) doc.addPage(gg => gg.push(...g)); g = []; y = top; };
  const styles = {
    h1: { size: 22, font: 'F2', color: [0.08, 0.12, 0.2], gap: 14 },
    h2: { size: 17, font: 'F2', color: [0.1, 0.15, 0.24], gap: 11 },
    h3: { size: 14, font: 'F2', color: [0.12, 0.18, 0.28], gap: 8 },
    h4: { size: 12, font: 'F2', color: [0.15, 0.2, 0.3], gap: 6 },
    h5: { size: 11, font: 'F2', color: [0.2, 0.25, 0.35], gap: 5 },
    h6: { size: 10, font: 'F2', color: [0.2, 0.25, 0.35], gap: 5 },
    p: { size: 11, font: 'F1', color: [0.12, 0.14, 0.18], gap: 7 },
    quote: { size: 11, font: 'F4', color: [0.3, 0.35, 0.42], gap: 7 },
    list: { size: 11, font: 'F1', color: [0.12, 0.14, 0.18], gap: 3 },
    code: { size: 9, font: 'F3', color: [0.15, 0.2, 0.25], gap: 8 },
  };
  for (const b of parseMarkdown(src)) {
    if (b.type === 'hr') {
      if (y - 20 < bottom) newPage();
      g.push(`0.8 0.82 0.86 RG 0.6 w ${M} ${y.toFixed(1)} m ${(doc.pageW - M).toFixed(1)} ${y.toFixed(1)} l S`);
      y -= 16; continue;
    }
    const st = styles[b.type] || styles.p;
    const lines = b.type === 'code' ? b.text.split('\n')
      : b.type === 'list' ? b.items.flatMap((it) => doc.wrap('• ' + mdInline(it), st.font, st.size, doc.pageW - 2 * M - 18))
        : doc.wrap(mdInline(b.text), st.font, st.size, doc.pageW - 2 * M);
    if (b.type === 'code') {
      const boxH = lines.length * (st.size + 3) + 12;
      if (y - boxH - st.gap < bottom) newPage();
      g.push(`0.965 0.972 0.98 rg ${M - 6} ${(y - boxH + st.size).toFixed(1)} ${(doc.pageW - 2 * M + 12).toFixed(1)} ${boxH.toFixed(1)} re f`);
      let cy = y;
      for (const ln of lines) { doc.drawText(g, ln, M, cy, st.size, st.font, st.color); cy -= st.size + 3; }
      y -= boxH + st.gap; continue;
    }
    for (const ln of lines) {
      if (y - (st.size + 4) < bottom) newPage();
      doc.drawText(g, ln, M + (b.type === 'quote' ? 14 : 0), y, st.size, st.font, st.color);
      y -= st.size + 4;
    }
    y -= st.gap;
  }
  if (g.length) doc.addPage(gg => gg.push(...g));
  return doc.build();
}
