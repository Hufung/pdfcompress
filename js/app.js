/* CASCADE Studio — browser layer. Wires the pure algorithm (cascade.js) and
 * the page-editing engine (edit.js) to a tool-based UI. Zero dependencies.
 */
import { VERSION, compressPDF } from './cascade.js';
import {
  readPages, applyPageOrder, rotatePages, extractPages, mergePDFs, addWatermark,
} from './edit.js';
import { imagesToPDF, markdownToPDF, PDFDoc } from './pdfwrite.js';
import {
  pdfToDocx, pdfToImages, readDocx, docxToPDF, blocksToPDF, renderPages, zipFile,
} from './convert.js';

const $ = (id) => document.getElementById(id);
const el = {
  stage: $('stage'), input: $('input'), run: $('run'), download: $('download'),
  preset: $('preset'), scale: $('scale'), quality: $('quality'),
  scaleVal: $('scaleVal'), qualityVal: $('qualityVal'),
  status: $('status'), bar: $('bar'), before: $('before'), after: $('after'),
  report: $('report'), output: $('output'), docInfo: $('docInfo'),
  pages: $('pages'), mergeList: $('mergeList'), convList: $('convList'),
  downloadZip: $('downloadZip'),
};

const state = {
  bytes: null, name: '', out: null, busy: false,
  tool: 'compress', pageInfo: null, order: [], mergeFiles: [], convFiles: [],
  outKind: 'pdf', outExtra: null,   // outKind: 'pdf' | 'docx' | 'images' | 'zip' | 'text'
  font: null, fontName: '', outFile: '',
  textPages: null,                  // cached positioned extraction for the loaded PDF
};

function setStatus(text, p) {
  el.status.textContent = text;
  el.bar.style.width = Math.round((p || 0) * 100) + '%';
}
function fmt(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(2) + ' MB';
}

/* ── canvas image processor (lossy half) ──────────────────────── */
async function processImage({ bytes, width, height, targetWidth, targetHeight, quality }) {
  const blob = new Blob([bytes], { type: 'image/jpeg' });
  let bitmap;
  try { bitmap = await createImageBitmap(blob); } catch {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
    bitmap = img;
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  const c = document.createElement('canvas');
  c.width = targetWidth; c.height = targetHeight;
  const g = c.getContext('2d');
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
  g.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
  if (bitmap.close) bitmap.close();
  const outBlob = await new Promise((res) => c.toBlob(res, 'image/jpeg', quality));
  if (!outBlob) return null;
  return { bytes: new Uint8Array(await outBlob.arrayBuffer()), width: targetWidth, height: targetHeight };
}

function options() {
  const scale = Number(el.scale.value);
  const quality = Number(el.quality.value) / 100;
  if (el.preset.value === 'lossless') return { recompressStreams: true, pruneMetadata: true, imageProcessor: null };
  if (el.preset.value === 'aggressive') {
    return { recompressStreams: true, pruneMetadata: true, imageProcessor: processImage,
      imageScale: Math.min(scale, 0.5), imageQuality: Math.min(quality, 0.6), minImageEdge: 200 };
  }
  return { recompressStreams: true, pruneMetadata: true, imageProcessor: processImage,
    imageScale: scale, imageQuality: quality, minImageEdge: 240 };
}
function updateLabels() {
  el.scaleVal.textContent = Math.round(Number(el.scale.value) * 100) + '%';
  el.qualityVal.textContent = el.quality.value + '%';
  $('wmSizeVal').textContent = $('wmSize').value;
  if ($('marginVal')) $('marginVal').textContent = $('margin').value + ' pt';
  if ($('pageScaleVal')) $('pageScaleVal').textContent = Number($('pageScale').value) + '×';
}

/* The Unicode (CJK) font: user-picked file first, then the bundled subset.
 * Cached per session so repeated conversions stay instant. */
const BUNDLED_FONT = 'assets/NotoSansSC-subset.ttf';
async function ensureFont() {
  if (state.font) return state.font;
  for (const url of [BUNDLED_FONT]) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const buf = await res.arrayBuffer();
      if (buf.byteLength < 1000) continue;
      state.font = new Uint8Array(buf);
      state.fontName = url.split('/').pop();
      return state.font;
    } catch { /* offline: stay ASCII-only */ }
  }
  return null;
}
async function loadFontFile(file) {
  if (!file) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!(bytes[0] === 0 && bytes[1] === 1 && bytes[2] === 0 && bytes[3] === 0)) {
    setStatus('That file is not a TrueType (.ttf) font. OTF/CFF is not supported.', 0);
    return;
  }
  state.font = bytes; state.fontName = file.name;
  setStatus(`Unicode font set to ${file.name} (${fmt(bytes.length)}).`, 1);
}

