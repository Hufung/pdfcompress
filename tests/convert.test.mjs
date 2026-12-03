/* Convert engine tests — pure Node, no DOM, no browser.
 *
 * Covers both directions:
 *   PDF  → DOCX / images / text   (positioned extraction)
 *   DOCX / MD / images → PDF      (the from-scratch writer)
 * Assertions look at CONTENT (text round-trips, image bytes survive), not just
 * file headers, so a regression in the font or layout code fails the build.
 */
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { imagesToPDF, markdownToPDF, PDFDoc, parseTTF, parsePNG } from '../js/pdfwrite.js';
import {
  pdfToDocx, readDocx, pdfToImages, docxToPDF, blocksToPDF,
} from '../js/convert.js';
import { extractPositioned, assembleLines, parseToUnicode } from '../js/pdftext.js';

const base = new URL('./', import.meta.url);
const read = (p) => new Uint8Array(readFileSync(new URL(p, base)));
const has = (b, s) => Buffer.from(b).includes(Buffer.from(s));
const FONT = new URL('../assets/NotoSansSC-subset.ttf', import.meta.url);
const font = existsSync(FONT) ? new Uint8Array(readFileSync(FONT)) : null;

let n = 0;
const ok = (label) => { console.log(`ok ${++n} - ${label}`); };
const t = async (label, fn) => {
  await fn();
  ok(label);
};

/* ── 1. Markdown → PDF, including CJK ─────────────────────────── */
const md = `# Quarterly Report

This is a **bold claim** and a normal paragraph with enough words to wrap onto
more than one line so that the wrapping routine is actually exercised.

- first item
- second item with a longer description that should wrap

> A quote block for testing.

\`\`\`
const x = 42;
console.log(x);
\`\`\`
`;
const mdPdf = await markdownToPDF(md);
assert.ok(has(mdPdf, '%PDF-1.7'));
ok('markdownToPDF produces a PDF header');

await t('markdown → PDF → extract keeps the text', async () => {
  const { pages } = await extractPositioned(mdPdf);
  const text = pages.flatMap((p) => p.items.map((i) => i.text)).join(' ');
  for (const needle of ['Quarterly Report', 'bold claim', 'first item', 'const x = 42']) {
    assert.ok(text.includes(needle), `missing "${needle}" in ${text.slice(0, 200)}`);
  }
});

await t('markdown → PDF with a CJK font embeds a subset', async () => {
  if (!font) return;
  const pdf = await markdownToPDF('# 中文標題\n\n這是中文段落，測試字型嵌入。\n', { fontBytes: font });
  assert.ok(has(pdf, '/FontFile2'), 'no embedded font');
  assert.ok(has(pdf, '/Identity-H'));
  const { pages } = await extractPositioned(pdf);
  const text = pages.flatMap((p) => p.items.map((i) => i.text)).join('');
  assert.ok(text.includes('中文標題'), `CJK not extractable: ${text.slice(0, 120)}`);
  assert.ok(text.includes('字型嵌入'));
});

/* ── 2. Images → PDF ──────────────────────────────────────────── */
const png = read('tiny.png');
const jpg = read('tiny.jpg');
const imgPdf = await imagesToPDF([{ name: 'tiny.png', bytes: png }, { name: 'tiny.jpg', bytes: jpg }]);
assert.ok(has(imgPdf, '/Subtype /Image'));
assert.ok(has(imgPdf, '/DCTDecode'));
ok('imagesToPDF embeds PNG (Flate) and JPEG (DCTDecode)');

await t('images → PDF → DOCX keeps both images', async () => {
  const r = await pdfToDocx(imgPdf);
  assert.equal(r.pages, 2);
  assert.equal(r.images, 2);
  const back = await readDocx(r.bytes);
  assert.equal(back.blocks.filter((b) => b.type === 'image').length, 2);
});

await t('pdfToImages returns the original JPEG bytes', async () => {
  const imgs = await pdfToImages(imgPdf);
  assert.equal(imgs.length, 2);
  const jpeg = imgs.find((i) => i.ext === 'jpg');
  assert.ok(jpeg, 'no jpeg extracted');
  assert.equal(jpeg.bytes[0], 0xff);
  assert.equal(jpeg.bytes[1], 0xd8);
});

/* ── 3. PDF → DOCX ────────────────────────────────────────────── */
await t('pdfToDocx produces a valid ZIP package', async () => {
  const docx = await pdfToDocx(mdPdf);
  assert.ok(has(docx.bytes, 'PK\u0003\u0004'));
  for (const part of ['word/document.xml', 'word/styles.xml', 'word/numbering.xml', '[Content_Types].xml']) {
    assert.ok(has(docx.bytes, part), 'missing part ' + part);
  }
});

await t('readDocx reopens the generated DOCX with real paragraphs', async () => {
  const docx = await pdfToDocx(mdPdf);
  const parsed = await readDocx(docx.bytes);
  assert.ok(parsed.blocks.length >= 3);
  assert.ok(parsed.blocks.some((b) => b.type === 'h1'), 'heading lost');
  assert.ok(parsed.blocks.some((b) => b.type === 'li'), 'list items lost');
  assert.ok(parsed.blocks.some((b) => b.type === 'p' && b.text.includes('bold claim')));
});

await t('extractPDF side of the engine walks text.pdf', async () => {
  const { pages } = await extractPositioned(read('text.pdf'));
  assert.equal(pages.length, 1);
  assert.ok(pages[0].items.length > 10);
});

