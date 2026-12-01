# CASCADE

**A PDF compressor written from scratch in JavaScript.** No pdf-lib, no
Ghostscript, no server. Drop a PDF in — streams are recompressed, dead metadata
is stripped, and embedded photos are re-encoded at a lower resolution — all
inside your browser tab.

Live: **https://hufung.github.io/pdfcompress/**

## The algorithm

CASCADE parses the PDF at the byte level. It never trusts the xref table: it
scans for `N G obj` headers and derives each object's span from the next
header, which is robust against binary stream data that happens to contain the
bytes `endobj`.

1. **Object scan** — `findObjectHeaders` and `scanObjects` build a model of
   every indirect object, its dictionary and its stream (`/Length`, including
   indirect lengths).
2. **Stream pass** — FlateDecode streams are inflated (`DecompressionStream`,
   with zlib-header detection) and re-deflated (`CompressionStream`); a stream
   is only replaced when the new bytes are genuinely smaller. **Streams with no
   `/Filter` at all are compressed for the first time** by adding
   `/Filter /FlateDecode` — this is the core of lossless mode.
3. **Metadata prune** — inert `/PieceInfo`, dangling `/Metadata` references
   and empty `/ID` arrays are removed.
4. **Image pass** (opt-in, the big win) — DCTDecode (JPEG) XObjects are decoded
   with `createImageBitmap`, drawn onto a smaller canvas, and re-encoded with
   `toBlob('image/jpeg', quality)`. `/Width`, `/Height` and `/Length` are
   rewritten. Object numbers and all references are preserved.
5. **xref rebuild** — a compact classic `xref` table is emitted with corrected
   byte offsets, and `/Root` is taken from the original trailer (or found by
   locating the `/Type /Catalog` object).
6. **Safety fallback** — if the rebuilt file is larger than the input, the
   original bytes are returned unchanged. You never get a "compressed" file
   that grew.

Encrypted PDFs are not supported (decrypt first). Text and vector content are
never rasterised — only compressed streams and JPEG images change.

## Presets

- **Balanced** — 70% image scale, JPEG quality 72.
- **Lossless** — Flate-pack uncompressed streams + re-deflate existing ones +
  prune metadata. No image changes; decoded content is byte-identical.
- **Aggressive** — 50% scale, quality 60, min edge 200 px.

## Measured results

On synthetic fixtures (see `tests/`), driven through a real headless Chromium
so the canvas image path actually runs:

| fixture | preset | input | output | saved | render PSNR |
|---|---|---|---|---|---|
| bloated.pdf (2 pages, plain streams) | lossless | 149 KB | 5.0 KB | **96.6%** | ∞ (pixel-identical) |
| text.pdf (1 page, text) | lossless | 1.1 KB | 1.1 KB | 0% (correct fallback) | ∞ |
| images.pdf (3 photos) | balanced | 735 KB | 93 KB | **87.3%** | 35.3 dB |
| mixed.pdf (text + photo) | aggressive | 248 KB | 13 KB | **94.6%** | 41.9 dB |

Outputs were re-opened with PyMuPDF: page counts and image counts match the
originals, extracted text is identical, and for the lossless path rendered pages
are pixel-for-pixel identical (max channel difference 0).

## Develop

```bash
python3 -m http.server 8080          # ES modules need a server
node tests/core.test.mjs             # 33 assertions, zero dependencies
python3 tests/e2e_cascade.py         # real Chromium E2E (needs the server on :8140)
```

`js/cascade.js` is pure algorithm (no DOM) and runs under Node. `js/app.js`
supplies the canvas-based image processor and the UI.

## Licence

MIT.
