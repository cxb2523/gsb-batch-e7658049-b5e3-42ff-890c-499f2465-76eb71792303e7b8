// Minimal CDP driver: one private headless Chrome on the GPU + a static server for the page copy.
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

// Set CHROME_PATH to override. Defaults cover macOS, Linux and Windows installs of Google Chrome.
const CHROME = process.env.CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : process.platform === 'win32' ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : 'google-chrome');
// Set ANGLE to pick the GPU backend (default: metal on macOS, otherwise Chrome's own choice).
const ANGLE = process.env.ANGLE || (process.platform === 'darwin' ? 'metal' : '');
export const MARK = 'ls-rec-chrome';

export function serve(root) {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.jpg': 'image/jpeg', '.png': 'image/png' };
  const srv = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const f = path.join(root, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
    if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end('nf'); return; }
    res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${srv.address().port}/`, close: () => srv.close() })));
}

export async function launch({ width = 1920, height = 1080, dsf = 1, profile, callTimeout = 900000 }) {
  fs.mkdirSync(profile, { recursive: true });
  const args = [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    ...(ANGLE ? [`--use-angle=${ANGLE}`] : []), '--enable-gpu', '--ignore-gpu-blocklist', '--mute-audio',
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--hide-scrollbars', '--disable-features=Translate,MediaRouter',
    '--autoplay-policy=no-user-gesture-required',
    `--window-size=${width},${height}`, `--force-device-scale-factor=${dsf}`,
    `--${MARK}`, 'about:blank',
  ];
  const proc = spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((res, rej) => {
    let buf = '';
    const to = setTimeout(() => rej(new Error('chrome start timeout: ' + buf.slice(-400))), 20000);
    proc.stderr.on('data', (d) => {
      buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(to); res(m[1]); }
    });
    proc.on('exit', (c) => { clearTimeout(to); rej(new Error('chrome exited ' + c + ' ' + buf.slice(-400))); });
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pend = new Map(); const listeners = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) {
      const p = pend.get(m.id); pend.delete(m.id); clearTimeout(p.to);
      m.error ? p.rej(new Error(p.method + ': ' + m.error.message)) : p.res(m.result);
    } else if (m.method) for (const l of listeners) l(m);
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const i = ++id;
    const to = setTimeout(() => { pend.delete(i); rej(new Error('timeout ' + method)); }, callTimeout);
    pend.set(i, { res, rej, to, method });
    ws.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const S = (m, p) => send(m, p, sessionId);
  await S('Page.enable'); await S('Runtime.enable');
  await S('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dsf, mobile: false });
  const logs = [];
  listeners.push((m) => {
    if (m.method === 'Runtime.consoleAPICalled') logs.push(m.params.type + ': ' + m.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 400));
    if (m.method === 'Runtime.exceptionThrown') logs.push('EXC ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).slice(0, 400));
  });
  const ev = async (expr, awaitPromise = true) => {
    const r = await S('Runtime.evaluate', { expression: expr, awaitPromise, returnByValue: true });
    if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  // returns the encoded image as a Buffer
  const grab = async ({ format = 'png', quality = 95, fast = true } = {}) => {
    const p = { format, optimizeForSpeed: fast };
    if (format !== 'png') p.quality = quality;
    const { data } = await S('Page.captureScreenshot', p);
    return Buffer.from(data, 'base64');
  };
  const mouse = (type, x, y, extra = {}) => S('Input.dispatchMouseEvent', { type, x, y, button: 'none', buttons: 0, clickCount: 0, ...extra });
  let closed = false;
  const close = async () => { if (closed) return; closed = true; try { ws.close(); } catch {} proc.kill('SIGTERM'); await new Promise((r) => setTimeout(r, 500)); try { proc.kill('SIGKILL'); } catch {} };
  process.on('exit', () => { try { proc.kill('SIGKILL'); } catch {} });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { close().then(() => process.exit(1)); });
  process.on('uncaughtException', (e) => { console.error(e); close().then(() => process.exit(1)); });
  return { S, ev, grab, mouse, close, logs, pid: proc.pid, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
}