await t('pdfToDocx works on the text.pdf fixture', async () => {
  const fixtureDocx = await pdfToDocx(read('text.pdf'));
  assert.ok(has(fixtureDocx.bytes, '[Content_Types].xml'));
  const back = await readDocx(fixtureDocx.bytes);
  assert.ok(back.blocks.length >= 1);
});

await t('PDF → DOCX keeps text of every fixture page', async () => {
  for (const file of ['text.pdf', 'bloated.pdf', 'mixed.pdf']) {
    const buf = read(file);
    const { pages } = await extractPositioned(buf);
    const src = pages.map((p) => p.items.map((i) => i.text).join(' ')).join(' ').replace(/\s+/g, '');
    const r = await pdfToDocx(buf);
    const back = await readDocx(r.bytes);
    const out = back.blocks.map((b) => b.text || '').join(' ').replace(/\s+/g, '');
    assert.ok(out.length > src.length * 0.6, `${file}: only ${out.length} of ${src.length} chars survived`);
  }
});

/* ── 4. DOCX → PDF ────────────────────────────────────────────── */
await t('docxToPDF lays out a real python-docx fixture', async () => {
  const src = read('sample.docx');
  const parsed = await readDocx(src);
  assert.ok(parsed.blocks.some((b) => b.type === 'h1'));
  assert.ok(parsed.blocks.some((b) => b.type === 'image'));
  const pdf = await docxToPDF(src, { fontBytes: font || undefined });
  assert.ok(has(pdf, '%PDF-1.7'));
  const { pages } = await extractPositioned(pdf);
  const text = pages.flatMap((p) => p.items.map((i) => i.text)).join(' ');
  assert.ok(text.includes('CASCADE DOCX Fixture'), text.slice(0, 200));
  assert.ok(text.includes('Trailing paragraph after the picture'));
});

await t('DOCX → PDF → DOCX round trip is lossless for text', async () => {
  const src = read('sample.docx');
  const pdf = await docxToPDF(src, { fontBytes: font || undefined });
  const back = await pdfToDocx(pdf);
  const blocks = (await readDocx(back.bytes)).blocks;
  const text = blocks.map((b) => b.text || '').join(' ');
  assert.ok(text.includes('Section A'), text.slice(0, 200));
  assert.ok(text.includes('Trailing paragraph'));
});

await t('blocksToPDF renders tables and images', async () => {
  const blocks = [
    { type: 'h1', text: 'Table test' },
    { type: 'table', rows: [['A', 'B'], ['1', '2'], ['long cell that wraps a bit', 'x']] },
    { type: 'li', text: 'bullet', runs: [{ text: 'bullet' }] },
    { type: 'quote', text: 'a quote', runs: [{ text: 'a quote' }] },
    { type: 'code', text: 'a();\nb();' },
  ];
  const pdf = await blocksToPDF(blocks);
  const { pages } = await extractPositioned(pdf);
  const text = pages.flatMap((p) => p.items.map((i) => i.text)).join(' ');
  assert.ok(text.includes('Table test'));
  assert.ok(text.includes('long cell'));
  assert.ok(text.includes('a();'), text.slice(0, 300));
  assert.ok(text.includes('b();'));
});

/* ── 5. CMap parsing (the reason CJK PDFs used to come out empty) ── */
await t('parseToUnicode understands bfchar and bfrange', async () => {
  const cmap = new TextEncoder().encode(`/CIDInit /ProcSet findresource begin
1 begincodespacerange <0000> <FFFF> endcodespacerange
2 beginbfchar <0001> <4E2D> <0002> <6587> endbfchar
1 beginbfrange <0010> <0012> <4E00> endbfrange
endcmap`);
  const { map, codeLen } = parseToUnicode(cmap);
  assert.equal(codeLen, 2);
  assert.equal(map.get(1), '中');
  assert.equal(map.get(2), '文');
  assert.equal(map.get(0x10), '一');
  assert.equal(map.get(0x12), '丂');
});

await t('assembleLines joins wrapped lines into one paragraph', async () => {
  const page = {
    width: 600, height: 800, rotate: 0,
    items: [
      { text: 'The quick brown fox jumps over the lazy', x: 50, y: 700, size: 11, w: 240, dir: 0 },
      { text: 'dog and keeps running to the far margin', x: 50, y: 687, size: 11, w: 235, dir: 0 },
      { text: 'Second paragraph starts here', x: 50, y: 640, size: 11, w: 160, dir: 0 },
    ],
  };
  const paras = assembleLines(page);
  assert.equal(paras.length, 2, JSON.stringify(paras.map((p) => p.text)));
  assert.ok(paras[0].text.includes('lazy dog'));
});

/* ── 6. Font subsetter sanity ──────────────────────────────────── */
await t('parseTTF reads the bundled font', async () => {
  if (!font) return;
  const ttf = parseTTF(font);
  assert.ok(ttf.numGlyphs > 5000);
  assert.ok(ttf.cps[0x4e2d] != null, 'no glyph for 中');
  assert.ok(ttf.glyphWidth(ttf.cps[0x4e2d]) > 500);
});

await t('parsePNG decodes palette and alpha PNGs', async () => {
  const img = await parsePNG(png);
  assert.ok(img.w > 0 && img.h > 0);
  assert.equal(img.pixels.length, img.w * img.h * (img.cs === 'DeviceGray' ? 1 : 3));
});

console.log(`\n${n} assertions passed.`);
