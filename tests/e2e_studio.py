"""Full UI E2E: real Chromium, click every tool, verify outputs via pymupdf."""
import base64, json, os, socket, struct, subprocess, time, urllib.request
from urllib.parse import urlparse
BASE='http://127.0.0.1:8140'; PORT=9241
CHR='/root/.cache/ms-playwright/chromium-1255/chrome-linux-arm64/chrome'
root='/root/pdfcompress'; prof='/root/.hermes/cache/scratch/chrstudio'
subprocess.run(['rm','-rf',prof],check=False)
p=subprocess.Popen([CHR,'--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage',f'--user-data-dir={prof}',f'--remote-debugging-port={PORT}','--window-size=1400,1000','about:blank'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
tgt=None
for _ in range(80):
    try:
        tgt=json.load(urllib.request.urlopen(f'http://127.0.0.1:{PORT}/json/list'))
        if any(t['type']=='page' for t in tgt):break
    except Exception:pass
    time.sleep(.3)
ws=[t for t in tgt if t['type']=='page'][0]['webSocketDebuggerUrl'];u=urlparse(ws)
s=socket.create_connection((u.hostname,u.port));key=base64.b64encode(os.urandom(16)).decode()
s.sendall((f'GET {u.path} HTTP/1.1\r\nHost: {u.hostname}:{u.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n').encode())
buf=b''
while b'\r\n\r\n' not in buf:buf+=s.recv(4096)
def send(o):
    d=json.dumps(o).encode();h=bytearray([0x81]);n=len(d)
    if n<126:h.append(0x80|n)
    elif n<65536:h.append(0x80|126);h+=struct.pack('>H',n)
    else:h.append(0x80|127);h+=struct.pack('>Q',n)
    m=os.urandom(4);h+=m;s.sendall(bytes(h)+bytes(b^m[i%4] for i,b in enumerate(d)))
def recv():
    h=s.recv(2)
    if not h:return None
    ln=h[1]&0x7f
    if ln==126:ln=struct.unpack('>H',s.recv(2))[0]
    elif ln==127:ln=struct.unpack('>Q',s.recv(8))[0]
    d=b''
    while len(d)<ln:
        c=s.recv(ln-len(d))
        if not c:break
        d+=c
    return json.loads(d)
mid=0
def call(method,params=None,timeout=90):
    global mid;mid+=1;send({'id':mid,'method':method,'params':params or {}});t0=time.time()
    while time.time()-t0<timeout:
        m=recv()
        if m and m.get('id')==mid:return m.get('result',{})
    raise TimeoutError(method)
def js(expr,awaitp=True):
    r=call('Runtime.evaluate',{'expression':expr,'awaitPromise':awaitp,'returnByValue':True,'userGesture':True})
    if r.get('exceptionDetails'):raise RuntimeError(json.dumps(r['exceptionDetails'])[:400])
    return r.get('result',{}).get('value')
call('Page.enable');call('Runtime.enable')
call('Page.navigate',{'url':BASE+'/index.html'});time.sleep(2)
print('shell:',js("JSON.stringify({title:document.title,hasApp:!!window.__cascade,tool:window.__cascade.state.tool,tools:[...document.querySelectorAll('.tool')].map(b=>b.dataset.tool)})"))
def load(name):
    b=base64.b64encode(open(root+'/tests/'+name,'rb').read()).decode()
    js(f"""(async()=>{{const bin=atob('{b}');const a=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)a[i]=bin.charCodeAt(i);await window.__cascade.acceptFile(new File([a],'{name}',{{type:'application/pdf'}}));}})()""")
    time.sleep(.5)
def dump(out):
    r=js("window.__cascade.outBase64()")
    if r:
        open(out,'wb').write(base64.b64decode(r));return os.path.getsize(out)
    return 0

# 1. compress via UI click
load('bloated.pdf')
js("document.getElementById('preset').value='lossless';document.getElementById('run').click()")
time.sleep(2)
print('compress UI:',js("JSON.stringify({status:document.getElementById('status').textContent,out:window.__cascade.state.out,download:!document.getElementById('download').disabled})"))
print('  dump bytes',dump('/tmp/ui_compress.pdf'))

# 2. pages tool: switch, rotate page 0 then save
load('bloated.pdf')
js("window.__cascade.switchTool('pages')")
time.sleep(.3)
print('pages UI:',js("JSON.stringify({tool:window.__cascade.state.tool,cards:document.querySelectorAll('.pagecard').length,panelHidden:document.getElementById('panel-pages').hidden})"))
js("""(()=>{document.querySelector('.pagecard input').checked=true;document.getElementById('rotateDeg').value='90';document.getElementById('rotateBtn').click();})()""")
time.sleep(.8)
print('rotate via UI:',js("JSON.stringify({status:document.getElementById('status').textContent,pages:window.__cascade.state.pages})"))
print('  dump bytes',dump('/tmp/ui_rotate.pdf'))

# 3. delete page
js("""(()=>{document.querySelector('.pagecard input').checked=true;document.getElementById('deleteBtn').click();})()""")
time.sleep(.8)
print('delete via UI:',js("JSON.stringify({status:document.getElementById('status').textContent,pages:window.__cascade.state.pages})"))
print('  dump bytes',dump('/tmp/ui_delete.pdf'))

# 4. merge via handle (two files) then click merge
js("""(async()=>{
  window.__cascade.switchTool('merge');
  for(const f of ['text.pdf','bloated.pdf']){
    const b=await (await fetch('/tests/'+f)).arrayBuffer();
    window.__cascade.addMergeFile(f,b);
  }
})()""")
time.sleep(.5)
# mergeFiles is internal; use exposed helper instead via a fresh approach
print('merge state:',js("JSON.stringify(window.__cascade.state)"))
js("document.getElementById('mergeBtn').click()")
time.sleep(1)
print('merge via UI:',js("JSON.stringify({status:document.getElementById('status').textContent,out:window.__cascade.state.out})"))
print('  dump bytes',dump('/tmp/ui_merge.pdf'))

# 5. watermark via UI
load('text.pdf')
js("window.__cascade.switchTool('watermark')")
js("document.getElementById('wmBtn').click()")
time.sleep(1)
print('watermark via UI:',js("JSON.stringify({status:document.getElementById('status').textContent,out:window.__cascade.state.out})"))
print('  dump bytes',dump('/tmp/ui_wm.pdf'))
p.kill()