/* ── tool switching ───────────────────────────────────────────── */
const PANELS = ['compress', 'pages', 'merge', 'watermark', 'extract', 'topdf'];
const TOOL_LABEL = {
  compress: 'Compress', pages: 'Apply page order', merge: 'Merge all', watermark: 'Apply watermark',
  extract: 'Convert PDF', topdf: 'Build PDF',
};
const DROP_TITLE = {
  compress: 'Drop a PDF here', pages: 'Drop a PDF here', merge: 'Drop PDFs to merge',
  watermark: 'Drop a PDF here', extract: 'Drop a PDF to convert',
  topdf: 'Drop JPG / PNG / DOCX / MD',
};
function switchTool(tool) {
  state.tool = tool;
  document.querySelectorAll('.tool').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
  PANELS.forEach((t) => { $('panel-' + t).hidden = t !== tool; });
  el.run.textContent = TOOL_LABEL[tool] || 'Run';
  if ($('dzTitle')) $('dzTitle').textContent = DROP_TITLE[tool] || 'Drop a file here';
  el.input.accept = tool === 'topdf'
    ? '.jpg,.jpeg,.png,.docx,.md,.markdown,image/jpeg,image/png,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/markdown,text/plain'
    : 'application/pdf,.pdf';
  el.input.multiple = tool === 'merge' || tool === 'topdf';
  syncRunState();
}
function syncRunState() {
  if (state.busy) return;
  el.run.disabled = state.tool === 'topdf' ? state.convFiles.length === 0 : !state.bytes;
}

/* ── intake ───────────────────────────────────────────────────── */
const isPDF = (f) => /\.pdf$/i.test(f.name) && !f.type || f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
const extOf = (name) => (/\.([a-z0-9]+)$/i.exec(name) || [, ''])[1].toLowerCase();

async function acceptFile(file) {
  if (!file) return;
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') { setStatus('Not a PDF.', 0); return; }
  state.bytes = new Uint8Array(await file.arrayBuffer());
  state.name = file.name;
  state.out = null; state.outKind = 'pdf'; state.outExtra = null;
  state.textPages = null;
  el.download.disabled = true;
  el.download.textContent = 'Download PDF';
  $('downloadZip').hidden = true;
  el.output.hidden = true;
  syncRunState();
  try {
    const info = readPages(state.bytes);
    state.pageInfo = info;
    state.order = info.pages.map((_, i) => i);
    el.docInfo.textContent = `${info.pages.length} page${info.pages.length === 1 ? '' : 's'} · ${fmt(state.bytes.length)}`;
    renderPageCards();
    refreshMergeList();
  } catch (err) {
    el.docInfo.textContent = 'PDF loaded (structure unknown)';
  }
  setStatus(`Loaded ${file.name} (${fmt(state.bytes.length)}).`, 1);
}

/* Files queued for the "To PDF" tool. */
async function acceptConvertFiles(files) {
  const items = [...files];
  const added = [];
  for (const f of items) {
    const ext = extOf(f.name);
    if (!['jpg', 'jpeg', 'png', 'docx', 'md', 'markdown'].includes(ext)) continue;
    state.convFiles.push({ name: f.name, ext, bytes: new Uint8Array(await f.arrayBuffer()) });
    added.push(f.name);
  }
  refreshConvList();
  syncRunState();
  if (!added.length) setStatus('Nothing added — only JPG, PNG, DOCX and MD are supported here.', 0);
  else setStatus(`${added.length} file(s) added (${state.convFiles.length} queued).`, 1);
}

