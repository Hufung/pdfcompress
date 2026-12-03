/* CASCADE Convert — the document interchange layer.
 *
 *   PDF  → DOCX   positioned text runs rebuilt into real paragraphs, styles,
 *                 alignment, bold/italic and embedded images.
 *   PDF  → images embedded JPEGs at native resolution (+ optional page render
 *                 through pdf.js when the browser has it).
 *   DOCX → blocks  paragraphs, headings, lists, tables, and inline images.
 *   DOCX → PDF     laid out with the from-scratch writer in pdfwrite.js.
 *
 * Everything here is pure JavaScript; the only optional dependency is pdf.js,
 * which is fetched on demand and only for full-page rendering.
 */

import { inflateRaw, concatBytes } from './cascade.js';
import { extractPositioned, assembleLines, PDFReader } from './pdftext.js';
import { encodePNG, PDFDoc, parseJPEG, parsePNG } from './pdfwrite.js';

export const CONVERT_VERSION = 'cascade-convert-2.0';
export const PDFJS_VERSION = '4.10.38';

const enc = new TextEncoder(), dec = new TextDecoder('utf-8');
const utf8 = (s) => enc.encode(s);
const u16le = (b, o) => b[o] | (b[o + 1] << 8);
const u32le = (b, o) => (b[o] >>> 0) + (b[o + 1] << 8) + (b[o + 2] << 16) + ((b[o + 3] << 24) >>> 0);
const u32be = (b, o) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
const u16be = (b, o) => (b[o] << 8) | b[o + 1];
function u16w(b, o, v) { b[o] = v & 255; b[o + 1] = (v >> 8) & 255; }
function u32w(b, o, v) { b[o] = v & 255; b[o + 1] = (v >> 8) & 255; b[o + 2] = (v >> 16) & 255; b[o + 3] = (v >>> 24) & 255; }
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (~c) >>> 0;
}

/* ── ZIP writer: stored entries (DOCX readers accept store + Deflate) ── */

function zipLocal(name, data) {
  const nb = utf8(name), h = new Uint8Array(30 + nb.length);
  h.set([0x50, 0x4b, 3, 4]); u16w(h, 6, 0); u16w(h, 8, 0); u16w(h, 10, 0);
  u32w(h, 14, crc32(data)); u32w(h, 18, data.length); u32w(h, 22, data.length);
  u16w(h, 26, nb.length); h.set(nb, 30);
  return concatBytes(h, data);
}
export function zipFile(files) {
  const parts = [], central = [];
  let offset = 0;
  for (const [name, data] of files) {
    const local = zipLocal(name, data);
    parts.push(local);
    const nb = utf8(name), c = new Uint8Array(46 + nb.length);
    c.set([0x50, 0x4b, 1, 2]); u16w(c, 4, 20); u16w(c, 6, 20);
    u32w(c, 16, crc32(data)); u32w(c, 20, data.length); u32w(c, 24, data.length);
    u16w(c, 28, nb.length); u32w(c, 42, offset); c.set(nb, 46);
    central.push(c); offset += local.length;
  }
  const cd = concatBytes(...central), end = new Uint8Array(22);
  end.set([0x50, 0x4b, 5, 6]); u16w(end, 8, files.length); u16w(end, 10, files.length);
  u32w(end, 12, cd.length); u32w(end, 16, offset);
  return concatBytes(...parts, cd, end);
}

/* ── ZIP reader: central directory (handles data descriptors) ─── */

async function unzip(buf) {
  const out = new Map();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) {
    if (u32le(buf, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a ZIP archive');
  const count = u16le(buf, eocd + 8);
  let p = u32le(buf, eocd + 16);
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (u32le(buf, p) !== 0x02014b50) break;
    const method = u16le(buf, p + 10), compSize = u32le(buf, p + 20);
    const nameLen = u16le(buf, p + 28), extraLen = u16le(buf, p + 30), commentLen = u16le(buf, p + 32);
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nameLen));
    const localOff = u32le(buf, p + 42);
    const lnameLen = u16le(buf, localOff + 26), lextraLen = u16le(buf, localOff + 28);
    const start = localOff + 30 + lnameLen + lextraLen;
    let data = buf.subarray(start, start + compSize);
    if (method === 8) data = (await inflateRaw(data)) || data;
    out.set(name, data);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/* ── XML helpers ──────────────────────────────────────────────── */

const xmlEscape = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  // Control characters are illegal in XML 1.0 and make Word report a corrupt file.
  .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '');
const xmlDecode = (s) => String(s)
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/* ── DOCX package parts ───────────────────────────────────────── */

const EMU_PER_PT = 12700;

