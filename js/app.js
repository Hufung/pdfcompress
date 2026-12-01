/* CASCADE Studio — browser layer. Wires the pure algorithm (cascade.js) and
 * the page-editing engine (edit.js) to a tool-based UI. Zero dependencies.
 */
import { VERSION, compressPDF } from './cascade.js';
import {
  readPages, applyPageOrder, rotatePages, extractPages, mergePDFs, addWatermark,
} from './edit.js';

const $ = (id) => document.getElementById(id);
const el = {
  stage: $('stage'), input: $('input'), run: $('run'), download: $('download'),
  preset: $('preset'), scale: $('scale'), quality: $('quality'),
  scaleVal: $('scaleVal'), qualityVal: $('qualityVal'),
  status: $('status'), bar: $('bar'), before: $('before'), after: $('after'),
  report: $('report'), output: $('output'), docInfo: $('docInfo'),
  pages: $('pages'), mergeList: $('mergeList'),
};

const state = {
  bytes: null, name: '', out: null, busy: false,
  tool: 'compress', pageInfo: null, order: [], mergeFiles: [],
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
}

/* ── tool switching ───────────────────────────────────────────── */
function switchTool(tool) {
  state.tool = tool;
  document.querySelectorAll('.tool').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
  ['compress', 'pages', 'merge', 'watermark'].forEach((t) => {
    $('panel-' + t).hidden = t !== tool;
  });
  const labels = { compress: 'Compress', pages: 'Apply page order', merge: 'Merge all', watermark: 'Apply watermark' };
  el.run.textContent = labels[tool] || 'Run';
}

/* ── intake ───────────────────────────────────────────────────── */
async function acceptFile(file) {
  if (!file) return;
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') { setStatus('Not a PDF.', 0); return; }
  state.bytes = new Uint8Array(await file.arrayBuffer());
  state.name = file.name;
  state.out = null;
  el.download.disabled = true;
  el.output.hidden = true;
  el.run.disabled = false;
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

/* ── shared result display ────────────────────────────────────── */
function showResult(bytes, report, label) {
  state.out = bytes;
  el.download.disabled = false;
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

function download() {
  if (!state.out) return;
  const blob = new Blob([state.out], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = state.name.replace(/\.pdf$/i, '') + '-cascade.pdf';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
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
  } else {
    acceptFile(files[0]);
  }
});
el.run.addEventListener('click', run);
el.download.addEventListener('click', download);
el.scale.addEventListener('input', updateLabels);
el.quality.addEventListener('input', updateLabels);
$('wmSize').addEventListener('input', updateLabels);
$('rotateBtn').addEventListener('click', () => pageAction('rotate'));
$('deleteBtn').addEventListener('click', () => pageAction('delete'));
$('extractBtn').addEventListener('click', () => pageAction('extract'));
$('resetOrderBtn').addEventListener('click', () => { state.order = state.pageInfo ? state.pageInfo.pages.map((_, i) => i) : []; renderPageCards(); });
$('addMergeBtn').addEventListener('click', () => { switchTool('merge'); el.input.click(); });
$('mergeBtn').addEventListener('click', () => { switchTool('merge'); run(); });
$('wmBtn').addEventListener('click', () => { switchTool('watermark'); run(); });

el.stage.addEventListener('dragover', (e) => { e.preventDefault(); el.stage.classList.add('over'); });
el.stage.addEventListener('dragleave', () => el.stage.classList.remove('over'));
el.stage.addEventListener('drop', (e) => {
  e.preventDefault(); el.stage.classList.remove('over');
  const files = [...(e.dataTransfer.files || [])];
  if (state.tool === 'merge') {
    Promise.all(files.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })))
      .then((items) => { state.mergeFiles.push(...items); refreshMergeList(); });
  } else acceptFile(files[0]);
});
window.addEventListener('paste', (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  for (const it of items) {
    if (it.kind === 'file' && (it.type === 'application/pdf' || /\.pdf$/i.test(it.getAsFile()?.name || ''))) {
      acceptFile(it.getAsFile()); e.preventDefault(); return;
    }
  }
});

switchTool('compress');
updateLabels();

/* test/debug handle */
window.__cascade = {
  acceptFile, run, options, processImage, switchTool, pageAction,
  readPages, applyPageOrder, rotatePages, extractPages, mergePDFs, addWatermark, compressPDF,
  addMergeFile(name, bytes) { state.mergeFiles.push({ name, bytes: new Uint8Array(bytes) }); refreshMergeList(); },
  get state() {
    return {
      name: state.name, tool: state.tool,
      bytes: state.bytes ? state.bytes.length : 0,
      out: state.out ? state.out.length : 0,
      busy: state.busy, pages: state.pageInfo ? state.pageInfo.pages.length : 0,
      order: [...state.order], mergeCount: state.mergeFiles.length,
    };
  },
  outBase64() {
    if (!state.out) return null;
    let s = ''; const CH = 32768;
    for (let i = 0; i < state.out.length; i += CH) s += String.fromCharCode.apply(null, state.out.subarray(i, i + CH));
    return btoa(s);
  },
};