/* ── page cards (drag to reorder, tick to select) ─────────────── */
function renderPageCards() {
  if (!state.pageInfo) { el.pages.innerHTML = '<p class="hint">Load a PDF to see its pages.</p>'; return; }
  el.pages.innerHTML = '';
  state.order.forEach((idx, pos) => {
    const p = state.pageInfo.pages[idx];
    const card = document.createElement('div');
    card.className = 'pagecard';
    card.draggable = true;
    card.dataset.pos = pos;
    card.innerHTML = `<input type="checkbox" class="pick-page"><div class="pn">Page ${pos + 1}</div>
      <div class="meta">obj ${p.num} · ${Math.round(p.mediaBox[2])}×${Math.round(p.mediaBox[3])} · ${p.rotate}°</div>`;
    card.addEventListener('dragstart', () => card.classList.add('drag'));
    card.addEventListener('dragend', () => card.classList.remove('drag'));
    card.addEventListener('dragover', (e) => { e.preventDefault(); card.classList.add('over'); });
    card.addEventListener('dragleave', () => card.classList.remove('over'));
    card.addEventListener('drop', (e) => {
      e.preventDefault(); card.classList.remove('over');
      const from = Number(document.querySelector('.pagecard.drag')?.dataset.pos);
      const to = pos;
      if (Number.isNaN(from) || from === to) return;
      const [moved] = state.order.splice(from, 1);
      state.order.splice(to, 0, moved);
      renderPageCards();
    });
    el.pages.appendChild(card);
  });
}
function selectedIndices() {
  return [...el.pages.querySelectorAll('.pagecard')]
    .map((c, pos) => ({ pos, on: c.querySelector('input').checked }))
    .filter((x) => x.on).map((x) => state.order[x.pos]);
}

/* ── merge file list (drag to reorder) ────────────────────────── */
function refreshMergeList() {
  el.mergeList.innerHTML = '';
  state.mergeFiles.forEach((f, i) => {
    const card = document.createElement('div');
    card.className = 'mergecard';
    card.draggable = true;
    card.dataset.pos = i;
    card.innerHTML = `<span>${i + 1}. ${f.name}</span><span class="hint">${fmt(f.bytes.length)}</span>`;
    card.addEventListener('dragstart', () => card.classList.add('drag'));
    card.addEventListener('dragend', () => card.classList.remove('drag'));
    card.addEventListener('dragover', (e) => { e.preventDefault(); card.classList.add('over'); });
    card.addEventListener('dragleave', () => card.classList.remove('over'));
    card.addEventListener('drop', (e) => {
      e.preventDefault(); card.classList.remove('over');
      const from = Number(document.querySelector('.mergecard.drag')?.dataset.pos);
      if (Number.isNaN(from) || from === i) return;
      const [moved] = state.mergeFiles.splice(from, 1);
      state.mergeFiles.splice(i, 0, moved);
      refreshMergeList();
    });
    el.mergeList.appendChild(card);
  });
}

/* ── conversion queue (drag to reorder) ───────────────────────── */
const KIND_TAG = { jpg: 'JPEG', jpeg: 'JPEG', png: 'PNG', docx: 'DOCX', md: 'MD', markdown: 'MD' };

function refreshConvList() {
  if (!el.convList) return;
  el.convList.innerHTML = '';
  if (!state.convFiles.length) {
    el.convList.innerHTML = '<p class="hint">Nothing queued yet — add JPG, PNG, DOCX or MD files.</p>';
    return;
  }
  state.convFiles.forEach((f, i) => {
    const card = document.createElement('div');
    card.className = 'mergecard';
    card.draggable = true;
    card.dataset.pos = i;
    const kind = KIND_TAG[f.ext] || f.ext.toUpperCase();
    card.innerHTML = `<span><b>${i + 1}.</b> ${f.name} <em class="tag">${kind}</em></span>`
      + `<span class="hint">${fmt(f.bytes.length)} <button class="mini" data-drop="${i}" title="Remove">✕</button></span>`;
    card.addEventListener('dragstart', () => card.classList.add('drag'));
    card.addEventListener('dragend', () => card.classList.remove('drag'));
    card.addEventListener('dragover', (e) => { e.preventDefault(); card.classList.add('over'); });
    card.addEventListener('dragleave', () => card.classList.remove('over'));
    card.addEventListener('drop', (e) => {
      e.preventDefault(); card.classList.remove('over');
      const from = Number(document.querySelector('.mergecard.drag')?.dataset.pos);
      if (Number.isNaN(from) || from === i) return;
      const [moved] = state.convFiles.splice(from, 1);
      state.convFiles.splice(i, 0, moved);
      refreshConvList();
    });
    el.convList.appendChild(card);
  });
  el.convList.querySelectorAll('[data-drop]').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    state.convFiles.splice(Number(b.dataset.drop), 1);
    refreshConvList(); syncRunState();
  }));
}