function docxStyles(defs) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri" w:eastAsia="SimSun"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault>
<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
${defs.headings.map((h) => `<w:style w:type="paragraph" w:styleId="Heading${h.level}"><w:name w:val="heading ${h.level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
<w:pPr><w:keepNext/><w:spacing w:before="${h.before}" w:after="${h.after}"/><w:outlineLvl w:val="${h.level - 1}"/></w:pPr>
<w:rPr><w:b/><w:color w:val="${h.color}"/><w:sz w:val="${h.sz}"/><w:szCs w:val="${h.sz}"/></w:rPr></w:style>`).join('\n')}
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="720"/><w:contextualSpacing/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="720"/></w:pPr><w:rPr><w:i/><w:color w:val="444444"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="DocCaption"><w:name w:val="Caption"/><w:basedOn w:val="Normal"/><w:rPr><w:sz w:val="18"/><w:i/><w:color w:val="555555"/></w:rPr></w:style>
</w:styles>`;
}

const DOCX_NUMBERING = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>
<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr><w:rPr><w:rFonts w:ascii="Symbol" w:hAnsi="Symbol"/></w:rPr></w:lvl>
<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="○"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1440" w:hanging="360"/></w:pPr></w:lvl>
</w:abstractNum>
<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>
<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl>
</w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`;

