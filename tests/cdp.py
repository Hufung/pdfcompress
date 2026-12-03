"""Drive headless Chromium over CDP (stdlib only) for CASCADE UI checks."""
import base64, json, os, socket, struct, subprocess, threading, time, urllib.request
from urllib.parse import urlparse

CHR = '/root/.cache/ms-playwright/chromium-1255/chrome-linux-arm64/chrome'


class Browser:
    def __init__(self, url, port=9245, prof='/root/.hermes/cache/scratch/chrcascade', w=1280, h=1000):
        subprocess.run(['rm', '-rf', prof], check=False)
        self.p = subprocess.Popen([CHR, '--headless=new', '--no-sandbox', '--disable-gpu',
                                   '--disable-dev-shm-usage', f'--user-data-dir={prof}',
                                   f'--remote-debugging-port={port}', f'--window-size={w},{h}',
                                   'about:blank'],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        tgt = None
        for _ in range(100):
            try:
                tgt = json.load(urllib.request.urlopen(f'http://127.0.0.1:{port}/json/list'))
                if any(t['type'] == 'page' for t in tgt):
                    break
            except Exception:
                pass
            time.sleep(.3)
        ws = [t for t in tgt if t['type'] == 'page'][0]['webSocketDebuggerUrl']
        u = urlparse(ws)
        self.s = socket.create_connection((u.hostname, u.port))
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall((f'GET {u.path} HTTP/1.1\r\nHost: {u.hostname}:{u.port}\r\nUpgrade: websocket\r\n'
                        f'Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n').encode())
        buf = b''
        while b'\r\n\r\n' not in buf:
            buf += self.s.recv(4096)
        self.mid = 0
        self.console = []
        self.call('Page.enable'); self.call('Runtime.enable'); self.call('Log.enable')
        self.call('Page.navigate', {'url': url})
        time.sleep(2.5)

    def _send(self, o):
        d = json.dumps(o).encode()
        h = bytearray([0x81]); n = len(d)
        if n < 126: h.append(0x80 | n)
        elif n < 65536: h.append(0x80 | 126); h += struct.pack('>H', n)
        else: h.append(0x80 | 127); h += struct.pack('>Q', n)
        m = os.urandom(4); h += m
        self.s.sendall(bytes(h) + bytes(b ^ m[i % 4] for i, b in enumerate(d)))

    def _recv(self):
        h = self.s.recv(2)
        if not h: return None
        ln = h[1] & 0x7f
        if ln == 126: ln = struct.unpack('>H', self.s.recv(2))[0]
        elif ln == 127: ln = struct.unpack('>Q', self.s.recv(8))[0]
        d = b''
        while len(d) < ln:
            c = self.s.recv(ln - len(d))
            if not c: break
            d += c
        return json.loads(d)

    def call(self, method, params=None, timeout=120):
        self.mid += 1
        self._send({'id': self.mid, 'method': method, 'params': params or {}})
        t0 = time.time()
        while time.time() - t0 < timeout:
            m = self._recv()
            if not m: continue
            if m.get('id') == self.mid:
                return m.get('result', {})
            if m.get('method') == 'Runtime.consoleAPICalled':
                self.console.append(' '.join(str(a.get('value')) for a in m['params'].get('args', [])))
            if m.get('method') == 'Runtime.exceptionThrown':
                self.console.append('EXC ' + json.dumps(m['params'].get('exceptionDetails', {}))[:300])
        raise TimeoutError(method)

    def js(self, expr, awaitp=True):
        r = self.call('Runtime.evaluate', {'expression': expr, 'awaitPromise': awaitp, 'returnByValue': True, 'userGesture': True})
        if r.get('exceptionDetails'):
            raise RuntimeError(json.dumps(r['exceptionDetails'])[:600])
        return r.get('result', {}).get('value')

    def status(self):
        return self.js("JSON.stringify({status:document.getElementById('status').textContent,"
                       "run:document.getElementById('run').textContent,"
                       "label:document.getElementById('download').textContent,"
                       "state:window.__cascade.state})")

    def drop_files(self, names, tool):
        """Hand files to the page through the real <input type=file> path."""
        payload = json.dumps(names)
        self.js(f"(async()=>{{const fl=new DataTransfer();"
                f"for(const n of {payload}){{const b=await (await fetch('/tests/'+n)).blob();fl.items.add(new File([b],n));}}"
                f"const inp=document.getElementById('input');inp.files=fl.files;"
                f"inp.dispatchEvent(new Event('change',{{bubbles:true}}));}})()")
        time.sleep(1.0)

    def out(self, path):
        r = self.js('window.__cascade.outBase64()')
        if not r: return 0
        open(path, 'wb').write(base64.b64decode(r))
        return os.path.getsize(path)

    def kill(self):
        try: self.p.kill()
        except Exception: pass