/* ── shared result display ────────────────────────────────────── */
function baseName() {
  const base = (state.name || 'document').replace(/\.[^.]+$/, '').replace(/-cascade$/, '');
  return base || 'document';
}
/** Safe download stem: no path separators, no trailing dots, not empty. */
function stemName(s) {
  const clean = String(s || 'document')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/^[.\s-]+|[.\s-]+$/g, '');
  return clean || 'document';
}
function linesOf(page) {
  return page.items.length
    ? page.items.map((i) => i.text)
    : [];
}
/** Show a finished binary artifact and arm the download button. */
function showBinary(bytes, filename, label) {
  state.outFile = filename;
  el.download.disabled = false;
  el.download.textContent = 'Download ' + filename.split('.').pop().toUpperCase();
  $('downloadZip').hidden = true;
  el.output.hidden = false;
  el.report.innerHTML = '';
  el.after.textContent = fmt(bytes.length);
  return bytes;
}
function showResult(bytes, report, label) {
  state.out = bytes;
  state.outKind = 'pdf';
  state.outExtra = null;
  el.download.disabled = false;
  el.download.textContent = 'Download PDF';
  $('downloadZip').hidden = true;
  el.output.hidden = false;
  el.before.textContent = fmt(state.bytes ? state.bytes.length : 0);
  el.after.textContent = fmt(bytes.length);
  if (report) {
    const entries = [
      ['objects', report.objects], ['streams packed', report.streamsRecompressed],
      ['plain packed', report.streamsNewlyCompressed || 0],
      ['images packed', report.imagesDownsampled || 0],
      ['saved', report.fellBack ? '0% (kept original)' : (report.savings * 100).toFixed(1) + '%'],
      ['operation', label], ['engine', VERSION], ['format', 'PDF'],
    ];
    el.report.innerHTML = entries.map(([k, v]) => `<div class="rep"><span>${k}</span><b>${v}</b></div>`).join('');
  } else {
    el.report.innerHTML = `<div class="rep"><span>operation</span><b>${label}</b></div>
      <div class="rep"><span>output</span><b>${fmt(bytes.length)}</b></div>`;
  }
}