function docxContentTypes(hasImages) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
${hasImages ? '<Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="jpg" ContentType="image/jpeg"/><Default Extension="png" ContentType="image/png"/><Default Extension="gif" ContentType="image/gif"/>' : ''}
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`;
}
const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`;
const DOC_SETTINGS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:zoom w:percent="100"/><w:defaultTabStop w:val="720"/><w:characterSpacingControl w:val="doNotCompress"/>
<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat>
</w:settings>`;

function coreProps(title, pages) {
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<dc:title>${xmlEscape(title || 'Converted document')}</dc:title><dc:creator>CASCADE Studio</dc:creator>
<cp:lastModifiedBy>CASCADE Studio</cp:lastModifiedBy>
<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created>
<dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified>
<cp:revision>1</cp:revision></cp:coreProperties>`;
}
const APP_PROPS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>CASCADE Studio</Application><AppVersion>2.0</AppVersion></Properties>`;

/** Strip a list marker off the first run and drop runs that became empty. */
function trimLead(runs, re) {
  const out = runs.map((r) => ({ ...r }));
  if (!out.length) return out;
  out[0].text = out[0].text.replace(re, '');
  return out.filter((r) => r.text !== '');
}

/* ── PDF → DOCX ───────────────────────────────────────────────── */

/**
 * Convert a PDF into a Word document.
 * opts: { title, pageSize:{w,h}, keepPageBreaks=true, maxImages=200, onProgress }
 */
export async function pdfToDocx(buf, opts = {}) {
  const { pages } = await extractPositioned(buf);
  if (!pages.length) throw new Error('no pages found in this PDF');

  const allSizes = [];
  for (const p of pages) for (const it of p.items) if (it.size > 0) allSizes.push(it.size);
  allSizes.sort((a, b) => a - b);
  const bodySize = allSizes.length ? allSizes[Math.floor(allSizes.length * 0.55)] : 11;

  const rels = [], media = [];
  let imgId = 1, docPrId = 1, imgCount = 0;
  const body = [];

  const runXml = (r) => {
    const rPr = `${r.bold ? '<w:b/>' : ''}${r.italic ? '<w:i/>' : ''}`
      + (r.size ? `<w:sz w:val="${Math.max(2, Math.round(r.size * 2))}"/><w:szCs w:val="${Math.max(2, Math.round(r.size * 2))}"/>` : '');
    const props = rPr ? `<w:rPr>${rPr}</w:rPr>` : '';
    return `<w:r>${props}<w:t xml:space="preserve">${xmlEscape(r.text)}</w:t></w:r>`;
  };
  const paraXml = (runs, pPr) => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${runs.map(runXml).join('')}</w:p>`;

  for (let pi = 0; pi < pages.length; pi++) {
    const page = pages[pi];
    if (opts.onProgress) opts.onProgress((pi + 1) / pages.length);
    const paras = assembleLines(page);

    /* Drawings in the PDF often synthesise bullets as literal characters; turn
     * them back into real Word list paragraphs so the list survives editing. */
    const BULLET = /^\s*[•·●○▪▫‣⁃∙)\-–—]\s+(?=\S)/;
    const NUMBERED = /^\s*(\d{1,3})[.)]\s+(?=\S)/;

    for (const para of paras) {
      const rel = bodySize > 0 ? para.size / bodySize : 1;
      const boldAll = para.runs.length && para.runs.every((r) => r.bold);
      let style = null;
      if (rel >= 1.55) style = 'Heading1';
      else if (rel >= 1.3) style = 'Heading2';
      else if (rel >= 1.14) style = 'Heading3';
      else if (rel >= 1.04 && boldAll) style = 'Heading4';
      let runs = para.runs.length ? para.runs : [{ text: para.text }];
      let listId = null;
      if (!style) {
        const first = runs[0] ? runs[0].text : '';
        if (BULLET.test(first)) {
          listId = 1;
          runs = trimLead(runs, BULLET);
        } else if (NUMBERED.test(first)) {
          listId = 2;
          runs = trimLead(runs, NUMBERED);
        }
      }
      const pPr = [
        style ? `<w:pStyle w:val="${style}"/>` : (listId ? '<w:pStyle w:val="ListParagraph"/>' : ''),
        listId ? `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${listId}"/></w:numPr>` : '',
        para.align === 'center' && !listId ? '<w:jc w:val="center"/>' : '',
      ].join('');
      body.push(paraXml(runs.map((r) => ({ ...r, size: style ? 0 : para.size })), pPr));
    }

    /* Images: keep them on their own paragraph, sized from their placement. */
    if (imgCount < (opts.maxImages ?? 200)) {
      const imgs = page.images.slice().sort((a, b) => (b.y - a.y) || (a.x - b.x));
      for (const im of imgs) {
        const info = await extractImageObject(new PDFReader(buf), im.ref);
        if (!info) continue;
        const ext = info.ext, name = `image${imgId}.${ext}`;
        media.push([`word/media/${name}`, info.bytes]);
        rels.push(`<Relationship Id="rId${imgId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${name}"/>`);
        // Placement size in points → EMU; fall back to native size at 96 dpi.
        let cx = Math.abs(im.w), cy = Math.abs(im.h);
        if (!cx || !cy || !isFinite(cx) || !isFinite(cy)) { cx = info.w * 0.75; cy = info.h * 0.75; }
        const maxW = (page.width || 595) - 90;
        if (cx > maxW) { cy *= maxW / cx; cx = maxW; }
        const ex = Math.round(cx * EMU_PER_PT), ey = Math.round(cy * EMU_PER_PT);
        body.push(`<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${ex}" cy="${ey}"/><wp:docPr id="${docPrId++}" name="${name}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="0" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId${imgId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${ex}" cy="${ey}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`);
        imgId++; imgCount++;
      }
    }
    if (opts.keepPageBreaks !== false && pi < pages.length - 1) {
      body.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
    }
  }

  const first = pages[0] || {};
  const sect = `<w:sectPr><w:pgSz w:w="${Math.round((first.width || 595) / 72 * 1440)}" w:h="${Math.round((first.height || 842) / 72 * 1440)}"/>`
    + `<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`;
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>
${body.join('\n')}
${sect}</w:body></w:document>`;

  const headings = [
    { level: 1, sz: 40, before: 240, after: 120, color: '1F3864' },
    { level: 2, sz: 30, before: 200, after: 100, color: '2E5496' },
    { level: 3, sz: 26, before: 160, after: 80, color: '2F5496' },
    { level: 4, sz: 24, before: 140, after: 70, color: '3B4A5F' },
  ];
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId0" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>
<Relationship Id="rIdN" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
${rels.join('\n')}
</Relationships>`;

  const bytes = zipFile([
    ['[Content_Types].xml', utf8(docxContentTypes(media.length > 0))],
    ['_rels/.rels', utf8(ROOT_RELS)],
    ['word/document.xml', utf8(documentXml)],
    ['word/_rels/document.xml.rels', utf8(docRels)],
    ['word/styles.xml', utf8(docxStyles({ headings }))],
    ['word/numbering.xml', utf8(DOCX_NUMBERING)],
    ['word/settings.xml', utf8(DOC_SETTINGS)],
    ['docProps/core.xml', utf8(coreProps(opts.title, pages.length))],
    ['docProps/app.xml', utf8(APP_PROPS)],
    ...media,
  ]);
  return {
    bytes,
    pages: pages.length,
    images: imgCount,
    paragraphs: body.length,
    glyphs: pages.reduce((a, p) => a + p.glyphs, 0),
  };
}

/* ── PDF → images (native embedded images) ────────────────────── */

/**
 * Decode one image XObject into bytes a browser/Word can open.
 * Returns { bytes, ext, w, h } or null when the filter is unsupported.
 */
