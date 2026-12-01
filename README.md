# CASCADE Studio

**A PDF toolkit written from scratch in JavaScript.** No pdf-lib, no
Ghostscript, no server. Compress, reorder, rotate, delete, extract, merge and
watermark PDFs — entirely inside your browser tab.

Live: **https://hufung.github.io/pdfcompress/**

## Tools

| tool | what it does |
|---|---|
| **Compress** | Three presets: Lossless (Flate-pack plain streams + re-deflate + prune metadata, pixel-identical), Balanced (70% photos, q72), Aggressive (50% photos, q60). |
| **Pages** | Lists every page as a card. Drag to reorder, tick to select, then Rotate (+90/180/+270), Delete, Extract selected pages, or Reset order. |
| **Merge** | Add multiple PDFs, drag the file cards into the order you want, then Merge all. Objects are renumbered into disjoint ranges so no references collide. |
| **Watermark** | Stamp text (e.g. `DRAFT`) onto every page. Handles both inline and indirect `/Resources` and `/Contents` arrays; works on generator-produced PDFs. |

The bottom action bar runs the active tool and downloads the resulting PDF.
The result panel reports before/after size and what the algorithm did.

## The algorithm

`js/cascade.js` is pure byte-level PDF logic (no DOM, runs under Node):

1. **Object scan** — never trust the xref; scan `N G obj` headers, span to the
   next header (robust against `endobj` bytes inside binary JPEG streams).
2. **Stream pass** — inflate/re-deflate Flate streams; **compress streams with
   no `/Filter` for the first time** (the lossless core); leave JPEG/LZW/CCITT
   streams alone.
3. **Metadata prune** — inert `/PieceInfo`, dangling `/Metadata`, empty `/ID`.
4. **Image pass** (opt-in) — DCTDecode JPEGs decoded with `createImageBitmap`,
   downscaled on a canvas, re-encoded with `toBlob`, `/Width /Height /Length`
   rewritten.
5. **xref rebuild** — classic xref with corrected offsets; `/Root` from the
   final trailer (last match, important after merges).
6. **Safety fallback** — if rebuilt bytes are larger, return the original.

`js/edit.js` is the page engine — it edits the page tree (`/Kids`, `/Rotate`,
`/Contents`, `/Resources`), renumbers objects on merge, and reuses the same
serialiser. Every operation keeps page counts, text and references intact.

Encrypted PDFs are not supported (decrypt first).

## Measured results

Fixtures driven through a real headless Chromium (canvas image path exercised),
outputs re-opened with PyMuPDF to verify page counts, image counts, extracted
text and rendered pixels:

| fixture | preset | input | output | saved | render PSNR |
|---|---|---|---|---|---|
| bloated.pdf (2 pages, plain streams) | lossless | 149 KB | 5.0 KB | **96.6%** | ∞ (pixel-identical) |
| text.pdf (1 page, text) | lossless | 1.1 KB | 1.1 KB | 0% (correct fallback) | ∞ |
| images.pdf (3 photos) | balanced | 735 KB | 93 KB | **87.3%** | 35.3 dB |
| mixed.pdf (text + photo) | aggressive | 248 KB | 13 KB | **94.6%** | 41.9 dB |

Editing E2E (real UI clicks → output verified): reorder, rotate 90°, delete a
page, merge 2 PDFs into 3 pages, watermark text present on every page. All pass
with no MuPDF syntax warnings.

## Develop

```bash
python3 -m http.server 8080          # ES modules need a server
node tests/core.test.mjs             # 38 assertions, compression engine
node tests/edit.test.mjs             # 16 assertions, editing engine
python3 tests/e2e_cascade.py         # compression E2E (server on :8140)
python3 tests/e2e_studio.py          # full UI E2E (server on :8140)
```

`js/cascade.js` + `js/edit.js` are pure algorithm (no DOM). `js/app.js` supplies
the UI and canvas processor.

## Licence

MIT.
