/* Unit tests for the pure-JS PDF editing engine. */
import fs from 'node:fs';
import {
  readPages, applyPageOrder, rotatePages, extractPages, mergePDFs, addWatermark,
} from '../js/edit.js';

let pass = 0; const fails = [];
const ok = (c, m) => { if (c) pass++; else fails.push(m); };
const B = (f) => new Uint8Array(fs.readFileSync('tests/' + f));

/* readPages */
{
  const p = readPages(B('bloated.pdf'));
  ok(p.pages.length === 2, `bloated has 2 pages (${p.pages.length})`);
  ok(p.pages[0].mediaBox[2] === 612, 'mediaBox parsed');
  const img = readPages(B('images.pdf'));
  ok(img.pages.length === 3, `images has 3 pages (${img.pages.length})`);
}

/* reorder */
{
  const out = applyPageOrder(B('bloated.pdf'), [1, 0]);
  const p = readPages(out);
  ok(p.pages.length === 2, 'reorder keeps page count');
  ok(p.pages[0].num === 4 && p.pages[1].num === 3, 'reorder swaps page order');
  const head = '%PDF-';
  ok(String.fromCharCode(...out.subarray(0, 5)) === head, 'reorder keeps PDF header');
}

/* delete / extract */
{
  const one = extractPages(B('bloated.pdf'), [1]);
  ok(readPages(one).pages.length === 1, 'extract one page');
  const none = applyPageOrder(B('bloated.pdf'), []);
  ok(readPages(none).pages.length === 0, 'delete all -> zero-page document');
}

/* rotate */
{
  const out = rotatePages(B('bloated.pdf'), [0], 90);
  const p = readPages(out);
  ok(p.pages[0].rotate === 90 && p.pages[1].rotate === 0, `only selected page rotated (${p.pages.map(x=>x.rotate)})`);
  const out2 = rotatePages(B('bloated.pdf'), [0], 180);
  ok(readPages(out2).pages[0].rotate === 180, '180 rotation');
}

/* merge */
{
  const out = mergePDFs([B('text.pdf'), B('bloated.pdf')]);
  const p = readPages(out);
  ok(p.pages.length === 3, `merge 1+2 = 3 pages (${p.pages.length})`);
  const nums = new Set(p.pages.map((x) => x.num));
  ok(nums.size === 3, 'merged pages have distinct object numbers');
  // merge 3
  const out3 = mergePDFs([B('text.pdf'), B('bloated.pdf'), B('images.pdf')]);
  ok(readPages(out3).pages.length === 6, 'merge 3 PDFs -> 6 pages');
}

/* watermark */
{
  const out = await addWatermark(B('bloated.pdf'), 'DRAFT', { fontSize: 60 });
  ok(readPages(out).pages.length === 2, 'watermark keeps page count');
  let t = '';
  for (let i = 0; i < out.length; i++) t += String.fromCharCode(out[i]);
  ok(t.includes('DRAFT'), 'watermark text embedded in a stream');
  ok(t.includes('/WmF1'), 'watermark font resource added');
}

console.log(fails.length ? `\n✗ ${fails.length} failed / ${pass} passed` : `\n✓ all ${pass} assertions passed`);
for (const f of fails) console.log('  ✗ ' + f);
process.exit(fails.length ? 1 : 0);
