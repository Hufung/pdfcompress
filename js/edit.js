/* CASCADE Edit — pure-JS PDF page operations.
 * Reuses the byte-level object scanner from cascade.js. Every operation
 * preserves all object bodies verbatim and only rewrites the specific
 * dictionary keys it must (Kids / Rotate / MediaBox), then rebuilds a classic
 * xref. No third-party library, no DOM.
 */
import {
  bytesToLatin, latinToBytes, concatBytes, scanObjects, compressPDF,
} from './cascade.js';

/* ── low-level dictionary helpers ─────────────────────────────── */

function findDictEnd(buf, start) {
  if (buf[start] !== 60 || buf[start + 1] !== 60) return -1;
  let i = start + 2, depth = 1;
  while (i < buf.length && depth) {
    if (buf[i] === 60 && buf[i + 1] === 60) { depth++; i += 2; continue; }
    if (buf[i] === 62 && buf[i + 1] === 62) { depth--; i += 2; continue; }
    if (buf[i] === 40) { // literal string
      i++; let d = 1;
      while (i < buf.length && d) { if (buf[i] === 92) { i += 2; continue; } if (buf[i] === 40) d++; else if (buf[i] === 41) d--; i++; }
      continue;
    }
    i++;
  }
  return i;
}

function dictSpan(o) {
  const s = o.bodyStart + (o.body[0] === 32 ? 1 : 0);
  // skip whitespace properly
  let i = o.bodyStart;
  while (i < o.body.length && /\s/.test(String.fromCharCode(o.body[i]))) i++;
  const e = findDictEnd(o.body, i);
  return { s: o.bodyStart + i, e: o.bodyStart + e };
}

/* Get the object number of the document root and the Pages tree. */
function findRoot(objects, buf) {
  const tail = bytesToLatin(buf.subarray(Math.max(0, buf.length - 4096)));
  // Use the LAST /Root in the tail: a merged document can contain earlier
  // catalogs whose /Root also appears before the final trailer.
  let m, last = null;
  const re = /\/Root\s+(\d+)\s+(\d+)\s+R/g;
  while ((m = re.exec(tail))) last = m;
  if (last) return objects.find((o) => o.num === Number(last[1]));
  return objects.find((o) => /\/Type\s*\/Catalog/.test(o.dictText));
}
function findPages(objects, root) {
  const m = /\/Pages\s+(\d+)\s+\d+\s+R/.exec(root.dictText);
  if (!m) return null;
  return objects.find((o) => o.num === Number(m[1]));
}

/* Recursively flatten the page tree, following /Kids. */
export function readPages(buf) {
  const objects = scanObjects(buf);
  const root = findRoot(objects, buf);
  if (!root) throw new Error('No catalog found');
  const pagesNode = findPages(objects, root);
  if (!pagesNode) throw new Error('No page tree found');
  const pages = [];
  function walk(node, depth) {
    if (depth > 32) return;
    const kids = /\/Kids\s*\[([^\]]*)\]/.exec(node.dictText);
    if (!kids) return;
    const refs = [...kids[1].matchAll(/(\d+)\s+(\d+)\s+R/g)].map((m) => ({ num: Number(m[1]), gen: Number(m[2]) }));
    for (const r of refs) {
      const obj = objects.find((o) => o.num === r.num);
      if (!obj) continue;
      if (/\/Type\s*\/Pages/.test(obj.dictText)) {
        walk(obj, depth + 1);
      } else if (/\/Type\s*\/Page(?![s])/.test(obj.dictText)) {
        const rot = /\/Rotate\s+(-?\d+)/.exec(obj.dictText);
        const mb = /\/MediaBox\s*\[([^\]]+)\]/.exec(obj.dictText);
        pages.push({
          num: obj.num, gen: obj.gen,
          rotate: rot ? Number(rot[1]) : 0,
          mediaBox: mb ? mb[1].trim().split(/\s+/).map(Number) : [0, 0, 612, 792],
        });
      }
    }
  }
  walk(pagesNode, 0);
  return { objects, root, pagesNode, pages };
}

/* ── serialiser: rebuild xref from a map of num -> body bytes ──── */

