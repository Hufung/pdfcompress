/* CASCADE Text — a from-scratch PDF content-stream interpreter.
 *
 * Extracts positioned text runs, images and vector statistics per page so the
 * DOCX builder can rebuild real paragraphs (not just a soup of strings).
 *
 * Handles: inherited /Resources and /MediaBox, Form XObjects (with matrices),
 * text state (Tm, Td, TD, T-star, TJ, Tj, quote ops), char+word spacing,
 * horizontal scaling, font encodings (WinAnsi, MacRoman, standard, /Differences,
 * Identity-H/V and any /ToUnicode CMap), and CID widths from /W.
 */

import { scanObjects, bytesToLatin, inflateRaw } from './cascade.js';

export const TEXT_VERSION = 'cascade-text-1.2';

const u16 = (b, o) => (b[o] << 8) | b[o + 1];
const u32 = (b, o) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];

/* ── tiny object model over the byte scan ─────────────────────── */

const REF = (num) => ({ ref: num });

/** Parse one PDF object starting at `p` inside a latin-1 string. */
export function parseValue(s, p, stop) {
  while (p < s.length && /\s/.test(s[p])) p++;
  if (p >= s.length) return { value: null, next: p };
  const c = s[p];
  if (c === '<' && s[p + 1] === '<') {
    const dict = Object.create(null);
    p += 2;
    for (;;) {
      while (p < s.length && /\s/.test(s[p])) p++;
      if (p >= s.length) break;
      if (s[p] === '>' && s[p + 1] === '>') { p += 2; break; }
      if (s[p] !== '/') { const skip = parseValue(s, p); if (skip.next === p) p++; else p = skip.next; continue; }
      const key = parseName(s, p); p = key.next;
      const v = parseValue(s, p); p = v.next;
      dict[key.value.name] = v.value;
    }
    return { value: dict, next: p };
  }
  if (c === '[') {
    const arr = [];
    p++;
    for (;;) {
      while (p < s.length && /\s/.test(s[p])) p++;
      if (p >= s.length) break;
      if (s[p] === ']') { p++; break; }
      const before = p;
      const v = parseValue(s, p); p = v.next;
      if (p === before) { p++; continue; }
      arr.push(v.value);
    }
    return { value: arr, next: p };
  }
  if (c === '(') {
    let depth = 1; let out = ''; p++;
    while (p < s.length && depth) {
      const ch = s[p];
      if (ch === '\\') {
        const n = s[p + 1];
        if (n === 'n') { out += '\n'; p += 2; }
        else if (n === 'r') { out += '\r'; p += 2; }
        else if (n === 't') { out += '\t'; p += 2; }
        else if (n === 'b') { out += '\b'; p += 2; }
        else if (n === 'f') { out += '\f'; p += 2; }
        else if (n === '\n') p += 2;
        else if (n === '\r') p += 3;
        else if (n >= '0' && n <= '7') {
          let oct = ''; p++;
          while (oct.length < 3 && s[p] >= '0' && s[p] <= '7') oct += s[p++];
          out += String.fromCharCode(parseInt(oct, 8) & 0xff);
        } else { out += n; p += 2; }
        continue;
      }
      if (ch === '(') depth++;
      if (ch === ')') { depth--; if (!depth) { p++; break; } }
      out += ch; p++;
    }
    return { value: { literal: out }, next: p };
  }
  if (c === '<') {
    let end = s.indexOf('>', p);
    const hex = s.slice(p + 1, end < 0 ? s.length : end).replace(/[^0-9a-fA-F]/g, '');
    return { value: { hex }, next: end < 0 ? s.length : end + 1 };
  }
  if (c === '/') return parseName(s, p);
  const num = /^[-+]?(\d+\.?\d*|\.\d+)/.exec(s.slice(p, p + 40));
  if (num) {
    let next = p + num[0].length;
    const after = s.slice(next, next + 24);
    const m = /^\s+(\d+)\s+R(?![A-Za-z0-9])/.exec(after);
    if (m && /^\d+$/.test(num[0])) return { value: REF(Number(num[0])), next: next + m[0].length };
    return { value: Number(num[0]), next };
  }
  const word = /^[^\s/[\]<>()%]+/.exec(s.slice(p, p + 40));
  if (word) return { value: word[0], next: p + word[0].length };
  return { value: null, next: p + 1 };
}
function parseName(s, p) {
  let out = ''; p++;
  while (p < s.length && !/[\s/[\]<>()%{}]/.test(s[p])) {
    if (s[p] === '#' && /^[0-9a-fA-F]{2}$/.test(s.slice(p + 1, p + 3))) {
      out += String.fromCharCode(parseInt(s.slice(p + 1, p + 3), 16)); p += 3;
    } else out += s[p++];
  }
  return { value: { name: out }, next: p };
}
const hexToBytes = (h) => {
  const out = new Uint8Array(Math.floor(h.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const literalToBytes = (lit) => {
  const out = new Uint8Array(lit.length);
  for (let i = 0; i < lit.length; i++) out[i] = lit.charCodeAt(i) & 0xff;
  return out;
};
const bytesOf = (v) => (v && typeof v === 'object' && 'hex' in v) ? hexToBytes(v.hex)
  : (v && typeof v === 'object' && 'literal' in v) ? literalToBytes(v.literal) : new Uint8Array();

/* ── the reader ───────────────────────────────────────────────── */

export class PDFReader {
  constructor(buf) {
    this.buf = buf;
    this.objects = new Map();
    for (const o of scanObjects(buf)) this.objects.set(o.num, o);
  }
  object(num) { return this.objects.get(num); }
  dict(num) {
    const o = this.objects.get(num);
    if (!o) return null;
    if (o._dict === undefined) {
      const s = bytesToLatin(o.body);
      const p = s.indexOf('<<');
      o._dict = p >= 0 ? parseValue(s, p).value : null;
    }
    return o._dict;
  }
  /** Resolve a value that may be an indirect reference. */
  value(v) {
    if (v && typeof v === 'object' && v.ref != null) {
      const o = this.object(v.ref);
      if (!o) return null;
      return this.dict(v.ref);
    }
    return v;
  }
  num(v) {
    const r = this.value(v);
    return typeof r === 'number' ? r : 0;
  }
  async stream(num) {
    const o = this.object(num);
    if (!o || !o.hasStream) return null;
    let raw = this.buf.subarray(o.streamDataStart, o.streamDataEnd);
    const dict = this.dict(num) || {};
    const filter = this.value(dict.Filter);
    const filters = Array.isArray(filter)
      ? filter.map((f) => (f && f.name) || f)
      : filter && filter.name ? [filter.name] : filter ? [filter] : [];
    for (const f of filters) {
      if (f === 'FlateDecode' || f === 'Fl') raw = (await inflateRaw(raw)) || raw;
      else return { bytes: raw, dict, undecoded: f };
    }
    return { bytes: raw, dict };
  }
  /** Root catalog + page list with inherited attributes resolved. */
  pages() {
    let rootNum = null, m;
    const tail = bytesToLatin(this.buf.subarray(Math.max(0, this.buf.length - 8192)));
    const rr = /\/Root\s+(\d+)\s+(\d+)\s+R/g;
    while ((m = rr.exec(tail))) rootNum = Number(m[1]);
    let root = rootNum != null ? this.dict(rootNum) : null;
    if (!root || !root.Pages) {
      for (const [, o] of this.objects) {
        if (!/\/Type\s*\/Catalog/.test(bytesToLatin(o.body.subarray(0, 500)))) continue;
        const d = this.dict(o.num);
        if (d && d.Pages) { root = d; break; }
      }
    }
    if (!root || !root.Pages) throw new Error('no page tree');
    const out = [];
    const walk = (ref, inherited, depth) => {
      if (depth > 40) return;
      const num = ref && ref.ref != null ? ref.ref : ref;
      const d = this.dict(num);
      if (!d) return;
      const inh = { ...inherited };
      for (const k of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) if (d[k] != null) inh[k] = d[k];
      const type = d.Type && d.Type.name;
      const kids = this.value(d.Kids);
      if (type === 'Pages' || (Array.isArray(kids) && type !== 'Page')) {
        for (const k of kids || []) walk(k, inh, depth + 1);
      } else if (type === 'Page') {
        out.push({ num, dict: d, ...inh });
      }
    };
    walk(root.Pages.ref != null ? { ref: root.Pages.ref } : root.Pages, {}, 0);
    return out;
  }
  resourcesFor(page) {
    const r = this.value(page.Resources);
    return r && typeof r === 'object' ? r : {};
  }
  mediaBox(page) {
    const mb = this.value(page.MediaBox) || this.value(page.CropBox);
    const arr = Array.isArray(mb) ? mb.map((v) => Number(this.value(v)) || 0) : [];
    const [x0, y0, x1, y1] = arr.length === 4 ? arr : [0, 0, 612, 792];
    return { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0) || 612, h: Math.abs(y1 - y0) || 792 };
  }
}

/* ── fonts: code → unicode + widths ───────────────────────────── */

const STD_GLYPHS = (() => {
  const names = ('space exclam quotedbl numbersign dollar percent ampersand quotesingle parenleft parenright '
    + 'asterisk plus comma hyphen period slash zero one two three four five six seven eight nine colon '
    + 'semicolon less equal greater question at A B C D E F G H I J K L M N O P Q R S T U V W X Y Z '
    + 'bracketleft backslash bracketright asciicircum underscore grave a b c d e f g h i j k l m n o p q r s t u v w x y z '
    + 'braceleft bar braceright asciitilde').split(' ');
  const map = Object.create(null);
  names.forEach((n, i) => { map[n] = 0x20 + i; });
  Object.assign(map, {
    quoteright: 0x2019, quoteleft: 0x2018, quotedblleft: 0x201c, quotedblright: 0x201d,
    bullet: 0x2022, endash: 0x2013, emdash: 0x2014, ellipsis: 0x2026, dagger: 0x2020,
    daggerdbl: 0x2021, perthousand: 0x2030, guilsinglleft: 0x2039, guilsinglright: 0x203a,
    trademark: 0x2122, copyright: 0xa9, registered: 0xae, degree: 0xb0, plusminus: 0xb1,
    multiply: 0xd7, divide: 0xf7, mu: 0xb5, paragraph: 0xb6, section: 0xa7, germandbls: 0xdf,
    AE: 0xc6, ae: 0xe6, OE: 0x152, oe: 0x153, Oslash: 0xd8, oslash: 0xf8, Lslash: 0x141,
    lslash: 0x142, florin: 0x192, circumflex: 0x2c6, tilde: 0x2dc, macron: 0x2c9, breve: 0x2d8,
    dotaccent: 0x2d9, ring: 0x2da, cedilla: 0x2b8, hungarumlaut: 0x2dd, ogonek: 0x2db,
    caron: 0x2c7, fraction: 0x2044, onehalf: 0xbd, onequarter: 0xbc, threequarters: 0xbe,
    onesuperior: 0xb9, twosuperior: 0xb2, threesuperior: 0xb3, currency: 0xa4, brokenbar: 0xa6,
    dieresis: 0xa8, ordfeminine: 0xaa, ordmasculine: 0xba, logicalnot: 0xac, periodcentered: 0xb7,
    nbspace: 0xa0, minus: 0x2212, fi: 0xfb01, fl: 0xfb02, ff: 0xfb00, ffi: 0xfb03, ffl: 0xfb04,
    arrowright: 0x2192, arrowleft: 0x2190, arrowup: 0x2191, arrowdown: 0x2193, infinity: 0x221e,
    lessequal: 0x2264, greaterequal: 0x2265, notequal: 0x2260, approxequal: 0x2248, summation: 0x2211,
    product: 0x220f, radical: 0x221a, integral: 0x222b, partialdiff: 0x2202, Delta: 0x394,
    Omega: 0x3a9, pi: 0x3c0, lozenge: 0x25ca, checkmark: 0x2713, degreecentigrade: 0x2103,
    quotesinglbase: 0x201a, quotedblbase: 0x201e, guillemotleft: 0xab, guillemotright: 0xbb,
  });
  const greek = { alpha: 0x3b1, beta: 0x3b2, gamma: 0x3b3, delta: 0x3b4, epsilon: 0x3b5, zeta: 0x3b6, eta: 0x3b7, theta: 0x3b8, iota: 0x3b9, kappa: 0x3ba, lambda: 0x3bb, nu: 0x3bd, xi: 0x3be, omicron: 0x3bf, rho: 0x3c1, sigma: 0x3c3, tau: 0x3c4, upsilon: 0x3c5, phi: 0x3c6, chi: 0x3c7, psi: 0x3c8, omega: 0x3c9 };
  for (const [k, v] of Object.entries(greek)) {
    map[k] = v; map[k[0].toUpperCase() + k.slice(1)] = v - 0x20;
  }
  return map;
})();

export function glyphNameToUnicode(name) {
  if (STD_GLYPHS[name] != null) return STD_GLYPHS[name];
  let m = /^uni([0-9A-Fa-f]{4,6})$/.exec(name);
  if (m) return parseInt(m[1], 16);
  m = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (m) return parseInt(m[1], 16);
  return 0;
}

const WIN_ANSI_HIGH = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020,
  0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152,
  0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022,
  0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a,
  0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

/** Parse a /ToUnicode CMap stream into {code→unicode} plus a code-length hint. */
export function parseToUnicode(bytes) {
  const s = bytesToLatin(bytes);
  const map = new Map();
  let codeLen = 1;
  const cs = /begincodespacerange([\s\S]*?)endcodespacerange/.exec(s);
  if (cs) {
    const m = /<([0-9a-fA-F]+)>/.exec(cs[1]);
    if (m) codeLen = Math.ceil(m[1].length / 2);
  }
  for (const block of s.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      map.set(parseInt(m[1], 16), decodeUtf16(hexToBytes(m[2])));
    }
  }
  for (const block of s.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<([0-9a-fA-F]+)>|\[([\s\S]*?)\])/g)) {
      const lo = parseInt(m[1], 16), hi = parseInt(m[2], 16);
      if (m[4] != null) {
        const base = hexToBytes(m[4]);
        for (let c = lo; c <= hi && c - lo < 65536; c++) {
          const b = Uint8Array.from(base);
          let carry = c - lo;
          for (let i = b.length - 1; i >= 0 && carry; i--) {
            const v = b[i] + carry; b[i] = v & 0xff; carry = v >> 8;
          }
          map.set(c, decodeUtf16(b));
        }
      } else {
        const items = [...m[5].matchAll(/<([0-9a-fA-F]+)>/g)].map((x) => x[1]);
        items.forEach((h, i) => map.set(lo + i, decodeUtf16(hexToBytes(h))));
      }
    }
  }
  return { map, codeLen };
}
function decodeUtf16(b) {
  let out = '';
  for (let i = 0; i + 1 < b.length; i += 2) out += String.fromCharCode((b[i] << 8) | b[i + 1]);
  if (b.length % 2) out += String.fromCharCode(b[b.length - 1]);
  return out;
}