/* ── run: dispatch by tool ────────────────────────────────────── */
async function run() {
  if (state.busy) return;
  try {
    if (state.tool === 'compress') {
      if (!state.bytes) { setStatus('Load a PDF first.', 0); return; }
      state.busy = true; el.run.disabled = true;
      setStatus('Compressing…', 0.2);
      await new Promise((r) => setTimeout(r, 10));
      const { bytes, report } = await compressPDF(state.bytes, options());
      showResult(bytes, report, 'Compress');
      setStatus(`Done — ${report.fellBack ? 'kept original' : (report.savings * 100).toFixed(1) + '% smaller'}.`, 1);
    } else if (state.tool === 'pages') {
      if (!state.pageInfo) { setStatus('Load a PDF first.', 0); return; }
      const full = state.order.map((_, i) => i);
      const changed = state.order.join(',') !== full.join(',');
      if (!changed) { setStatus('No page changes yet — drag cards or tick a box.', 0); return; }
      const bytes = applyPageOrder(state.bytes, state.order);
      showResult(bytes, null, `Pages (${state.order.length})`);
      setStatus(`Page order updated (${state.order.length} pages).`, 1);
    } else if (state.tool === 'merge') {
      if (state.mergeFiles.length < 2) { setStatus('Add at least two PDFs to merge.', 0); return; }
      state.busy = true; el.run.disabled = true;
      setStatus('Merging…', 0.3);
      const bytes = mergePDFs(state.mergeFiles.map((f) => f.bytes));
      state.name = 'merged.pdf';
      showResult(bytes, null, `Merge (${state.mergeFiles.length})`);
      setStatus(`Merged ${state.mergeFiles.length} PDFs.`, 1);
    } else if (state.tool === 'watermark') {
      if (!state.bytes) { setStatus('Load a PDF first.', 0); return; }
      const text = $('wmText').value || 'DRAFT';
      state.busy = true; el.run.disabled = true;
      setStatus('Stamping…', 0.3);
      const bytes = await addWatermark(state.bytes, text, { fontSize: Number($('wmSize').value) });
      showResult(bytes, null, 'Watermark');
      setStatus(`Watermarked every page with "${text}".`, 1);
    } else if (state.tool === 'extract') {
      if (!state.bytes) { setStatus('Load a PDF first.', 0); return; }
      state.busy = true; el.run.disabled = true;
      const mode = $('extractMode').value;
      const label = { docx: 'text and images', images: 'images', pages: 'page renders', text: 'text' }[mode];
      setStatus(`Pulling ${label} out of the PDF…`, 0.25);
      await new Promise((r) => setTimeout(r, 10));
      const stem = stemName(state.name.replace(/\.pdf$/i, '') || 'document');
      if (mode === 'docx') {
        setStatus('Rebuilding paragraphs and images…', 0.5);
        const r = await pdfToDocx(state.bytes, { keepPageBreaks: $('keepBreaks').checked, title: stem });
        if (!r.pages) throw new Error('No pages found in this PDF.');
        state.out = r.bytes; state.outKind = 'docx'; state.outExtra = null;
        showBinary(r.bytes, stem + '.docx', `PDF → DOCX (${r.pages}p, ${r.images} images)`);
        el.download.textContent = 'Download DOCX';
        el.report.innerHTML = [
          ['pages', r.pages], ['paragraphs', r.paragraphs], ['images', r.images],
          ['characters', r.glyphs], ['format', 'DOCX (OOXML)'],
        ].map(([k, v]) => `<div class="rep"><span>${k}</span><b>${v}</b></div>`).join('');
        setStatus(r.glyphs
          ? `DOCX ready — ${r.pages} page(s), ${r.paragraphs} paragraphs, ${r.images} image(s).`
          : `DOCX ready, but this PDF has no text layer (a scan). Use “Page images” and OCR it.`, r.glyphs ? 1 : 0.4);
        return;
      }
      if (mode === 'text') {
        const { pages } = await import('./pdftext.js').then((m) => m.extractPositioned(state.bytes));
        const txt = pages.map((p, i) => `--- page ${i + 1} ---\n` + linesOf(p).join('\n')).join('\n\n');
        const bytes = new TextEncoder().encode(txt);
        state.out = bytes; state.outKind = 'text'; state.outExtra = null;
        showBinary(bytes, stem + '.txt', 'PDF → text');
        el.download.textContent = 'Download TXT';
        const chars = txt.length;
        el.report.innerHTML = [['pages', pages.length], ['characters', chars], ['format', 'UTF-8 text']]
          .map(([k, v]) => `<div class="rep"><span>${k}</span><b>${v}</b></div>`).join('');
        setStatus(chars > 200 ? `Extracted ${chars} characters from ${pages.length} page(s).`
          : 'Almost no text found — this PDF is probably a scan.', chars > 200 ? 1 : 0.4);
        return;
      }
      let imgs;
      if (mode === 'pages') {
        imgs = await renderPages(state.bytes, { scale: Number($('pageScale').value), onProgress: (p) => setStatus('Rendering pages…', p) });
      } else {
        imgs = await pdfToImages(state.bytes);
      }
      if (!imgs.length) throw new Error(mode === 'pages'
        ? 'No pages could be rendered.'
        : 'This PDF has no embedded JPEG/PNG images (try “Page images”).');
      state.outKind = 'images';
      state.outExtra = imgs;
      state.name = stem;
      el.output.hidden = false;
      el.before.textContent = fmt(state.bytes.length);
      el.after.textContent = `${imgs.length} file${imgs.length === 1 ? '' : 's'}`;
      el.report.innerHTML = imgs.slice(0, 40).map((i) => `<div class="rep"><span>p${i.page} ${i.name}</span>`
        + `<b>${i.ext.toUpperCase()} · ${i.w}×${i.h} · ${fmt(i.bytes.length)}${i.dpi ? ' · ' + i.dpi + ' dpi' : ''}</b></div>`).join('');
      el.download.disabled = false;
      el.download.textContent = imgs.length === 1 ? 'Download image' : 'Download image 1';
      $('downloadZip').hidden = imgs.length === 1;
      $('downloadZip').textContent = `Download all ${imgs.length} images (.zip)`;
      setStatus(`Extracted ${imgs.length} image(s) totalling ${fmt(imgs.reduce((a, i) => a + i.bytes.length, 0))}.`, 1);
    } else if (state.tool === 'topdf') {
      if (!state.convFiles.length) { setStatus('Add at least one file.', 0); return; }
      state.busy = true; el.run.disabled = true;
      setStatus('Building PDF…', 0.3);
      await new Promise((r) => setTimeout(r, 10));
      const margin = Number($('margin').value);
      const pageSize = $('pdfPageSize').value;
      const items = state.convFiles;
      const fontBytes = await ensureFont();
      if (!fontBytes) setStatus('No Unicode font available — Latin text only.', 0);
      const imageItems = items.filter((f) => ['jpg', 'jpeg', 'png'].includes(f.ext));
      const textItems = items.filter((f) => !['jpg', 'jpeg', 'png'].includes(f.ext));
      const mergeOne = $('mergeMode').value === 'one';
      const produced = [];

      if (imageItems.length) {
        produced.push({
          name: (textItems.length || !mergeOne ? 'images' : stemName(baseName())) + '.pdf',
          src: imageItems,
          bytes: await imagesToPDF(imageItems.map((f) => ({ name: f.name, bytes: f.bytes })), { margin, pageSize }),
        });
      }
      for (const f of textItems) {
        setStatus(`Laying out ${f.name}…`, 0.5);
        const stem = stemName(f.name.replace(/\.[^.]+$/, ''));
        const bytes = f.ext === 'docx'
          ? await docxToPDF(f.bytes, { fontBytes, pageSize, margin })
          : await markdownToPDF(new TextDecoder().decode(f.bytes), { fontBytes });
        produced.push({ name: stem + '.pdf', src: [f], bytes });
      }
      if (!produced.length) throw new Error('Nothing convertible in the queue.');

      el.output.hidden = false;
      el.before.textContent = fmt(items.reduce((a, f) => a + f.bytes.length, 0));
      const kinds = items.map((f) => KIND_TAG[f.ext] || f.ext).join(' + ');

      if (mergeOne && produced.length > 1) {
        // One document: merge every produced PDF, keeping its page order.
        const merged = mergePDFs(produced.map((p) => p.bytes));
        state.out = merged; state.outKind = 'pdf';
        state.name = stemName(baseName());
        el.download.disabled = false;
        el.download.textContent = 'Download PDF';
        el.after.textContent = fmt(merged.length);
        el.report.innerHTML = `<div class="rep"><span>operation</span><b>${items.length} file(s) → 1 PDF</b></div>`
          + `<div class="rep"><span>sources</span><b>${kinds}</b></div>`
          + `<div class="rep"><span>parts</span><b>${produced.map((p) => p.name).join(', ')}</b></div>`
          + `<div class="rep"><span>output</span><b>${fmt(merged.length)}</b></div>`;
        setStatus(`PDF ready — ${items.length} file(s) merged into one document.`, 1);
      } else if (produced.length === 1) {
        state.out = produced[0].bytes;
        state.outKind = 'pdf';
        state.name = produced[0].name;
        el.download.disabled = false;
        el.download.textContent = 'Download PDF';
        el.after.textContent = fmt(produced[0].bytes.length);
        el.report.innerHTML = `<div class="rep"><span>operation</span><b>${items.length} file(s) → PDF</b></div>`
          + `<div class="rep"><span>sources</span><b>${kinds}</b></div>`
          + `<div class="rep"><span>page size</span><b>${pageSize === 'image' ? 'per image' : pageSize.toUpperCase()}</b></div>`
          + `<div class="rep"><span>output</span><b>${fmt(produced[0].bytes.length)}</b></div>`;
        setStatus(`PDF ready — ${items.length} file(s) in one document.`, 1);
      } else {
        state.out = zipFile(produced.map((p) => [p.name, p.bytes]));
        state.outKind = 'zip';
        state.name = stemName(baseName());
        el.download.disabled = false;
        el.download.textContent = `Download ${produced.length} PDFs (.zip)`;
        el.after.textContent = fmt(state.out.length);
        el.report.innerHTML = produced.map((p) => `<div class="rep"><span>${p.name}</span><b>${fmt(p.bytes.length)}</b></div>`).join('');
        setStatus(`Built ${produced.length} PDFs (bundled as one .zip).`, 1);
      }
    }
  } catch (err) {
    setStatus('Failed: ' + (err.message || String(err)), 0);
  } finally {
    state.busy = false; el.run.disabled = false;
  }
}

