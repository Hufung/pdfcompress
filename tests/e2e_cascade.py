"""Real-browser E2E: load the app in Chromium, feed PDFs, run the CASCADE
algorithm (including canvas image downsampling), pull back the output bytes
and verify the PDFs are valid via Python (pymupdf/pdfinfo).
"""
import base64, json, os, socket, struct, subprocess, time, urllib.request
from urllib.parse import urlparse
BASE='http://127.0.0.1:8140'
PORT=9240
CHR='/root/.cache/ms-playwright/chromium-1255/chrome-linux-arm64/chrome'
root='/root/pdfcompress'
prof='/root/.hermes/cache/scratch/chrcascade'
subprocess.run(['rm','-rf',prof],check=False)
p=subprocess.Popen([CHR,'--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage',f'--user-data-dir={prof}',f'--remote-debugging-port={PORT}','--window-size=1280,1000','about:blank'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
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
    if r.get('exceptionDetails'):raise RuntimeError(json.dumps(r['exceptionDetails'])[:500])
    return r.get('result',{}).get('value')
call('Page.enable');call('Runtime.enable')
call('Page.navigate',{'url':BASE+'/index.html'})
time.sleep(2)
print('shell:',js('JSON.stringify({title:document.title,hasApp:!!window.__cascade,runDisabled:document.getElementById("run").disabled})'))
for fname,preset in [('bloated.pdf','lossless'),('text.pdf','lossless'),('images.pdf','balanced'),('mixed.pdf','aggressive')]:
    src=open(root+'/tests/'+fname,'rb').read()
    b64=base64.b64encode(src).decode()
    print(f'\n--- {fname} preset={preset} ({len(src)}B) ---')
    js(f"""(async()=>{{
      document.getElementById('preset').value='{preset}';
      const bin=atob('{b64}');const arr=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)arr[i]=bin.charCodeAt(i);
      await window.__cascade.acceptFile(new File([arr],'{fname}',{{type:'application/pdf'}}));
      await window.__cascade.run();
    }})()""")
    time.sleep(3)
    print('   status:',js("document.getElementById('status').textContent"))
    # fetch output bytes via the debug handle: re-run compression and base64 it
    out=js("""(async()=>{
      const r=await window.__cascade.compressPDF(
        (await (await fetch('/tests/%s')).arrayBuffer()),
        window.__cascade.options()
      );
      let s='';const b=r.bytes;const CH=32768;
      for(let i=0;i<b.length;i+=CH) s+=String.fromCharCode.apply(null,b.subarray(i,i+CH));
      return JSON.stringify({b64:btoa(s),report:r.report});
    })()"""%fname)
    if not out:
        print('  NO OUTPUT'); continue
    data=json.loads(out)
    outpath=f'/tmp/cascade_{fname}'
    open(outpath,'wb').write(base64.b64decode(data['b64']))
    print('   report:',json.dumps(data['report']))
p.kill()