/** Build a decoder for one font resource. */
export async function loadFont(reader, fontRef) {
  const num = fontRef && fontRef.ref != null ? fontRef.ref : fontRef;
  const d = reader.dict(num) || {};
  const subtype = d.Subtype && d.Subtype.name;
  const baseFont = (d.BaseFont && d.BaseFont.name) || '';
  const composite = subtype === 'Type0';
  const enc = reader.value(d.Encoding);
  const encName = typeof enc === 'string' ? enc : enc && enc.name;
  const toUni = new Map();
  const tuNum = d.ToUnicode && d.ToUnicode.ref;
  if (tuNum) {
    const st = await reader.stream(tuNum);
    if (st && !st.undecoded) {
      const p = parseToUnicode(st.bytes);
      for (const [k, v] of p.map) toUni.set(k, v);
    }
  }
  /* Unicode-mapped CMaps (UniGB-UCS2-H, UniGB-UTF16-H, UniJIS-UCS2-H …) put the
   * Unicode code point itself in the string, so no /ToUnicode is needed. */
  const unicodeDirect = composite && toUni.size === 0 && /UCS2|UTF16/i.test(encName || '');
  /* Simple-font encoding table (256 entries). */
  const encMap = new Array(256);
  for (let i = 0; i < 256; i++) encMap[i] = i < 0x80 ? i : (WIN_ANSI_HIGH[i] != null ? WIN_ANSI_HIGH[i] : i);
  if (encName === 'MacRomanEncoding' || encName === 'MacRoman') {
    for (let i = 0x80; i < 256; i++) encMap[i] = MAC_ROMAN[i - 0x80];
  }
  if (enc && typeof enc === 'object' && Array.isArray(enc.Differences)) {
    let code = 0;
    for (const item of enc.Differences) {
      const v = reader.value(item);
      if (typeof v === 'number') code = v;
      else if (v && v.name) { encMap[code] = glyphNameToUnicode(v.name) || code; code++; }
    }
  }
  /* Widths. */
  const widths = new Map();
  let defaultWidth = 500;
  if (composite) {
    defaultWidth = 1000;
    const desc = reader.value(d.DescendantFonts);
    const d0 = Array.isArray(desc) ? reader.value(desc[0]) : null;
    if (d0) {
      const dw = reader.value(d0.DW);
      if (typeof dw === 'number') defaultWidth = dw;
      const W = reader.value(d0.W);
      if (Array.isArray(W)) {
        for (let i = 0; i < W.length;) {
          const first = Number(reader.value(W[i]));
          const second = reader.value(W[i + 1]);
          if (Array.isArray(second)) {
            second.forEach((wv, k) => widths.set(first + k, Number(reader.value(wv))));
            i += 2;
          } else {
            const last = Number(second), w = Number(reader.value(W[i + 2]));
            for (let c = first; c <= last && c - first < 65536; c++) widths.set(c, w);
            i += 3;
          }
        }
      }
    }
  } else {
    const first = Number(reader.value(d.FirstChar)) || 0;
    const ws = reader.value(d.Widths);
    if (Array.isArray(ws)) ws.forEach((w, i) => widths.set(first + i, Number(reader.value(w))));
    const fd = reader.value(d.FontDescriptor);
    if (fd) {
      const missing = reader.value(fd.MissingWidth);
      if (typeof missing === 'number' && missing > 0) defaultWidth = missing;
    }
    if (defaultWidth === 500 && /Courier/i.test(baseFont)) defaultWidth = 600;
  }
  const flags = (() => {
    const fd = reader.value(d.FontDescriptor);
    const f = fd && reader.value(fd.Flags);
    return typeof f === 'number' ? f : 0;
  })();
  const name = baseFont.replace(/^[A-Z]{6}\+/, '');
  const bold = /bold|black|heavy|semibold|demi/i.test(name) || (flags & 0x40000) !== 0;
  const italic = /italic|oblique/i.test(name) || (flags & 0x40) !== 0;

  const decode = (bytes) => {
    let text = '', width = 0, glyphs = 0;
    if (composite) {
      for (let i = 0; i + 1 < bytes.length; i += 2) {
        const code = (bytes[i] << 8) | bytes[i + 1];
        if (toUni.has(code)) text += toUni.get(code);
        else if (unicodeDirect) text += String.fromCodePoint(code);
        width += widths.get(code) ?? defaultWidth;
        glyphs++;
      }
    } else {
      for (let i = 0; i < bytes.length; i++) {
        const code = bytes[i];
        if (toUni.has(code)) text += toUni.get(code);
        else if (!toUni.size) text += String.fromCodePoint(encMap[code] || code);
        width += widths.get(code) ?? defaultWidth;
        glyphs++;
      }
    }
    return { text, width, glyphs };
  };
  return { name, bold, italic, composite, decode, defaultWidth, hasToUnicode: toUni.size > 0 };
}
const MAC_ROMAN = [
  0xc4, 0xc5, 0xc7, 0xc9, 0xd1, 0xd6, 0xdc, 0xe1, 0xe0, 0xe2, 0xe4, 0xe3, 0xe5, 0xe7, 0xe9, 0xe8,
  0xea, 0xeb, 0xed, 0xec, 0xee, 0xef, 0xf1, 0xf3, 0xf2, 0xf4, 0xf6, 0xf5, 0xfa, 0xf9, 0xfb, 0xfc,
  0x2020, 0xb0, 0xa2, 0xa3, 0xa7, 0x2022, 0xb6, 0xdf, 0xae, 0xa9, 0x2122, 0xb4, 0xa8, 0x2260, 0xc6, 0xd8,
  0x221e, 0xb1, 0x2264, 0x2265, 0xa5, 0xb5, 0x2202, 0x2211, 0x220f, 0x3c0, 0x222b, 0xaa, 0xba, 0x3a9, 0xe6, 0xf8,
  0xbf, 0xa1, 0xac, 0x221a, 0x192, 0x2248, 0x2206, 0xab, 0xbb, 0x2026, 0xa0, 0xc0, 0xc3, 0xd5, 0x152, 0x153,
  0x2013, 0x2014, 0x201c, 0x201d, 0x2018, 0x2019, 0xf7, 0x25ca, 0xff, 0x178, 0x2044, 0x20ac, 0x2039, 0x203a, 0xfb01, 0xfb02,
  0x2021, 0xb7, 0x201a, 0x201e, 0x2030, 0xc2, 0xca, 0xc1, 0xcb, 0xc8, 0xcd, 0xce, 0xcf, 0xcc, 0xd3, 0xd4,
  0xf8ff, 0xd2, 0xda, 0xdb, 0xd9, 0x131, 0x2c6, 0x2dc, 0xaf, 0x2d8, 0x2d9, 0x2da, 0xb8, 0x2dd, 0x2db, 0x2c7,
];

