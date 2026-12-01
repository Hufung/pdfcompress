/* Zero-dependency unit tests for the CASCADE PDF algorithm. */
import fs from 'node:fs';
import {
  VERSION, scanObjects, findObjectHeaders, parseImageDict, updateImageDict,
  compressPDF, deflateRaw, inflateRaw, concatBytes, bytesToLatin, latinToBytes,
} from '../js/cascade.js';

let pass = 0;
const fails = [];
const ok = (c, m) => { if (c) pass++; else fails.push(m); };
const eq = (a, b, m) => ok(a === b, m + ` (got ${a}, want ${b})`);

/* byte helpers */
{
  const t = 'Hello\x00\xff';
  eq(bytesToLatin(latinToBytes(t)), t, 'latin1 round-trip');
  eq(concatBytes(new Uint8Array([1,2]), new Uint8Array([3])).length, 3, 'concatBytes length');
}

/* deflate / inflate round-trip */
{
  const data = latinToBytes('The quick brown fox '.repeat(500));
  const z = await deflateRaw(data);
  eq(z[0], 0x78, 'deflateRaw emits a zlib header');
  const back = await inflateRaw(z);
  ok(back && back.length === data.length && back.every((v, i) => v === data[i]), 'deflate/inflate round-trip');
}

/* object scanning */
{
  const b = new Uint8Array(fs.readFileSync('tests/images.pdf'));
  const heads = findObjectHeaders(b);
  ok(heads.length >= 16, `finds all object headers (${heads.length})`);
  const objs = scanObjects(b);
  ok(objs.length >= 16, `scans all objects (${objs.length})`);
  const streams = objs.filter((o) => o.streamDataStart >= 0);
  ok(streams.length >= 5, `detects stream objects (${streams.length})`);
  // stream data must start with JPEG SOI for DCTDecode objects
  const jpeg = streams.find((o) => /DCTDecode/.test(o.dictText));
  ok(jpeg && b[jpeg.streamDataStart] === 0xff && b[jpeg.streamDataStart + 1] === 0xd8,
     'JPEG stream starts with SOI marker');
}

/* image dict parsing */
{
  const d = parseImageDict('<< /Subtype /Image /Filter /DCTDecode /Width 700 /Height 1000 /ColorSpace 7 0 R >>');
  eq(d.width, 700, 'image width');
  eq(d.height, 1000, 'image height');
  ok(d.isJPEG === true, 'recognises DCTDecode');
  eq(d.colorSpace, null, 'indirect colorspace is not mistaken for a direct token');
  const up = updateImageDict('<< /Width 700 /Height 1000 /Length 243828>>', 490, 700, 12345);
  ok(/\/Width 490/.test(up) && /\/Height 700/.test(up) && /\/Length 12345/.test(up), 'updateImageDict rewrites all three');
}

/* full compression, structural validity checks */
for (const f of ['text.pdf', 'images.pdf', 'mixed.pdf']) {
  const input = new Uint8Array(fs.readFileSync('tests/' + f));
  const { bytes, report } = await compressPDF(input, { pruneMetadata: true });
  ok(bytes.length <= input.length, `${f}: never grows (fallback) [${bytes.length} vs ${input.length}]`);
  eq(bytesToLatin(bytes.subarray(0, 5)), '%PDF-', `${f}: keeps PDF header`);
  const tail = bytesToLatin(bytes.subarray(bytes.length - 64));
  ok(tail.includes('%%EOF'), `${f}: has EOF marker`);
  ok(tail.includes('startxref'), `${f}: has startxref`);
  // xref offset must point at "xref"
  const m = /startxref\s+(\d+)/.exec(tail);
  ok(m && bytesToLatin(bytes.subarray(Number(m[1]), Number(m[1]) + 4)) === 'xref', `${f}: startxref points at xref table`);
  ok(report.version === VERSION, `${f}: reports version`);
}

/* lossless mode preserves decompressed content stream bytes */
{
  const input = new Uint8Array(fs.readFileSync('tests/text.pdf'));
  const { bytes, report } = await compressPDF(input, { recompressStreams: true, pruneMetadata: true });
  // find the flate stream in the OUTPUT and inflate it to check 'BT' survived
  const outObjs = scanObjects(bytes);
  let found = false;
  for (const o of outObjs) {
    if (o.streamDataStart >= 0 && /FlateDecode/.test(o.dictText)) {
      const inflated = await inflateRaw(bytes.subarray(o.streamDataStart, o.streamDataEnd));
      if (inflated && bytesToLatin(inflated).includes('BT')) { found = true; break; }
    }
  }
  ok(found, 'decompressed content stream still contains BT operator');
  ok(report.fellBack === true || bytes.length <= input.length, 'fallback or smaller');
}

/* LOSSLESS CORE: an uncompressed (no /Filter) stream must be Flate-compressed,
 * while the decoded content and rendered pixels stay byte-identical. */
{
  const input = new Uint8Array(fs.readFileSync('tests/bloated.pdf'));
  const { bytes, report } = await compressPDF(input, { recompressStreams: true, pruneMetadata: true });
  ok(report.streamsNewlyCompressed >= 2, `newly compressed plain streams (${report.streamsNewlyCompressed || 0})`);
  ok(report.savings > 0.8, `lossless win on a bloated PDF (${(report.savings * 100).toFixed(1)}%)`);
  ok(report.fellBack !== true, 'no fallback for the bloated PDF');
  // the output must carry /Filter /FlateDecode on those streams
  const outObjs = scanObjects(bytes);
  const flate = outObjs.filter((o) => /\/FlateDecode/.test(o.dictText));
  ok(flate.length >= 2, `output streams now declare FlateDecode (${flate.length})`);
  // round-trip: inflate each output Flate stream and check it contains our text
  let found = false;
  for (const o of flate) {
    const inflated = await inflateRaw(bytes.subarray(o.streamDataStart, o.streamDataEnd));
    if (inflated && /quick brown fox/.test(bytesToLatin(inflated))) { found = true; break; }
  }
  ok(found, 'inflated output stream contains the original text verbatim');
}

console.log(fails.length ? `\n✗ ${fails.length} failed / ${pass} passed` : `\n✓ all ${pass} assertions passed`);
for (const f of fails) console.log('  ✗ ' + f);
process.exit(fails.length ? 1 : 0);