async function pageAction(kind) {
  if (!state.pageInfo) { setStatus('Load a PDF first.', 0); return; }
  const sel = selectedIndices();
  if (!sel.length) { setStatus('Tick at least one page.', 0); return; }
  try {
    let bytes;
    if (kind === 'rotate') {
      bytes = rotatePages(state.bytes, sel, Number($('rotateDeg').value));
      // refresh page info from the new bytes
      state.pageInfo = readPages(bytes);
      state.order = state.pageInfo.pages.map((_, i) => i);
      renderPageCards();
    } else if (kind === 'delete') {
      const keep = state.order.map((_, i) => i).filter((i) => !sel.includes(state.order[i]));
      bytes = applyPageOrder(state.bytes, keep);
      state.pageInfo = readPages(bytes);
      state.order = state.pageInfo.pages.map((_, i) => i);
      renderPageCards();
      el.docInfo.textContent = `${state.pageInfo.pages.length} pages · ${fmt(bytes.length)}`;
    } else if (kind === 'extract') {
      bytes = extractPages(state.bytes, sel);
    }
    showResult(bytes, null, 'Pages ' + kind);
    setStatus(kind + ' applied.', 1);
  } catch (err) { setStatus('Failed: ' + err.message, 0); }
}

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function download() {
  if (!state.out) return;
  const base = stemName(baseName());
  if (state.outKind === 'docx') {
    saveBlob(new Blob([state.out], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), base + '.docx');
  } else if (state.outKind === 'text') {
    saveBlob(new Blob([state.out], { type: 'text/plain;charset=utf-8' }), base + '.txt');
  } else if (state.outKind === 'zip') {
    saveBlob(new Blob([state.out], { type: 'application/zip' }), base + '.zip');
  } else if (state.outKind === 'images') {
    const imgs = state.outExtra || [];
    if (!imgs.length) return;
    // One image: download it directly. Several: hand over the first, the .zip
    // button ships the rest, so a single click never silently loses files.
    const pick = imgs[0];
    saveBlob(new Blob([pick.bytes], { type: pick.ext === 'png' ? 'image/png' : 'image/jpeg' }),
      `${base}-p${pick.page}-${pick.name}.${pick.ext}`);
  } else {
    saveBlob(new Blob([state.out], { type: 'application/pdf' }), base + '-cascade.pdf');
  }
}

