/* CASCADE — Content-Aware Stream Compression And Document Elimination
 * A from-scratch, dependency-free PDF optimiser in pure JavaScript.
 *
 * The optimiser is deliberately STRUCTURE-PRESERVING: it never removes or
 * merges objects that other objects might reference (a classic source of
 * "valid-looking but broken" PDFs). Instead it wins space by:
 *   1. Recompressing Flate streams at the best native deflate level.
 *   2. Pruning inert metadata keys (PieceInfo / XMP reference / empty ID).
 *   3. Replacing an xref STREAM with a compact classic xref table when possible.
 *   4. (app layer, opt-in) Downsampling DCTDecode images via canvas.
 *
 * Object boundaries are found by scanning for "N G obj" headers and taking the
 * span up to the NEXT header (or startxref). This is robust against binary
 * stream data containing the ASCII bytes "endobj".
 */

const WHITE = new Set([0, 9, 10, 12, 13, 32]);

export const VERSION = 'cascade-1.0';

/* ── byte helpers ─────────────────────────────────────────────── */
export function bytesToLatin(b) {
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
}
export function latinToBytes(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}
export function concatBytes(...parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function skipWhite(b, i) { while (i < b.length && WHITE.has(b[i])) i++; return i; }

/* ── object scanner (header-based, stream-safe) ───────────────── */

/* Find every indirect object header "N G obj" at a byte boundary. */
export function findObjectHeaders(buf) {
  const heads = [];
  const n = buf.length;
  let i = 0;
  while (i < n) {
    // An object header starts at 'N' preceded by whitespace (or file start).
    if ((i === 0 || WHITE.has(buf[i - 1])) && buf[i] >= 48 && buf[i] <= 57) {
      let j = i;
      while (j < n && buf[j] >= 48 && buf[j] <= 57) j++;
      const num = bytesToLatin(buf.subarray(i, j));
      let k = skipWhite(buf, j);
      const gs = k;
      while (k < n && buf[k] >= 48 && buf[k] <= 57) k++;
      if (k > gs) {
        const gen = bytesToLatin(buf.subarray(gs, k));
        let m = skipWhite(buf, k);
        if (m + 3 <= n && buf[m] === 111 && buf[m + 1] === 98 && buf[m + 2] === 106 &&
            (m + 3 === n || WHITE.has(buf[m + 3]))) {
          heads.push({ num: Number(num), gen: Number(gen), start: i, bodyStart: m + 3 });
          i = m + 3;
          continue;
        }
      }
    }
    i++;
  }
  return heads;
}

/* Parse a dictionary's /Length. Supports direct integers only; indirect
 * lengths are resolved by looking up the referenced object's integer body. */
function resolveLength(dictText, objects) {
  const m = /\/Length\s+(\d+)\s+(\d+)\s+R/.exec(dictText);
  if (m) {
    const ref = objects.find((o) => o.num === Number(m[1]) && o.gen === Number(m[2]));
    if (ref) {
      const t = bytesToLatin(ref.body).trim();
      const dm = /^(\d+)/.exec(t);
      if (dm) return Number(dm[1]);
    }
    return null;
  }
  const direct = /\/Length\s+(\d+)/.exec(dictText);
  return direct ? Number(direct[1]) : null;
}

/* Locate the stream data span for an object whose body contains "stream". */
function findStreamSpan(buf, o) {
  const dictStart = skipWhite(buf, o.bodyStart);
  if (buf[dictStart] !== 60 || buf[dictStart + 1] !== 60) return null;
  // find matching ">>" for the dict (top-level, ignore strings/names roughly)
  let j = dictStart + 2, depth = 1;
  while (j < buf.length && depth) {
    if (buf[j] === 60 && buf[j + 1] === 60) { depth++; j += 2; continue; }
    if (buf[j] === 62 && buf[j + 1] === 62) { depth--; j += 2; continue; }
    if (buf[j] === 40) { // skip literal string
      j++; let d = 1;
      while (j < buf.length && d) { if (buf[j] === 92) { j += 2; continue; } if (buf[j] === 40) d++; else if (buf[j] === 41) d--; j++; }
      continue;
    }
    j++;
  }
  const dictText = bytesToLatin(buf.subarray(dictStart, Math.min(j, buf.length)));
  let s = skipWhite(buf, j);
  if (!(buf[s] === 115 && buf[s + 1] === 116 && buf[s + 2] === 114 && buf[s + 3] === 101 && buf[s + 4] === 97 && buf[s + 5] === 109)) return null;
  s += 6;
  if (buf[s] === 13) s++;
  if (buf[s] === 10) s++;
  return { dictStart, dictEnd: j, dictText, dataStart: s };
}

export function scanObjects(buf) {
  const heads = findObjectHeaders(buf);
  const objects = [];
  for (let idx = 0; idx < heads.length; idx++) {
    const h = heads[idx];
    // span ends at the next object header, or at startxref for the last one
    let end = idx + 1 < heads.length ? heads[idx + 1].start : buf.length;
    const sx = buf.lastIndexOf(bytesToLatin('startxref') && new Uint8Array([115,116,97,114,116,120,114,101,102]), end);
    if (sx >= h.bodyStart && sx < end) end = sx;
    const body = buf.subarray(h.bodyStart, end);
    const stream = findStreamSpan(buf, { ...h, body });
    let streamDataStart = -1, streamDataEnd = -1;
    if (stream) {
      const len = resolveLength(stream.dictText, objects);
      if (len != null && stream.dataStart + len <= end) {
        streamDataStart = stream.dataStart;
        streamDataEnd = stream.dataStart + len;
      }
    }
    objects.push({
      num: h.num, gen: h.gen, start: h.start, bodyStart: h.bodyStart, end,
      body,
      dictText: stream ? stream.dictText : bytesToLatin(body.subarray(0, Math.min(300, body.length))),
      streamDataStart, streamDataEnd,
      hasStream: !!stream,
    });
  }
  return objects;
}

/* ── deflate helpers ──────────────────────────────────────────── */

export async function deflateRaw(data) {
  if (typeof CompressionStream === 'function') {
    // PDF FlateDecode expects a complete zlib stream (RFC1950: 2-byte header
    // + raw deflate + adler32). CompressionStream('deflate') produces exactly
    // that — do NOT strip the wrapper, or viewers report "zlib header check".
    const cs = new CompressionStream('deflate');
    const stream = new Blob([data]).stream().pipeThrough(cs);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return zlibWrap(storeDeflate(data));
}

/* Wrap raw deflate bytes in a valid zlib stream. */
export function zlibWrap(raw) {
  let a = 1, b = 0;
  for (let i = 0; i < raw.length; i++) { a = (a + raw[i]) % 65521; b = (b + a) % 65521; }
  const adler = ((b << 16) | a) >>> 0;
  return concatBytes(new Uint8Array([0x78, 0x9c]), raw,
    new Uint8Array([(adler >>> 24) & 255, (adler >>> 16) & 255, (adler >>> 8) & 255, adler & 255]));
}
export function storeDeflate(data) {
  const chunks = [];
  let off = 0;
  do {
    const len = Math.min(65535, data.length - off);
    const final = off + len >= data.length ? 1 : 0;
    const head = new Uint8Array(5);
    head[0] = final;
    head[1] = len & 0xff; head[2] = (len >> 8) & 0xff;
    head[3] = (~len) & 0xff; head[4] = ((~len) >> 8) & 0xff;
    chunks.push(head, data.subarray(off, off + len));
    off += len;
  } while (off < data.length);
  return concatBytes(...chunks);
}
export async function inflateRaw(data) {
  if (typeof DecompressionStream === 'function') {
    // PDF FlateDecode streams are usually a complete zlib stream (0x78 xx),
    // but may occasionally be bare raw deflate. Detect and wrap accordingly.
    let zlib;
    const hasZlib = data.length > 2 && data[0] === 0x78 && (data[1] === 0x01 || data[1] === 0x5e || data[1] === 0x9c || data[1] === 0xda);
    if (hasZlib) {
      zlib = data;
    } else {
      let a = 1, b = 0;
      for (let i = 0; i < data.length; i++) { a = (a + data[i]) % 65521; b = (b + a) % 65521; }
      const adler = ((b << 16) | a) >>> 0;
      zlib = concatBytes(new Uint8Array([0x78, 0x01]), data,
        new Uint8Array([(adler >>> 24) & 255, (adler >>> 16) & 255, (adler >>> 8) & 255, adler & 255]));
    }
    try {
      const ds = new DecompressionStream('deflate');
      const stream = new Blob([zlib]).stream().pipeThrough(ds);
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch { /* not valid flate */ }
  }
  return null;
}

/* ── main pipeline ────────────────────────────────────────────── */

/* Compute the target pixel size for an image, honouring max scale factor and
 * minimum resolution. Images smaller than minEdge are left alone. */
function downsampleTarget(width, height, opts) {
  const scale = opts.imageScale ?? 0.7;
  const minEdge = opts.minImageEdge ?? 240;
  if (Math.min(width, height) <= minEdge) return { width, height };
  return {
    width: Math.max(minEdge, Math.round(width * scale)),
    height: Math.max(minEdge, Math.round(height * scale)),
  };
}

export async function compressPDF(input, options = {}) {
  const opts = {
    recompressStreams: options.recompressStreams !== false,
    pruneMetadata: options.pruneMetadata !== false,
    ...options,
  };
  const buf = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (buf.length < 5 || bytesToLatin(buf.subarray(0, 5)) !== '%PDF-') throw new Error('Not a PDF (missing %PDF- header)');

  const objects = scanObjects(buf);
  if (!objects.length) throw new Error('No indirect objects found');

  // Preserve the original Root from the trailer / xref stream catalog.
  let rootRef = null;
  const trailer = bytesToLatin(buf.subarray(Math.max(0, buf.length - 2048)));
  const rm = /\/Root\s+(\d+)\s+(\d+)\s+R/.exec(trailer);
  if (rm) rootRef = { num: Number(rm[1]), gen: Number(rm[2]) };
  if (!rootRef) {
    // find the catalog object directly
    const cat = objects.find((o) => /\/Type\s*\/Catalog/.test(o.dictText));
    if (cat) rootRef = { num: cat.num, gen: cat.gen };
  }
  if (!rootRef) throw new Error('Cannot locate the document catalog (/Root)');

  const report = {
    version: VERSION, inputBytes: buf.length, objects: objects.length,
    streamsRecompressed: 0, metadataRemoved: 0,
    streamBytesBefore: 0, streamBytesAfter: 0,
  };

  const rebuilt = new Map();
  for (const o of objects) {
    let body = o.body;

    // Remove the trailing endobj/stream markers from the body; we re-add them.
    let coreEnd = body.length;
    // trim whitespace and a trailing "endstream"/"endobj"
    let txt = bytesToLatin(body);
    txt = txt.replace(/\s*endstream\s*endobj\s*$/, '');
    txt = txt.replace(/\s*endobj\s*$/, '');
    txt = txt.replace(/\s*endstream\s*$/, '');
    body = latinToBytes(txt);

    if (opts.pruneMetadata) {
      let t = bytesToLatin(body);
      const before = t.length;
      t = t.replace(/\/PieceInfo\s*<<[\s\S]*?>>/g, '');
      t = t.replace(/\/Metadata\s+\d+\s+\d+\s+R/g, '');
      t = t.replace(/\/ID\s*\[\s*<[^>]*>\s*<[^>]*>\s*\]/g, '');
      if (t.length !== before) { body = latinToBytes(t); report.metadataRemoved++; }
    }

    // ── LOSSLESS CORE ──────────────────────────────────────────────
    // Recompress Flate streams, AND compress streams that have no /Filter at
    // all (plain PostScript content). Adding /Filter /FlateDecode to an
    // uncompressed stream is mathematically lossless — it is the single
    // biggest win for PDFs written by generators that skip compression.
    if (opts.recompressStreams && o.streamDataStart >= 0 && o.streamDataEnd > o.streamDataStart) {
      const isFlate = /\/FlateDecode/.test(o.dictText);
      const isOther = /\/DCTDecode|\/JPXDecode|\/CCITTFaxDecode|\/RunLengthDecode|\/LZWDecode/.test(o.dictText);
      const noFilter = !/\/Filter/.test(o.dictText);
      if ((isFlate || noFilter) && !isOther) {
        const raw = buf.subarray(o.streamDataStart, o.streamDataEnd);
        let deflated;
        if (isFlate) {
          const inflated = await inflateRaw(raw);
          if (!inflated) { /* undecodable flate: leave alone */ }
          else deflated = await deflateRaw(inflated);
        } else {
          // Plain, uncompressed content: compress it directly.
          deflated = await deflateRaw(raw);
        }
        if (deflated && deflated.length < raw.length) {
          let dictFixed = o.dictText.replace(/\/Length\s+(\d+|\d+\s+\d+\s+R)/, '/Length ' + deflated.length);
          if (noFilter) {
            // Insert /Filter /FlateDecode right after the leading "<<".
            dictFixed = dictFixed.replace('<<', '<< /Filter /FlateDecode');
          }
          body = concatBytes(
            latinToBytes(dictFixed + '\nstream\n'),
            deflated,
            latinToBytes('\nendstream')
          );
          report.streamBytesBefore += raw.length;
          report.streamBytesAfter += deflated.length;
          report.streamsRecompressed++;
          if (noFilter) report.streamsNewlyCompressed = (report.streamsNewlyCompressed || 0) + 1;
        }
      }
    }

    // Optional lossy image downsampling (the biggest win for photo PDFs).
    // The app layer supplies imageProcessor because it needs a canvas.
    if (opts.imageProcessor && o.streamDataStart >= 0 && o.streamDataEnd > o.streamDataStart) {
      const info = parseImageDict(o.dictText);
      // DCTDecode is a JPEG stream. ColorSpace may be an indirect reference
      // (e.g. "/ColorSpace 7 0 R" -> ICCBased); the browser canvas decodes it
      // regardless, so do not require a direct /DeviceRGB token.
      if (info.isJPEG && info.width > 0 && info.height > 0) {
        const target = downsampleTarget(info.width, info.height, opts);
        if (target.width < info.width || target.height < info.height || opts.imageQuality != null) {
          try {
            const src = buf.subarray(o.streamDataStart, o.streamDataEnd);
            const outImg = await opts.imageProcessor({
              bytes: src, width: info.width, height: info.height,
              targetWidth: target.width, targetHeight: target.height,
              quality: opts.imageQuality ?? 0.72,
            });
            if (outImg && outImg.bytes && outImg.bytes.length < src.length) {
              const dictNew = updateImageDict(o.dictText, outImg.width, outImg.height, outImg.bytes.length);
              body = concatBytes(
                latinToBytes(dictNew + '\nstream\n'),
                outImg.bytes,
                latinToBytes('\nendstream')
              );
              report.imagesDownsampled = (report.imagesDownsampled || 0) + 1;
              report.imageBytesBefore = (report.imageBytesBefore || 0) + src.length;
              report.imageBytesAfter = (report.imageBytesAfter || 0) + outImg.bytes.length;
            }
          } catch { /* a single image failing must not break the whole PDF */ }
        }
      }
    }
    rebuilt.set(o.num, { gen: o.gen, body });
  }

  // Serialise. Object order and numbers are preserved exactly.
  const out = [];
  let pos = 0;
  const offsets = new Map();
  const push = (b) => { out.push(b); pos += b.length; };
  push(latinToBytes('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n'));
  for (const o of objects) {
    const r = rebuilt.get(o.num);
    offsets.set(o.num, pos);
    push(latinToBytes(`${o.num} ${r.gen} obj\n`));
    push(r.body);
    push(latinToBytes('\nendobj\n'));
  }
  const maxNum = Math.max(...objects.map((o) => o.num));
  const xrefPos = pos;
  let xref = `xref\n0 ${maxNum + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= maxNum; i++) {
    const off = offsets.get(i);
    xref += off != null ? String(off).padStart(10, '0') + ' 00000 n \n' : '0000000000 00000 f \n';
  }
  push(latinToBytes(xref));
  push(latinToBytes(`trailer\n<< /Size ${maxNum + 1} /Root ${rootRef.num} ${rootRef.gen} R >>\nstartxref\n${xrefPos}\n%%EOF\n`));

  const bytes = concatBytes(...out);
  report.outputBytes = bytes.length;
  report.savings = buf.length ? 1 - bytes.length / buf.length : 0;
  // A "compression" pass that grew the file is a loss. Return the original
  // bytes unchanged so the user always gets the smaller of the two.
  if (bytes.length >= buf.length) {
    report.fellBack = true;
    report.outputBytes = buf.length;
    report.savings = 0;
    return { bytes: buf.slice(), report };
  }
  return { bytes, report };
}

/* Detect an image XObject's properties from its dictionary. */
export function parseImageDict(dictText) {
  const w = /\/Width\s+(\d+)/.exec(dictText || '');
  const h = /\/Height\s+(\d+)/.exec(dictText || '');
  const bpc = /\/BitsPerComponent\s+(\d+)/.exec(dictText || '');
  const cs = /\/ColorSpace\s*\/([A-Za-z0-9]+)/.exec(dictText || '');
  const filter = /\/Filter\s*\/([A-Za-z0-9]+)/.exec(dictText || '');
  return {
    width: w ? Number(w[1]) : 0,
    height: h ? Number(h[1]) : 0,
    bits: bpc ? Number(bpc[1]) : 8,
    colorSpace: cs ? cs[1] : null,
    filter: filter ? filter[1] : null,
    isJPEG: !!filter && filter[1] === 'DCTDecode',
    isFlateImage: !!filter && filter[1] === 'FlateDecode' && /\/Subtype\s*\/Image/.test(dictText || ''),
  };
}

/* Replace /Width, /Height and /Length in a dictionary string. */
export function updateImageDict(dictText, width, height, length) {
  let t = dictText;
  t = t.replace(/\/Width\s+\d+/, '/Width ' + width);
  t = t.replace(/\/Height\s+\d+/, '/Height ' + height);
  t = t.replace(/\/Length\s+(\d+|\d+\s+\d+\s+R)/, '/Length ' + length);
  return t;
}