/* ── matrix helpers (PDF [a b c d e f]) ───────────────────────── */

const mul = (m, n) => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];
const applyPt = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const scaleOf = (m) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
const IDENT = [1, 0, 0, 1, 0, 0];

/* ── content-stream interpreter ───────────────────────────────── */

const PAINT_OPS = new Set(['re', 'm', 'l', 'c', 'v', 'y', 'S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'sh', 'W', 'W*']);

/**
 * Interpret one page. Returns { width, height, rotate, items, images, glyphs }
 * where items are positioned text runs in PDF user space (y grows upwards).
 */
export async function interpretPage(reader, page, opts = {}) {
  const resources = reader.resourcesFor(page);
  const fontCache = new Map();
  const getFont = async (name) => {
    if (fontCache.has(name)) return fontCache.get(name);
    const fonts = reader.value(resources.Font);
    const ref = fonts && fonts[name];
    const f = ref ? await loadFont(reader, ref) : null;
    fontCache.set(name, f);
    return f;
  };
  const box = reader.mediaBox(page);
  const rotate = ((Number(reader.value(page.Rotate)) || 0) % 360 + 360) % 360;
  const items = [];
  const images = [];
  const shapes = {};
  let glyphs = 0;

  const collect = async (num, ctm, depth, res) => {
    if (depth > 8) return;
    const st = await reader.stream(num);
    if (!st || st.undecoded) return;
    const gs = { ctm, font: null, size: 0, charSpace: 0, wordSpace: 0, scale: 1, leading: 0, rise: 0 };
    const saved = [];
    let tm = IDENT, tlm = IDENT;
    const s = bytesToLatin(st.bytes);
    let p = 0;
    let operands = [];

    const fontFor = async (name) => {
      const fonts = reader.value(res.Font) || {};
      const ref = fonts[name];
      if (!ref) return null;
      const key = ref.ref != null ? ref.ref : ref;
      if (fontCache.has(key)) return fontCache.get(key);
      const f = await loadFont(reader, ref);
      fontCache.set(key, f);
      return f;
    };

    const show = (arg) => {
      const font = gs.font;
      if (!font) return;
      const chunks = Array.isArray(arg) ? arg : [arg];
      for (const ch of chunks) {
        if (typeof ch === 'number') {
          tm = mul([1, 0, 0, 1, (-ch / 1000) * gs.size * gs.scale, 0], tm);
          continue;
        }
        const dec = font.decode(bytesOf(ch));
        const trm = mul(tm, gs.ctm);
        const adv = dec.width / 1000 * gs.size * gs.scale;
        if (dec.text && dec.text.trim() !== '') {
          const [x, y] = applyPt(trm, 0, gs.rise);
          items.push({
            text: dec.text, x, y,
            size: gs.size * scaleOf(trm),
            w: Math.abs(adv * scaleOf(gs.ctm)),
            font: font.name, bold: font.bold, italic: font.italic,
            dir: Math.atan2(trm[1], trm[0]),
          });
          glyphs += dec.glyphs;
        }
        tm = mul([1, 0, 0, 1, adv, 0], tm);
      }
    };

    while (p < s.length) {
      const c = s[p];
      if (/\s/.test(c)) { p++; continue; }
      if (c === '%') { while (p < s.length && s[p] !== '\n' && s[p] !== '\r') p++; continue; }
      if (c === '(' || c === '<' || c === '[' || c === '/' || /[-+.\d]/.test(c)) {
        const v = parseValue(s, p);
        operands.push(v.value);
        p = v.next > p ? v.next : p + 1;
        continue;
      }
      const op = /^[A-Za-z'"*][A-Za-z0-9'"*]*/.exec(s.slice(p, p + 8));
      if (!op) { p++; operands = []; continue; }
      p += op[0].length;
      const o = op[0];
      const n = (i) => Number(operands[operands.length - i]);
      if (o === 'q') saved.push({ ...gs, ctm: gs.ctm.slice() });
      else if (o === 'Q') { const prev = saved.pop(); if (prev) Object.assign(gs, prev); }
      else if (o === 'cm') gs.ctm = mul([n(6), n(5), n(4), n(3), n(2), n(1)], gs.ctm);
      else if (o === 'BT') { tm = IDENT; tlm = IDENT; }
      else if (o === 'Tf') {
        gs.font = await fontFor(String(operands[operands.length - 2] && operands[operands.length - 2].name));
        gs.size = n(1);
      } else if (o === 'Tc') gs.charSpace = n(1);
      else if (o === 'Tw') gs.wordSpace = n(1);
      else if (o === 'Tz') gs.scale = n(1) / 100;
      else if (o === 'TL') gs.leading = n(1);
      else if (o === 'Ts') gs.rise = n(1);
      else if (o === 'Td') { tlm = mul([1, 0, 0, 1, n(2), n(1)], tlm); tm = tlm; }
      else if (o === 'TD') { gs.leading = -n(1); tlm = mul([1, 0, 0, 1, n(2), n(1)], tlm); tm = tlm; }
      else if (o === 'Tm') { tlm = [n(6), n(5), n(4), n(3), n(2), n(1)]; tm = tlm; }
      else if (o === 'T*') { tlm = mul([1, 0, 0, 1, 0, -gs.leading], tlm); tm = tlm; }
      else if (o === 'Tj' || o === 'TJ') show(operands[operands.length - 1]);
      else if (o === "'") { tlm = mul([1, 0, 0, 1, 0, -gs.leading], tlm); tm = tlm; show(operands[operands.length - 1]); }
      else if (o === '"') {
        gs.wordSpace = n(3); gs.charSpace = n(2);
        tlm = mul([1, 0, 0, 1, 0, -gs.leading], tlm); tm = tlm; show(operands[operands.length - 1]);
      } else if (o === 'Do') {
        const name = operands[operands.length - 1] && operands[operands.length - 1].name;
        const xo = reader.value(res.XObject) || {};
        const ref = xo[name];
        const xnum = ref && ref.ref != null ? ref.ref : ref;
        const xd = xnum ? reader.dict(xnum) : null;
        const st2 = xd && xd.Subtype && xd.Subtype.name;
        if (st2 === 'Image') {
          const m = gs.ctm;
          images.push({
            name, ref: xnum, matrix: m.slice(), x: m[4], y: m[5],
            w: Math.abs(m[0]) || Math.abs(m[2]), h: Math.abs(m[3]) || Math.abs(m[1]),
            dict: xd, page: page.num,
          });
        } else if (st2 === 'Form' && xnum) {
          const mx = reader.value(xd.Matrix);
          const formCtm = Array.isArray(mx) ? mul(gs.ctm, mx.map((v) => Number(reader.value(v)))) : gs.ctm;
          const formRes = xd.Resources ? reader.resourcesFor({ Resources: xd.Resources }) : res;
          await collect(xnum, formCtm, depth + 1, formRes);
        }
      } else if (PAINT_OPS.has(o)) {
        shapes[o] = (shapes[o] || 0) + 1;
      }
      operands = [];
    }
  };

  const contentsVal = page.dict.Contents;
  const refs = [];
  const cval = reader.value(contentsVal);
  if (contentsVal && contentsVal.ref != null) refs.push(contentsVal.ref);
  else if (Array.isArray(cval)) {
    for (const c of cval) {
      if (c && c.ref != null) refs.push(c.ref);
    }
  } else if (Array.isArray(contentsVal)) {
    for (const c of contentsVal) if (c && c.ref != null) refs.push(c.ref);
  }
  for (const r of refs) await collect(r, IDENT, 0, resources);

  return {
    width: box.w, height: box.h, rotate, x0: box.x, y0: box.y,
    items, images, glyphs, shapes,
    fontNames: [...new Set(items.map((i) => i.font))],
  };
}

/** Full document: every page with positioned content. */
export async function extractPositioned(buf, opts = {}) {
  const reader = new PDFReader(buf);
  const pages = reader.pages();
  const out = [];
  for (const page of pages) {
    try {
      out.push(await interpretPage(reader, page, opts));
    } catch (err) {
      out.push({ width: 612, height: 792, rotate: 0, items: [], images: [], glyphs: 0, shapes: {}, error: err.message });
    }
  }
  return { pages: out, reader };
}

/* ── line / paragraph assembly for DOCX ───────────────────────── */

/**
 * Group text runs into lines, then into paragraphs.
 * Returns [{ x, y, size, text, runs: [{text,bold,italic}], align }]
 */
export function assembleLines(page, opts = {}) {
  const items = page.items
    .filter((i) => i.text && i.text.trim() !== '' && i.size >= 1 && Math.abs(i.dir) < 0.35)
    .slice()
    .sort((a, b) => (b.y - a.y) || (a.x - b.x));

  const raw = [];
  for (const it of items) {
    const tol = Math.max(1.5, it.size * 0.45);
    let line = null;
    for (let i = raw.length - 1; i >= 0 && i >= raw.length - 4; i--) {
      if (Math.abs(raw[i].y - it.y) <= tol) { line = raw[i]; break; }
    }
    if (!line) { line = { y: it.y, x: it.x, size: it.size, parts: [], right: it.x }; raw.push(line); }
    line.parts.push(it);
    line.right = Math.max(line.right, it.x + (it.w || 0));
    line.size = Math.max(line.size, it.size);
  }

  const lines = [];
  for (const line of raw) {
    line.parts.sort((a, b) => a.x - b.x);
    let text = '', runs = [], prev = null;
    for (const p of line.parts) {
      const gap = prev ? p.x - prev.right : 0;
      const spaceW = Math.max(1, p.size * 0.18);
      if (prev && gap > spaceW && !/\s$/.test(text) && !/^\s/.test(p.text)) text += ' ';
      const last = runs[runs.length - 1];
      const glue = prev && gap <= spaceW ? '' : ' ';
      if (last && last.bold === p.bold && last.italic === p.italic) last.text += glue + p.text;
      else runs.push({ text: p.text, bold: p.bold, italic: p.italic });
      text += p.text;
      prev = p;
    }
    line.text = text.replace(/\s+/g, ' ').trim();
    line.runs = runs
      .map((r) => ({ ...r, text: r.text.replace(/\s+/g, ' ') }))
      .filter((r) => r.text.trim() !== '');
    if (line.text) lines.push(line);
  }
  lines.sort((a, b) => b.y - a.y);

  /* Merge lines into paragraphs: same left edge, tight vertical gap, and the
     previous line actually reached the end of its measure. */
  const pageW = page.width || 612;
  const paras = [];
  /* The right edge of the text column: the widest line, but never assumed to be
   * the page width (a PDF with narrow paragraphs must still merge its lines). */
  const colRight = Math.max(...lines.map((l) => l.right));
  const lineH = Math.max(...lines.map((l) => l.size), 1) * 1.7;
  for (const line of lines) {
    const prev = paras[paras.length - 1];
    const gap = prev ? prev.lastLine.y - line.y : 1e9;
    const same = prev
      && Math.abs(prev.x - line.x) < Math.max(5, line.size * 0.9)
      && gap > 0.5 && gap < lineH
      && prev.lastRight > colRight - Math.max(6, line.size * 1.2);
    if (same) {
      prev.lines.push(line);
      prev.lastLine = line;
      prev.lastRight = line.right;
      prev.text += ' ' + line.text;
      prev.size = Math.max(prev.size, line.size);
    } else {
      paras.push({ x: line.x, lines: [line], lastLine: line, text: line.text, size: line.size, lastRight: line.right });
    }
  }
  return paras.map((p) => ({
    x: p.x, y: p.lines[0].y, size: p.size, text: p.text,
    runs: mergeRuns(p.lines),
    align: p.x > pageW * 0.28 ? 'center' : 'left',
  }));
}
function mergeRuns(lines) {
  const out = [];
  for (const l of lines) for (const r of l.runs) {
    const last = out[out.length - 1];
    if (last && last.bold === r.bold && last.italic === r.italic) last.text += ' ' + r.text;
    else out.push({ ...r });
  }
  return out.map((r) => ({ ...r, text: r.text.replace(/\s+/g, ' ').trim() })).filter((r) => r.text);
}
