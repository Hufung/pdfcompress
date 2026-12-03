"""Real-browser E2E for the two conversion directions.

Drives the actual UI (file input, dropdowns, buttons) in headless Chromium, then
verifies the downloaded bytes with python-docx and PyMuPDF — not just the status
line. Run with the repo served at http://127.0.0.1:8140.
"""
import base64, json, os, subprocess, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import Browser

ROOT = '/root/pdfcompress'
OUT = '/tmp/e2e_conv'
os.makedirs(OUT, exist_ok=True)
b = Browser('http://127.0.0.1:8140/index.html')
fails = []


def check(label, cond, detail=''):
    print(('PASS ' if cond else 'FAIL ') + label + (f' — {detail}' if detail else ''))
    if not cond:
        fails.append(label)


def upload(names):
    payload = json.dumps(names)
    b.js(f"""(async()=>{{
      const fl = new DataTransfer();
      for (const n of {payload}) {{
        const blob = await (await fetch('/tests/' + n)).blob();
        fl.items.add(new File([blob], n));
      }}
      const inp = document.getElementById('input');
      inp.files = fl.files;
      inp.dispatchEvent(new Event('change', {{bubbles:true}}));
    }})()""")
    time.sleep(1.2)


def status():
    return b.js("document.getElementById('status').textContent")


def state():
    return json.loads(b.js('JSON.stringify(window.__cascade.state)'))


def dump(name):
    r = b.js('window.__cascade.outBase64()')
    if not r:
        return None
    p = os.path.join(OUT, name)
    open(p, 'wb').write(base64.b64decode(r))
    return p


# ── 1. PDF → DOCX through the UI ─────────────────────────────────
b.js("window.__cascade.switchTool('extract')")
b.js("document.getElementById('extractMode').value='docx'")
upload(['mixed.pdf'])
check('PDF loaded for extract', state()['pages'] == 1, str(state()))
b.js("document.getElementById('run').click()")
time.sleep(3)
p = dump('mixed.docx')
check('PDF→DOCX produced bytes', bool(p) and os.path.getsize(p) > 5000 if p else False, status())
if p:
    from docx import Document
    d = Document(p)
    texts = [x.text for x in d.paragraphs if x.text.strip()]
    check('DOCX opens in python-docx', len(texts) >= 1, str(texts[:3]))
    check('DOCX keeps the PDF text', any('COMPRESSION TEST' in t for t in texts), str(texts[:2]))
    check('DOCX embeds the PDF image', len(d.inline_shapes) == 1, f'{len(d.inline_shapes)} shapes')
    check('download button says DOCX', 'DOCX' in b.js("document.getElementById('download').textContent"))

# ── 2. PDF → text ────────────────────────────────────────────────
b.js("document.getElementById('extractMode').value='text'")
b.js("document.getElementById('run').click()")
time.sleep(2)
p = dump('mixed.txt')
txt = open(p, encoding='utf-8').read() if p else ''
check('PDF→TXT has page marker and text', '--- page 1 ---' in txt and 'COMPRESSION' in txt, txt[:60])

# ── 3. PDF → page images (needs pdf.js from CDN) ─────────────────
b.js("document.getElementById('extractMode').value='pages'")
b.js("document.getElementById('pageScale').value='1.5'")
b.js("document.getElementById('run').click()")
time.sleep(25)
st = status()
imgs = state()['images']
check('PDF→page images rendered', imgs >= 1, f'{imgs} images; {st}')
if imgs:
    raw = b.js("(async()=>{const z=window.__cascade.state;return null})()")
    # first image bytes are reachable through download(); verify via zip
    r = b.js("""(()=>{const el=document.getElementById('downloadZip');return el ? !el.hidden : false})()""")
    check('zip button offered for multiple page images', bool(r) or imgs == 1, st)

# ── 4. mixed queue → one PDF (JPG + PNG + MD + DOCX) ─────────────
b.js("window.__cascade.switchTool('topdf')")
b.js("document.getElementById('mergeMode').value='one'")
b.js("document.getElementById('pdfPageSize').value='a4'")
upload(['tiny.png', 'tiny.jpg', 'sample.docx'])
b.js("""(()=>{
  const md = '# 合併測試\\n\\n這是中文段落，測試 **粗體** 與 *斜體*。\\n\\n- 一\\n- 二\\n';
  window.__cascade.addConvertFile('notes.md', new TextEncoder().encode(md));
})()""")
time.sleep(.5)
check('queue holds 4 files', b.js('window.__cascade.convCount') == 4, str(b.js('window.__cascade.convCount')))
b.js("document.getElementById('run').click()")
time.sleep(12)
p = dump('merged.pdf')
check('merged PDF produced', bool(p) and os.path.getsize(p) > 10000 if p else False, status())
check('merged output is a single PDF', state()['outKind'] == 'pdf', str(state()))
if p:
    import pymupdf
    doc = pymupdf.open(p)
    alltext = ' '.join(pg.get_text() for pg in doc)
    pics = sum(len(pg.get_images()) for pg in doc)
    check('merged PDF has every page', len(doc) >= 4, f'{len(doc)} pages')
    check('merged PDF kept DOCX text', 'CASCADE DOCX Fixture' in alltext, alltext[:80])
    check('merged PDF kept Markdown text', '合併測試' in alltext, repr(alltext[:80]))
    check('merged PDF kept the images', pics >= 3, f'{pics} images')

# ── 5. one PDF per file → zip ────────────────────────────────────
b.js("document.getElementById('mergeMode').value='each'")
b.js("document.getElementById('run').click()")
time.sleep(10)
check('per-file mode yields a zip', state()['outKind'] == 'zip', str(state()))
p = dump('split.zip')
if p:
    import zipfile
    z = zipfile.ZipFile(p)
    names = z.namelist()
    check('zip holds one PDF per source', len(names) == 3, str(names))
    check('zip names reflect the sources', 'images.pdf' in names and 'notes.pdf' in names, str(names))
    bad = z.testzip()
    check('zip is intact', bad is None, str(bad))

# ── 6. DOCX-only → PDF via the same UI ───────────────────────────
b.js("document.getElementById('clearConvBtn').click()")
upload(['sample.docx'])
b.js("document.getElementById('mergeMode').value='one'")
b.js("document.getElementById('run').click()")
time.sleep(8)
p = dump('docx-only.pdf')
if p:
    import pymupdf
    doc = pymupdf.open(p)
    t = ' '.join(pg.get_text() for pg in doc)
    check('DOCX→PDF via UI keeps headings and body', 'CASCADE DOCX Fixture' in t and 'Trailing paragraph' in t, t[:80])
    check('DOCX→PDF via UI keeps the picture', sum(len(pg.get_images()) for pg in doc) >= 1)

# ── 7. errors are reported, not swallowed ────────────────────────
b.js("document.getElementById('clearConvBtn').click()")
b.js("""(()=>{window.__cascade.addConvertFile('broken.png', new Uint8Array([1,2,3,4]));})()""")
b.js("document.getElementById('run').click()")
time.sleep(3)
check('bad input reports a clear error', 'Failed' in status(), status())

print('\nconsole:', b.console[-6:])
b.kill()
print(('ALL PASS' if not fails else 'FAILURES: ' + ', '.join(fails)))
sys.exit(1 if fails else 0)
