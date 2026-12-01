/* CASCADE browser layer — wires the pure engine to file intake + canvas image
 * processing + download. No third-party requests.
 */
import {
  VERSION, scanObjects, compressPDF, parseImageDict,
} from './cascade.js';

const $ = (id) => document.getElementById(id);
const el = {
  stage: $('stage'), input: $('input'), run: $('run'),
  preset: $('preset'), scale: $('scale'), quality: $('quality'),
  qualityVal: $('qualityVal'), scaleVal: $('scaleVal'),
  result: $('result'), report: $('report'), status: $('status'),
  before: $('before'), after: $('after'), bar: $('bar'),
};

const state = { bytes: null, name: '', busy: false };

function setStatus(text, p) {
  el.status.textContent = text;
  el.bar.style.width = Math.round((p || 0) * 100) + '%';
  el.status.classList.toggle('on', !!text);
}
function fmt(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(2) + ' MB';
}

/* ── canvas image processor (the lossy algorithm's browser half) ── */
async function processImage({ bytes, width, height, targetWidth, targetHeight, quality }) {
  const blob = new Blob([bytes], { type: 'image/jpeg' });
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    // Safari fallback
    const url = URL.createObjectURL(blob);
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
    bitmap = img;
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  const c = document.createElement('canvas');
  c.width = targetWidth; c.height = targetHeight;
  const g = c.getContext('2d');
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
  if (bitmap.close) bitmap.close();
  const outBlob = await new Promise((res) => c.toBlob(res, 'image/jpeg', quality));
  if (!outBlob) return null;
  return {
    bytes: new Uint8Array(await outBlob.arrayBuffer()),
    width: targetWidth,
    height: targetHeight,
  };
}

/* ── presets ─────────────────────────────────────────────────── */
function options() {
  const scale = Number(el.scale.value);
  const quality = Number(el.quality.value) / 100;
  const preset = el.preset.value;
  if (preset === 'lossless') {
    return { recompressStreams: true, pruneMetadata: true, imageProcessor: null };
  }
  if (preset === 'aggressive') {
    return { recompressStreams: true, pruneMetadata: true, imageProcessor: processImage,
      imageScale: Math.min(scale, 0.5), imageQuality: Math.min(quality, 0.6), minImageEdge: 200 };
  }
  return { recompressStreams: true, pruneMetadata: true, imageProcessor: processImage,
    imageScale: scale, imageQuality: quality, minImageEdge: 240 };
}

function updateLabels() {
  el.scaleVal.textContent = Math.round(Number(el.scale.value) * 100) + '%';
  el.qualityVal.textContent = el.quality.value + '%';
}

/* ── intake ─────────────────────────────────────────────────── */
async function acceptFile(file) {
  if (!file) return;
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
    setStatus('That is not a PDF.', 0); return;
  }
  state.bytes = new Uint8Array(await file.arrayBuffer());
  state.name = file.name;
  el.run.disabled = false;
  el.result.hidden = true;
  setStatus(`Loaded ${file.name} (${fmt(state.bytes.length)}). Ready.`, 1);
}

/* ── run ────────────────────────────────────────────────────── */
async function run() {
  if (!state.bytes || state.busy) return;
  state.busy = true;
  el.run.disabled = true;
  try {
    setStatus('Scanning objects…', 0.05);
    await new Promise((r) => setTimeout(r, 10));
    const { bytes, report } = await compressPDF(state.bytes, options());
    const pct = (report.savings * 100).toFixed(1);
    el.before.textContent = fmt(report.inputBytes);
    el.after.textContent = fmt(report.outputBytes);
    el.report.innerHTML = [
      ['objects', report.objects],
      ['streams recompressed', report.streamsRecompressed],
      ['plain streams packed', report.streamsNewlyCompressed || 0],
      ['images downsampled', report.imagesDownsampled || 0],
      ['metadata pruned', report.metadataRemoved],
      ['saved', report.fellBack ? '0% (kept original)' : pct + '%'],
      ['engine', VERSION],
    ].map(([k, v]) => `<div class="rep"><span>${k}</span><b>${v}</b></div>`).join('');
    el.result.hidden = false;
    state.out = bytes;
    setStatus(`Done — ${pct}% smaller.`, 1);
  } catch (err) {
    setStatus('Failed: ' + (err.message || String(err)), 0);
  } finally {
    state.busy = false;
    el.run.disabled = false;
  }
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

/* ── wiring ─────────────────────────────────────────────────── */
el.input.addEventListener('change', () => acceptFile(el.input.files && el.input.files[0]));
el.run.addEventListener('click', run);
$('download').addEventListener('click', download);
el.scale.addEventListener('input', updateLabels);
el.quality.addEventListener('input', updateLabels);

el.stage.addEventListener('dragover', (e) => { e.preventDefault(); el.stage.classList.add('over'); });
el.stage.addEventListener('dragleave', () => el.stage.classList.remove('over'));
el.stage.addEventListener('drop', (e) => {
  e.preventDefault(); el.stage.classList.remove('over');
  acceptFile(e.dataTransfer.files && e.dataTransfer.files[0]);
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

updateLabels();

/* test/debug handle */
window.__cascade = {
  acceptFile, run, options, processImage,
  get state() { return { name: state.name, bytes: state.bytes ? state.bytes.length : 0, out: state.out ? state.out.length : 0, busy: state.busy }; },
  compressPDF,
};