function downloadAllImages() {
  const imgs = state.outExtra || [];
  if (!imgs.length) return;
  const files = imgs.map((i) => [`${baseName()}-p${String(i.page).padStart(2, '0')}-${i.name}.${i.ext}`, i.bytes]);
  saveBlob(new Blob([zipFile(files)], { type: 'application/zip' }), stemName(baseName()) + '-images.zip');
}

/* ── wiring ───────────────────────────────────────────────────── */
document.querySelectorAll('.tool').forEach((b) => b.addEventListener('click', () => switchTool(b.dataset.tool)));
el.input.addEventListener('change', (e) => {
  const files = [...(e.target.files || [])];
  if (state.tool === 'merge') {
    el.mergeList.innerHTML = '<p class="hint">Reading…</p>';
    Promise.all(files.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })))
      .then((items) => { state.mergeFiles.push(...items); refreshMergeList(); setStatus(`${items.length} PDF(s) added to merge.`, 1); });
    e.target.value = '';
  } else if (state.tool === 'topdf') {
    acceptConvertFiles(files).then(() => { e.target.value = ''; });
  } else {
    acceptFile(files[0]);
  }
});
el.run.addEventListener('click', run);
el.download.addEventListener('click', download);
if (el.downloadZip) el.downloadZip.addEventListener('click', downloadAllImages);
el.scale.addEventListener('input', updateLabels);
el.quality.addEventListener('input', updateLabels);
$('wmSize').addEventListener('input', updateLabels);
if ($('margin')) $('margin').addEventListener('input', () => { $('marginVal').textContent = $('margin').value + ' pt'; });
if ($('pageScale')) $('pageScale').addEventListener('input', updateLabels);
if ($('fontInput')) $('fontInput').addEventListener('change', (e) => { loadFontFile(e.target.files[0]); e.target.value = ''; });
if ($('clearConvBtn')) $('clearConvBtn').addEventListener('click', () => {
  state.convFiles = []; refreshConvList(); syncRunState(); setStatus('Queue cleared.', 0);
});
if ($('extractMode')) $('extractMode').addEventListener('change', (e) => {
  const mode = e.target.value;
  $('pageScaleWrap').hidden = mode !== 'pages';
  $('keepBreaksWrap').hidden = mode !== 'docx';
});
$('rotateBtn').addEventListener('click', () => pageAction('rotate'));
$('deleteBtn').addEventListener('click', () => pageAction('delete'));
$('extractBtn').addEventListener('click', () => pageAction('extract'));
$('resetOrderBtn').addEventListener('click', () => { state.order = state.pageInfo ? state.pageInfo.pages.map((_, i) => i) : []; renderPageCards(); });
$('addMergeBtn').addEventListener('click', () => { switchTool('merge'); el.input.click(); });
$('mergeBtn').addEventListener('click', () => { switchTool('merge'); run(); });
$('wmBtn').addEventListener('click', () => { switchTool('watermark'); run(); });
if ($('addConvBtn')) $('addConvBtn').addEventListener('click', () => { switchTool('topdf'); el.input.click(); });