export async function extractImageObject(reader, ref) {
  const num = ref && ref.ref != null ? ref.ref : ref;
  const dict = reader.dict(num);
  if (!dict) return null;
  const subtype = dict.Subtype && dict.Subtype.name;
  if (subtype !== 'Image') return null;
  const w = Number(reader.value(dict.Width)) || 0;
  const h = Number(reader.value(dict.Height)) || 0;
  const bpc = Number(reader.value(dict.BitsPerComponent)) || 8;
  if (!w || !h) return null;
  const filter = reader.value(dict.Filter);
  const filters = Array.isArray(filter)
    ? filter.map((f) => (f && f.name) || f)
    : filter && filter.name ? [filter.name] : filter ? [filter] : [];
  const st = await reader.stream(num);
  if (!st) return null;
  const data = st.bytes;

  if (filters[filters.length - 1] === 'DCTDecode') {
    return { bytes: new Uint8Array(data), ext: 'jpg', w, h };
  }
  if (filters.length && filters.some((f) => ['JPXDecode', 'CCITTFaxDecode', 'LZWDecode', 'JBIG2Decode'].includes(f))) {
    return null;
  }
  /* Uncompressed or Flate: expand to 8-bit RGB(A) and encode a PNG. */
  const cs = reader.value(dict.ColorSpace);
  const csName = typeof cs === 'string' ? cs : cs && cs.name;
  let channels = 3, palette = null;
  if (csName === 'DeviceGray' || csName === 'G') channels = 1;
  else if (csName === 'DeviceCMYK') channels = 4;
  else if (csName === 'DeviceRGB') channels = 3;
  else if (Array.isArray(cs)) {
    const kind = cs[0] && cs[0].name;
    if (kind === 'ICCBased') {
      const icc = reader.value(cs[1]);
      const n = icc && Number(reader.value(icc.N));
      channels = n || 3;
    } else if (kind === 'Indexed' || kind === 'I') {
      const base = reader.value(cs[1]);
      const baseName = typeof base === 'string' ? base : base && base.name;
      const lookup = cs[3] && cs[3].ref != null ? (await reader.stream(cs[3].ref))?.bytes : null;
      if (!lookup) return null;
      palette = { bytes: lookup, base: baseName === 'DeviceGray' ? 1 : baseName === 'DeviceCMYK' ? 4 : 3 };
      channels = 1;
    } else if (kind === 'CalRGB') channels = 3;
    else if (kind === 'CalGray') channels = 1;
  }
  const decode = reader.value(dict.Decode);
  const invert = Array.isArray(decode) && Number(decode[0]) === 1 && Number(decode[1]) === 0;

  // Bit depth: pack to 8 bits per sample.
  const bits = bpc === 8 ? 8 : bpc;
  const raw = data;
  const sampleCount = w * h * channels;
  const pixels8 = new Uint8Array(sampleCount);
  if (bits === 8) {
    if (raw.length < sampleCount) return null;
    pixels8.set(raw.subarray(0, sampleCount));
  } else if (bits === 16) {
    for (let i = 0; i < sampleCount; i++) pixels8[i] = raw[i * 2] || 0;
  } else if (bits === 1 || bits === 2 || bits === 4) {
    const perByte = 8 / bits, mask = (1 << bits) - 1;
    for (let i = 0; i < sampleCount; i++) {
      const byte = raw[Math.floor(i / perByte)];
      const shift = 8 - bits - (i % perByte) * bits;
      pixels8[i] = ((byte >> shift) & mask) * (bits === 1 ? 255 : 255 / mask);
    }
  } else return null;

  const rgb = new Uint8Array(w * h * 3);
  if (palette) {
    for (let i = 0; i < w * h; i++) {
      const idx = pixels8[i], base = palette.base;
      if (base === 1) {
        const v = palette.bytes[idx] || 0; rgb[i * 3] = v; rgb[i * 3 + 1] = v; rgb[i * 3 + 2] = v;
      } else if (base === 3) {
        rgb[i * 3] = palette.bytes[idx * 3] || 0;
        rgb[i * 3 + 1] = palette.bytes[idx * 3 + 1] || 0;
        rgb[i * 3 + 2] = palette.bytes[idx * 3 + 2] || 0;
      } else {
        const c = palette.bytes[idx * 4] / 255, m = palette.bytes[idx * 4 + 1] / 255;
        const y = palette.bytes[idx * 4 + 2] / 255, k = palette.bytes[idx * 4 + 3] / 255;
        rgb[i * 3] = 255 * (1 - c) * (1 - k);
        rgb[i * 3 + 1] = 255 * (1 - m) * (1 - k);
        rgb[i * 3 + 2] = 255 * (1 - y) * (1 - k);
      }
    }
  } else if (channels === 1) {
    for (let i = 0; i < w * h; i++) {
      const v = invert ? 255 - pixels8[i] : pixels8[i];
      rgb[i * 3] = v; rgb[i * 3 + 1] = v; rgb[i * 3 + 2] = v;
    }
  } else if (channels === 4) {
    for (let i = 0; i < w * h; i++) {
      const c = pixels8[i * 4] / 255, m = pixels8[i * 4 + 1] / 255;
      const y = pixels8[i * 4 + 2] / 255, k = pixels8[i * 4 + 3] / 255;
      rgb[i * 3] = 255 * (1 - c) * (1 - k);
      rgb[i * 3 + 1] = 255 * (1 - m) * (1 - k);
      rgb[i * 3 + 2] = 255 * (1 - y) * (1 - k);
    }
  } else {
    rgb.set(pixels8.subarray(0, w * h * 3));
  }

  /* Optional soft mask → alpha channel. */
  let alpha = null;
  const sm = dict.SMask && dict.SMask.ref;
  if (sm) {
    const ms = await extractImageObject(reader, sm);
    if (ms && ms.w === w && ms.h === h) {
      const px = await parsePNG(ms.bytes).catch(() => null);
      if (px) {
        alpha = new Uint8Array(w * h);
        if (px.cs === 'DeviceGray') alpha.set(px.pixels.subarray(0, w * h));
        else for (let i = 0; i < w * h; i++) alpha[i] = px.pixels[i * 3];
      }
    }
  } else if (dict.Mask && dict.Mask.ref != null) {
    const md = reader.dict(dict.Mask.ref);
    if (md && md.Subtype && md.Subtype.name === 'Image') {
      const ms = await extractImageObject(reader, dict.Mask.ref);
      if (ms && ms.w === w && ms.h === h) {
        const px = await parsePNG(ms.bytes).catch(() => null);
        if (px) {
          alpha = new Uint8Array(w * h);
          if (px.cs === 'DeviceGray') alpha.set(px.pixels.subarray(0, w * h));
          else for (let i = 0; i < w * h; i++) alpha[i] = px.pixels[i * 3];
        }
      }
    }
  }
  const png = await encodePNG(w, h, rgb, alpha);
  return { bytes: png, ext: 'png', w, h };
}