function serialise(objects, bodies, rootRef, extra = '') {
  const out = [];
  let pos = 0;
  const offsets = new Map();
  const push = (b) => { out.push(b); pos += b.length; };
  push(latinToBytes('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n'));
  for (const o of objects) {
    const body = bodies.get(o.num);
    if (body == null) continue;
    offsets.set(o.num, pos);
    push(latinToBytes(`${o.num} ${o.gen} obj\n`));
    push(body);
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
  push(latinToBytes(`trailer\n<< /Size ${maxNum + 1} /Root ${rootRef.num} ${rootRef.gen} R${extra} >>\nstartxref\n${xrefPos}\n%%EOF\n`));
  return concatBytes(...out);
}

/* Rebuild the body map from the original file. Strip ONLY the trailing
 * `endobj` — the `endstream` marker is part of the stream object and must be
 * kept, otherwise readers see a truncated stream and throw syntax errors. */
function baseBodies(buf, objects) {
  const bodies = new Map();
  for (const o of objects) {
    let t = bytesToLatin(o.body).replace(/\s*endobj\s*$/, '');
    bodies.set(o.num, latinToBytes(t));
  }
  return bodies;
}

/* Find the top-level Pages node's Kids array and replace it. */
function rewriteKids(bodyBytes, kidsText) {
  let t = bytesToLatin(bodyBytes);
  t = t.replace(/\/Kids\s*\[[^\]]*\]/, '/Kids [' + kidsText + ']');
  t = t.replace(/\/Count\s+\d+/, '/Count ' + (kidsText.match(/\d+\s+\d+\s+R/g) || []).length);
  return latinToBytes(t);
}

/* ── public operations ────────────────────────────────────────── */

/** Reorder / delete pages. `order` is an array of page indices into the
 * original pages list; omitted indices are deleted. */
export function applyPageOrder(buf, order, opts = {}) {
  const { objects, root, pagesNode, pages } = readPages(buf);
  const bodies = baseBodies(buf, objects);
  const kids = order.map((i) => {
    const p = pages[i];
    if (!p) throw new Error('bad page index ' + i);
    return `${p.num} ${p.gen} R`;
  }).join(' ');
  bodies.set(pagesNode.num, rewriteKids(bodies.get(pagesNode.num), kids));
  return serialise(objects, bodies, { num: root.num, gen: root.gen });
}

/** Rotate the given page indices by `deg` (absolute value 0/90/180/270). */
export function rotatePages(buf, indices, deg) {
  const { objects, root, pages } = readPages(buf);
  const bodies = baseBodies(buf, objects);
  for (const i of indices) {
    const p = pages[i];
    if (!p) continue;
    let t = bytesToLatin(bodies.get(p.num));
    const next = ((p.rotate + deg) % 360 + 360) % 360;
    if (/\/Rotate\s+-?\d+/.test(t)) t = t.replace(/\/Rotate\s+-?\d+/, '/Rotate ' + next);
    else t = t.replace('<<', '<< /Rotate ' + next);
    bodies.set(p.num, latinToBytes(t));
  }
  return serialise(objects, bodies, { num: root.num, gen: root.gen });
}

/** Extract only the listed page indices into a new PDF. */
export function extractPages(buf, indices) {
  return applyPageOrder(buf, indices);
}

/** Merge several PDFs into one. Objects are renumbered with disjoint ranges
 * and each source page tree is repointed at the new catalog. */