el.stage.addEventListener('dragover', (e) => { e.preventDefault(); el.stage.classList.add('over'); });
el.stage.addEventListener('dragleave', () => el.stage.classList.remove('over'));
el.stage.addEventListener('drop', (e) => {
  e.preventDefault(); el.stage.classList.remove('over');
  const files = [...(e.dataTransfer.files || [])];
  if (state.tool === 'merge') {
    Promise.all(files.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })))
      .then((items) => { state.mergeFiles.push(...items); refreshMergeList(); });
  } else if (state.tool === 'topdf') acceptConvertFiles(files);
  else acceptFile(files[0]);
});
window.addEventListener('paste', (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  for (const it of items) {
    if (it.kind !== 'file') continue;
    const f = it.getAsFile();
    if (!f) continue;
    if (state.tool === 'topdf') { acceptConvertFiles([f]); e.preventDefault(); return; }
    if (it.type === 'application/pdf' || /\.pdf$/i.test(f.name || '')) { acceptFile(f); e.preventDefault(); return; }
  }
});

switchTool('compress');
updateLabels();

/* test/debug handle */
window.__cascade = {
  acceptFile, run, options, processImage, switchTool, pageAction,
  readPages, applyPageOrder, rotatePages, extractPages, mergePDFs, addWatermark, compressPDF,
  addMergeFile(name, bytes) { state.mergeFiles.push({ name, bytes: new Uint8Array(bytes) }); refreshMergeList(); },
  addConvertFile(name, bytes) { const ext = extOf(name); state.convFiles.push({ name, ext, bytes: new Uint8Array(bytes) }); refreshConvList(); syncRunState(); },
  pdfToDocx, pdfToImages, docxToPDF, imagesToPDF, markdownToPDF, renderPages, ensureFont,
  download, downloadAllImages, get convCount() { return state.convFiles.length; },
  setFile(name, bytes) { return acceptFile({ name, type: 'application/pdf', arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }); },
  get state() {
    return {
      name: state.name, tool: state.tool,
      bytes: state.bytes ? state.bytes.length : 0,
      out: state.out ? state.out.length : 0,
      busy: state.busy, pages: state.pageInfo ? state.pageInfo.pages.length : 0,
      order: [...state.order], mergeCount: state.mergeFiles.length,
      outKind: state.outKind, images: state.outExtra ? state.outExtra.length : 0,
      outFile: state.outFile || null, font: state.fontName || null,
    };
  },
  outBase64() {
    if (!state.out) return null;
    let s = ''; const CH = 32768;
    for (let i = 0; i < state.out.length; i += CH) s += String.fromCharCode.apply(null, state.out.subarray(i, i + CH));
    return btoa(s);
  },
};