/** Every embedded image in the document, in page order. */
export async function pdfToImages(buf, opts = {}) {
  const reader = new PDFReader(buf);
  const pages = reader.pages();
  const out = [];
  for (let pi = 0; pi < pages.length; pi++) {
    const page = pages[pi];
    const info = await (async () => {
      try { return await importInterpret(reader, page); } catch { return null; }
    })();
    const pageW = info ? info.width : 595, pageH = info ? info.height : 842;
    // Collect image XObjects referenced by this page's content (with placement).
    const placements = info ? info.images : [];
    const seen = new Set();
    const list = placements.length
      ? placements
      : [...(reader.value(reader.resourcesFor(page).XObject) || [])].map(([name, ref]) => ({ name, ref: ref.ref != null ? ref.ref : ref, w: 0, h: 0 }));
    for (const p of list) {
      const refNum = p.ref && p.ref.ref != null ? p.ref.ref : p.ref;
      if (seen.has(refNum)) continue;
      seen.add(refNum);
      const img = await extractImageObject(reader, refNum);
      if (!img) continue;
      const dpi = p.w ? Math.round(img.w / (p.w / 72)) : null;
      out.push({
        page: pi + 1, name: p.name || `img${refNum}`, ...img,
        placedW: p.w || 0, placedH: p.h || 0, dpi,
        pageW, pageH,
      });
    }
  }
  return out;
}
async function importInterpret(reader, page) {
  const { interpretPage } = await import('./pdftext.js');
  return interpretPage(reader, page);
}

/* ── optional full-page raster (pdf.js, fetched on demand) ────── */

/**
 * Render every page to PNG/JPEG. Requires pdf.js; it is imported from a CDN the
 * first time this runs so the core tools stay dependency-free and offline-safe.
 * Returns [{ page, name, bytes, ext, w, h }].
 */
export async function renderPages(buf, opts = {}) {
  const scale = opts.scale || 2;
  const type = opts.type === 'jpeg' ? 'image/jpeg' : 'image/png';
  const base = opts.cdnBase || `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}`;
  let pdfjs;
  try {
    pdfjs = await import(/* @vite-ignore */ `${base}/build/pdf.min.mjs`);
  } catch (err) {
    throw new Error('page rendering needs pdf.js and it could not be loaded (offline?) — use "Extract images" instead');
  }
  pdfjs.GlobalWorkerOptions.workerSrc = `${base}/build/pdf.worker.min.mjs`;
  const doc = await pdfjs.getDocument({ data: buf.slice(), useSystemFonts: true, isEvalSupported: false }).promise;
  const out = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    const blob = await new Promise((res) => canvas.toBlob(res, type, opts.quality || 0.92));
    out.push({
      page: i, name: `page-${String(i).padStart(3, '0')}`, ext: type === 'image/jpeg' ? 'jpg' : 'png',
      bytes: new Uint8Array(await blob.arrayBuffer()), w: canvas.width, h: canvas.height,
    });
    page.cleanup();
  }
  await doc.destroy();
  if (opts.onProgress) opts.onProgress(1);
  return out;
}

/* ── DOCX → structured blocks ─────────────────────────────────── */