export function mergePDFs(buffers) {
  if (!buffers.length) throw new Error('no PDFs to merge');
  let nextNum = 1;
  const allObjects = [];      // { num, gen, body }
  const pageRefs = [];        // "N G R" strings in merge order
  for (const input of buffers) {
    const buf = input instanceof Uint8Array ? input : new Uint8Array(input);
    const { objects, pages } = readPages(buf);
    const bodies = baseBodies(buf, objects);
    const remap = new Map();
    const base = nextNum;
    for (const o of objects) {
      remap.set(o.num, nextNum);
      nextNum++;
    }
    // rewrite all "N G R" references inside each body
    const rewritten = new Map();
    for (const [num, body] of bodies) {
      let t = bytesToLatin(body);
      t = t.replace(/(\d+)\s+(\d+)\s+R/g, (whole, a, b) => {
        const nn = remap.get(Number(a));
        return nn != null ? `${nn} ${b} R` : whole;
      });
      rewritten.set(remap.get(num), latinToBytes(t));
    }
    for (const [num, body] of rewritten) allObjects.push({ num, gen: 0, body });
    for (const p of pages) pageRefs.push(`${remap.get(p.num)} 0 R`);
  }
  // fresh catalog + pages tree
  const catNum = nextNum++;
  const pagesNum = nextNum++;
  const kids = pageRefs.join(' ');
  allObjects.push({ num: catNum, gen: 0, body: latinToBytes(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`) });
  allObjects.push({ num: pagesNum, gen: 0, body: latinToBytes(`<< /Type /Pages /Count ${pageRefs.length} /Kids [${kids}] >>`) });

  // serialise from a contiguous map
  const out = [];
  let pos = 0;
  const offsets = new Map();
  const push = (b) => { out.push(b); pos += b.length; };
  push(latinToBytes('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n'));
  allObjects.sort((a, b) => a.num - b.num);
  for (const o of allObjects) {
    offsets.set(o.num, pos);
    push(latinToBytes(`${o.num} ${o.gen} obj\n`));
    push(o.body);
    push(latinToBytes('\nendobj\n'));
  }
  const maxNum = Math.max(...allObjects.map((o) => o.num));
  const xrefPos = pos;
  let xref = `xref\n0 ${maxNum + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= maxNum; i++) {
    const off = offsets.get(i);
    xref += off != null ? String(off).padStart(10, '0') + ' 00000 n \n' : '0000000000 00000 f \n';
  }
  push(latinToBytes(xref));
  push(latinToBytes(`trailer\n<< /Size ${maxNum + 1} /Root ${catNum} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`));
  return concatBytes(...out);
}

/** Add a text watermark across every page. Creates one content stream per
 * page and prepends it to /Contents so the watermark sits under the content. */
export async function addWatermark(buf, text, opts = {}) {
  const { objects, root, pages } = readPages(buf);
  const bodies = baseBodies(buf, objects);
  let nextNum = Math.max(...objects.map((o) => o.num)) + 1;
  const fontNum = nextNum++;
  // simple Helvetica font resource
  const fontBody = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';

  for (const p of pages) {
    const body = bodies.get(p.num);
    let t = bytesToLatin(body);
    const mb = /\/MediaBox\s*\[([^\]]+)\]/.exec(t);
    const vals = mb ? mb[1].trim().split(/\s+/).map(Number) : [0, 0, 612, 792];
    const w = vals[2] - vals[0], h = vals[3] - vals[1];
    const esc = String(text).replace(/[\\()]/g, (c) => '\\' + c);
    const size = opts.fontSize || 60;
    // q/Q save-restore, BT/ET bracket the text object; Tm sets position+rotation.
    const content = `q BT /WmF1 ${size} Tf 0.5 0.5 0.5 rg 1 0 0 1 ${(w / 2 - size * esc.length * 0.28).toFixed(1)} ${(h / 2).toFixed(1)} Tm (${esc}) Tj ET Q\n`;
    const contNum = nextNum++;
    bodies.set(contNum, latinToBytes(`<< /Length ${content.length} >>\nstream\n${content}endstream`));

    // Locate the page's /Resources — it may be INLINE (<<...>>) or an
    // INDIRECT reference (e.g. "/Resources 3 0 R"). Add /WmF1 to whichever
    // font dictionary we find.
    let resNum = null, resText = null;
    const inline = /\/Resources\s*(<<[\s\S]*?>>)/.exec(t);
    const indirect = /\/Resources\s+(\d+)\s+\d+\s+R/.exec(t);
    if (inline) {
      resText = inline[1];
    } else if (indirect) {
      resNum = Number(indirect[1]);
      resText = bytesToLatin(bodies.get(resNum) || new Uint8Array());
    }
    if (resText) {
      const fontMap = /\/Font\s*(<<[\s\S]*?>>|\d+\s+\d+\s+R)/.exec(resText);
      let newRes;
      if (fontMap && fontMap[1].startsWith('<<')) {
        // insert before the font map's closing ">>" (keep the existing dict intact)
        const inner = fontMap[1];
        const inserted = inner.slice(0, inner.lastIndexOf('>>')) + ` /WmF1 ${fontNum} 0 R ` + inner.slice(inner.lastIndexOf('>>'));
        newRes = resText.replace(inner, inserted);
      } else if (fontMap) {
        // indirect font map: create a new inline one that inherits by copying
        // is not possible; instead add a second font resource via /Font << /WmF1 >>
        newRes = resText.replace(fontMap[0], `/Font << /WmF1 ${fontNum} 0 R >>`);
      } else {
        newRes = resText.replace('<<', `<< /Font << /WmF1 ${fontNum} 0 R >>`);
      }
      if (resNum != null) bodies.set(resNum, latinToBytes(newRes));
      else t = t.replace(inline[0], '/Resources ' + newRes);
    } else {
      t = t.replace('<<', `<< /Resources << /Font << /WmF1 ${fontNum} 0 R >> >>`);
    }

    // Prepend the watermark stream to /Contents — handle both a single ref
    // and an existing array "[N 0 R ...]".
    const cm = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(t);
    const ca = /\/Contents\s*\[([^\]]*)\]/.exec(t);
    if (cm) {
      t = t.replace(/\/Contents\s+\d+\s+\d+\s+R/, `/Contents [${contNum} 0 R ${cm[1]} 0 R]`);
    } else if (ca) {
      t = t.replace(/\/Contents\s*\[[^\]]*\]/, `/Contents [${contNum} 0 R ${ca[1]}]`);
    } else {
      t = t.replace('<<', `<< /Contents ${contNum} 0 R`);
    }
    bodies.set(p.num, latinToBytes(t));
  }
  bodies.set(fontNum, latinToBytes(fontBody));

  // register the new numbers with empty placeholder objects for serialisation
  for (let n = fontNum; n < nextNum; n++) {
    if (!bodies.has(n)) bodies.set(n, latinToBytes(''));
  }
  // synth object list with all nums up to nextNum-1
  const fake = [...objects];
  const have = new Set(objects.map((o) => o.num));
  for (let n = fontNum; n < nextNum; n++) if (!have.has(n)) fake.push({ num: n, gen: 0, dictText: '', body: new Uint8Array() });
  return serialise(fake, bodies, { num: root.num, gen: root.gen });
}