/**
 * Read a .docx into blocks:
 *   {type:'h1'..'h6'|'p'|'li'|'quote'|'code'|'image'|'table', ...}
 * Bold/italic runs are kept so the PDF writer can reproduce emphasis.
 */
export async function readDocx(buf) {
  const zip = await unzip(buf);
  const doc = zip.get('word/document.xml');
  if (!doc) throw new Error('not a DOCX (no word/document.xml)');
  const xml = dec.decode(doc);
  const relsXml = zip.get('word/_rels/document.xml.rels') ? dec.decode(zip.get('word/_rels/document.xml.rels')) : '';
  const numberingXml = zip.get('word/numbering.xml') ? dec.decode(zip.get('word/numbering.xml')) : '';

  const images = new Map();
  for (const m of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
    const tag = m[0];
    if (!/relationships\/image/.test(tag)) continue;
    const id = /Id="([^"]+)"/.exec(tag), target = /Target="([^"]+)"/.exec(tag);
    if (!id || !target) continue;
    const path = 'word/' + target[1].replace(/^\.\//, '').replace(/^\//, '');
    const data = zip.get(path);
    if (data) images.set(id[1], { bytes: data, name: target[1] });
  }

  /* Bullet / decimal detection from numbering.xml + paragraph numPr. */
  let bulletNumIds = new Set(), decimalNumIds = new Set();
  for (const m of numberingXml.matchAll(/<w:num w:numId="(\d+)"><w:abstractNumId w:val="(\d+)"\/>/g)) {
    const numId = m[1], absId = m[2];
    const abs = new RegExp(`<w:abstractNum w:abstractNumId="${absId}"[\\s\\S]*?</w:abstractNum>`).exec(numberingXml);
    if (!abs) continue;
    if (/w:numFmt w:val="bullet"/.test(abs[0])) bulletNumIds.add(numId);
    else if (/w:numFmt w:val="decimal"/.test(abs[0])) decimalNumIds.add(numId);
  }

  const blocks = [];
  const bodyXml = (/<w:body>([\s\S]*)<\/w:body>/.exec(xml) || [, xml])[1];
  /* Walk top-level p and tbl elements in document order. */
  const tokenRe = /<w:tbl>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*\/>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
  for (const match of bodyXml.matchAll(tokenRe)) {
    const chunk = match[0];
    if (chunk.startsWith('<w:tbl')) {
      const rows = [];
      for (const rowM of chunk.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
        const cells = [];
        for (const cellM of rowM[1].matchAll(/<w:tc>([\s\S]*?)<\/w:tc>/g)) {
          const txt = [...cellM[1].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
            .map((t) => xmlDecode(t[1])).join(' ').replace(/\s+/g, ' ').trim();
          cells.push(txt);
        }
        if (cells.length) rows.push(cells);
      }
      if (rows.length) blocks.push({ type: 'table', rows });
      continue;
    }
    const p = chunk;
    /* Images first: a picture paragraph usually has no text. */
    for (const im of p.matchAll(/<a:blip[^>]*r:embed="([^"]+)"/g)) {
      const got = images.get(im[1]);
      if (got) {
        const docPr = /<wp:extent cx="(\d+)" cy="(\d+)"/.exec(p);
        blocks.push({
          type: 'image', ...got,
          cx: docPr ? Number(docPr[1]) / EMU_PER_PT : 0,
          cy: docPr ? Number(docPr[2]) / EMU_PER_PT : 0,
        });
      }
    }
    /* Runs with formatting. */
    const runs = [];
    for (const r of p.matchAll(/<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/g)) {
      const inner = r[1];
      const text = [...inner.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((t) => xmlDecode(t[1])).join('');
      const tab = /<w:tab\/>/.test(inner);
      if (!text && !tab) continue;
      const rPr = (/<w:rPr>([\s\S]*?)<\/w:rPr>/.exec(inner) || [, ''])[1];
      runs.push({
        text: text + (tab ? '\t' : ''),
        bold: /<w:b\/>|<w:b\s+w:val="(?:1|true|on)"/.test(rPr),
        italic: /<w:i\/>|<w:i\s+w:val="(?:1|true|on)"/.test(rPr),
      });
    }
    if (!runs.length) continue;
    const text = runs.map((r) => r.text).join('');
    if (!text.trim()) continue;
    const st = /<w:pStyle w:val="([^"]+)"/.exec(p);
    const style = st ? st[1] : '';
    const h = /^(?:Heading|heading|Ttulo|Titre|Überschrift)(\d)$/.exec(style);
    const numPr = /<w:numPr>[\s\S]*?<w:numId w:val="(\d+)"\/>/.exec(p);
    const outlined = /<w:outlineLvl w:val="(\d)"/.exec(p);
    if (h) blocks.push({ type: 'h' + Math.min(6, Number(h[1])), text, runs });
    else if (outlined && Number(outlined[1]) < 6) blocks.push({ type: 'h' + (Number(outlined[1]) + 1), text, runs });
    else if (numPr && bulletNumIds.has(numPr[1])) blocks.push({ type: 'li', text, runs, ordered: false });
    else if (numPr && decimalNumIds.has(numPr[1])) blocks.push({ type: 'li', text, runs, ordered: true });
    else if (/Quote|IntenseQuote/i.test(style)) blocks.push({ type: 'quote', text, runs });
    else if (/Code|SourceCode/i.test(style)) blocks.push({ type: 'code', text });
    else blocks.push({ type: 'p', text, runs });
  }
  return { blocks, images: [...images.values()], paragraphs: blocks.length };
}

/* ── DOCX → PDF ───────────────────────────────────────────────── */

/**
 * Lay DOCX blocks out with the from-scratch PDF writer.
 * opts: { title, pageSize:'a4'|'letter'|'a5'|'image', margin, fontBytes }
 */
export async function docxToPDF(docxBytes, opts = {}) {
  const { blocks } = await readDocx(docxBytes);
  return blocksToPDF(blocks, opts);
}

/** Shared layout for DOCX blocks and Markdown blocks. */
export async function blocksToPDF(blocks, opts = {}) {
  const sizes = { a4: [595.28, 841.89], letter: [612, 792], a5: [419.53, 595.28] };
  const [pw, ph] = sizes[opts.pageSize] || sizes.a4;
  const doc = new PDFDoc({ width: pw, height: ph });
  if (opts.fontBytes) {
    try { doc.addFontTTF('FU', opts.fontBytes); } catch (err) { /* ASCII-only fallback */ }
  }
  const M = opts.margin ?? 56;
  const top = ph - M, bottom = M;
  const maxW = pw - 2 * M;
  let y = top;
  const pageOps = [];
  const flush = () => {
    if (!pageOps.length) return;
    const batch = pageOps.splice(0, pageOps.length);
    doc.addPage(async (g, d, page) => { for (const op of batch) await op(g, d, page); });
    y = top;
  };
  const need = (h) => { if (y - h < bottom) flush(); };

  const textStyle = (b) => {
    const n = Number(/^h(\d)$/.exec(b.type)?.[1] || 0);
    if (n) return { size: [0, 22, 17, 14, 12, 11, 10][n], font: 'F2', color: [0.1, 0.13, 0.2], gap: Math.max(4, 12 - n * 2), indent: 0 };
    if (b.type === 'quote') return { size: 11, font: 'F4', color: [0.32, 0.36, 0.42], gap: 7, indent: 16 };
    if (b.type === 'code') return { size: 9, font: 'F3', color: [0.16, 0.2, 0.26], gap: 8, indent: 0 };
    return { size: 11, font: 'F1', color: [0.13, 0.15, 0.19], gap: 7, indent: 0 };
  };

  for (const b of blocks) {
    if (b.type === 'image') {
      let img = null;
      try {
        const bytes = b.bytes;
        if (bytes[0] === 0xff && bytes[1] === 0xd8) img = parseJPEG(bytes);
        else if (bytes[0] === 0x89 && bytes[1] === 0x50) img = await parsePNG(bytes);
      } catch { img = null; }
      if (!img) continue;
      const wantW = b.cx ? b.cx : Math.min(maxW, 320);
      const wantH = b.cy ? b.cy : wantW * img.h / img.w;
      const s = Math.min(1, maxW / wantW, (ph - 2 * M) / wantH);
      const w = wantW * s, h = wantH * s;
      need(h + 8);
      const yy = y - h;
      pageOps.push(async (g, d, page) => {
        await d.drawImage(g, page, img, M + (maxW - w) / 2, yy, w, h);
      });
      y -= h + 10;
      continue;
    }
    if (b.type === 'table') {
      const rows = b.rows.filter((r) => r.length);
      if (!rows.length) continue;
      const cols = Math.max(...rows.map((r) => r.length));
      const colW = maxW / cols;
      const lh = 13;
      for (const row of rows) {
        const cells = Array.from({ length: cols }, (_, i) => row[i] || '');
        const wrapped = cells.map((c) => doc.wrap(c, 'F1', 9.5, colW - 8));
        const rowH = Math.max(...wrapped.map((w) => w.length)) * lh + 6;
        need(rowH);
        const ry = y - rowH;
        pageOps.push((g) => {
          g.push(`0.75 0.78 0.82 RG 0.5 w ${M} ${ry.toFixed(1)} ${maxW.toFixed(1)} ${rowH.toFixed(1)} re S`);
          wrapped.forEach((lines, ci) => {
            const cx = M + ci * colW;
            if (ci) g.push(`0.85 0.87 0.9 RG 0.4 w ${cx.toFixed(1)} ${ry.toFixed(1)} m ${cx.toFixed(1)} ${(ry + rowH).toFixed(1)} l S`);
            lines.forEach((ln, li) => doc.drawText(g, ln, cx + 4, ry + rowH - 12 - li * lh, 9.5, 'F1', [0.15, 0.17, 0.21]));
          });
        });
        y -= rowH;
      }
      y -= 8; continue;
    }
    if (b.type === 'hr') {
      need(20);
      const yy = y;
      pageOps.push((g) => g.push(`0.8 0.82 0.86 RG 0.6 w ${M} ${yy.toFixed(1)} m ${(pw - M).toFixed(1)} ${yy.toFixed(1)} l S`));
      y -= 16; continue;
    }
    const st = textStyle(b);
    const prefix = b.type === 'li' ? (b.ordered ? `${b.index || 1}. ` : '\u2022 ') : '';
    // Code blocks keep their own newlines: wrapping them as one paragraph
    // would collapse the lines.
    const runs = b.runs && b.runs.length ? b.runs : [{ text: b.text || (b.items || []).join(' ') }];
    const lines = b.type === 'code'
      ? String(b.text || runs.map((r) => r.text).join(' ')).split('\n').map((ln) => ({ segments: [{ text: ln, bold: false, italic: false }] }))
      : layoutRuns(doc, runs, st, maxW - st.indent, prefix);
    if (b.type === 'code') {
      const boxH = lines.length * (st.size + 3) + 12;
      need(boxH + st.gap);
      const by = y - boxH + st.size;
      pageOps.push((g) => {
        g.push(`0.965 0.972 0.98 rg ${(M - 6).toFixed(1)} ${by.toFixed(1)} ${(maxW + 12).toFixed(1)} ${boxH.toFixed(1)} re f`);
      });
      let cy = y;
      for (const ln of lines) {
        const yy = cy;
        const code = ln.segments.map((s) => s.text).join('');
        pageOps.push((g) => doc.drawText(g, code, M + st.indent, yy, st.size, 'F3', st.color));
        cy -= st.size + 3;
      }
      y -= boxH + st.gap; continue;
    }
    for (const ln of lines) {
      need(st.size + 4);
      const yy = y;
      const segs = ln.segments;
      pageOps.push((g) => {
        let cx = M + st.indent;
        for (const s of segs) {
          const font = s.bold ? 'F2' : s.italic ? 'F4' : st.font;
          const wtxt = (s.bold && st.font === 'F2') ? 'F2' : font;
          cx += doc.drawText(g, s.text, cx, yy, st.size, wtxt, st.color);
        }
      });
      y -= st.size + 4;
    }
    y -= st.gap;
  }
  flush();
  if (!doc.pages.length) doc.addPage((g) => g.push('0 0 0 rg'));
  return doc.build();
}

/* Split inline runs into wrapped lines that remember their bold/italic runs. */
function layoutRuns(doc, runs, st, maxWidth, prefix = '') {
  const lines = [];
  let cur = { segments: [], width: 0 };
  const pushSeg = (text, bold, italic) => {
    const segs = cur.segments;
    const last = segs[segs.length - 1];
    if (last && last.bold === bold && last.italic === italic) last.text += text;
    else segs.push({ text, bold, italic });
  };
  const measure = (text, bold, italic) =>
    doc.measure(text, bold ? 'F2' : italic ? 'F4' : st.font, st.size);

  if (prefix) { pushSeg(prefix, false, false); cur.width += measure(prefix, false, false); }

  for (const run of runs) {
    const words = String(run.text).split(/(\s+)/);
    for (const wd of words) {
      if (!wd) continue;
      const ww = measure(wd, run.bold, run.italic);
      if (cur.width + ww > maxWidth && cur.width > 0) {
        if (/^\s+$/.test(wd)) { lines.push(cur); cur = { segments: [], width: 0 }; continue; }
        lines.push(cur); cur = { segments: [], width: 0 };
      }
      // Break an over-long token (CJK, URL) per character.
      if (ww > maxWidth) {
        for (const ch of wd) {
          const cw = measure(ch, run.bold, run.italic);
          if (cur.width + cw > maxWidth && cur.width > 0) { lines.push(cur); cur = { segments: [], width: 0 }; }
          pushSeg(ch, run.bold, run.italic); cur.width += cw;
        }
        continue;
      }
      pushSeg(wd, run.bold, run.italic);
      cur.width += ww;
    }
  }
  if (cur.segments.length) lines.push(cur);
  return lines.map((l) => ({ segments: l.segments.map((s) => ({ ...s, text: s.text.replace(/\s+$/, '') })).filter((s) => s.text) }))
    .filter((l) => l.segments.length);
}
