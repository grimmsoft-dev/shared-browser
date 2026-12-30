// Shared Browser - host process.
// A minimal browser whose page (picture + sound) is streamed live over WebRTC
// to any device on the local network that opens the viewer address.

const { app, BrowserWindow, WebContentsView, ipcMain, session, screen, Menu, clipboard } = require('electron');
const http = require('http');
const dgram = require('dgram');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TOOLBAR_H = 46;
const BASE_PORT = 8477;
const DISCOVERY_PORT = 8478;
const OBS_PORT = 8479; // where the OBS plugin (obs-lil-share) hands over its stream, on this computer only
const instanceId = crypto.randomBytes(8).toString('hex');
const HOME = 'https://www.google.com';

// Hand viewers our real LAN address so the connection is made directly.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

let win, view, server;
let port = BASE_PORT;
let sharing = false;
let mode = 'page'; // what is shared: this browser's page, or what OBS shows ('obs')
let watching = null; // { name, origin } of the host we are watching
let htmlFullscreen = false;
let nextId = 1;
const viewers = new Map(); // id -> SSE response

// ---------- helpers ----------

function lanAddress() {
  const skip = /virtual|vethernet|vmware|vbox|wsl|hyper-v|loopback|bluetooth|tailscale|zerotier/i;
  let fallback = null;
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue;
      if (skip.test(name)) { fallback = fallback || a.address; continue; }
      return a.address;
    }
  }
  return fallback || 'localhost';
}

function toUrl(text) {
  const t = String(text || '').trim();
  if (!t) return HOME;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /^(about|file|data):/i.test(t)) return t;
  if (!/\s/.test(t) && (/^localhost(:\d+)?(\/|$)/i.test(t) || /^[^\s/]+\.[^\s/]+/.test(t))) {
    return (/^(localhost|\d+\.\d+\.\d+\.\d+)(:|\/|$)/i.test(t) ? 'http://' : 'https://') + t;
  }
  return 'https://www.google.com/search?q=' + encodeURIComponent(t);
}

// A short code that stands for this computer's network address, for when the
// automatic search cannot reach the other computer (for example a different wifi).
const CODE_CHARS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const PORT_SPAN = 21;

function makeCode() {
  const parts = lanAddress().split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !(n >= 0 && n <= 255))) return '';
  let n = (((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3]) * PORT_SPAN + (port - BASE_PORT);
  let out = '';
  for (let i = 0; i < 8; i++) { out = CODE_CHARS[n % 32] + out; n = Math.floor(n / 32); }
  return out.slice(0, 4) + '-' + out.slice(4);
}

function readCode(text) {
  const t = String(text || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (t.length !== 8) return null;
  let n = 0;
  for (const ch of t) {
    const v = CODE_CHARS.indexOf(ch);
    if (v < 0) return null;
    n = n * 32 + v;
  }
  const p = BASE_PORT + (n % PORT_SPAN);
  let ip = Math.floor(n / PORT_SPAN);
  if (ip > 0xffffffff) return null;
  const parts = [];
  for (let i = 0; i < 4; i++) { parts.unshift(ip % 256); ip = Math.floor(ip / 256); }
  return `http://${parts.join('.')}:${p}`;
}

// Is a Shared Browser really sharing at this address? Resolves with its name, or null.
function probe(origin) {
  return new Promise((resolve) => {
    const req = http.get(origin + '/who', { timeout: 2500 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; if (body.length > 500) req.destroy(); });
      res.on('end', () => {
        try { const m = JSON.parse(body); resolve(m.app === 'shared-browser' ? String(m.name || 'another computer').slice(0, 40) : null); }
        catch { resolve(null); }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

function ui(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

// Run a function in the toolbar page as if the user clicked (screen capture needs that).
function uiCall(fn, ...args) {
  if (!win || win.isDestroyed()) return;
  const code = `window.${fn}(${args.map((a) => JSON.stringify(a)).join(',')})`;
  win.webContents.executeJavaScript(code, true).catch((e) => console.error(fn, e.message));
}

function sendState() {
  if (!view) return;
  const wc = view.webContents;
  ui('state', {
    url: wc.getURL(),
    title: wc.getTitle(),
    watching: watching ? watching.name : null,
    loading: wc.isLoading(),
    canBack: wc.navigationHistory.canGoBack(),
    canForward: wc.navigationHistory.canGoForward(),
  });
  win.setTitle((wc.getTitle() ? wc.getTitle() + ' - ' : '') + 'Shared Browser');
}

function sendShare() {
  ui('share', { sharing, mode, address: `http://${lanAddress()}:${port}`, code: makeCode(), viewers: viewers.size });
}

function layout() {
  if (!win || !view) return;
  const [w, h] = win.getContentSize();
  if (htmlFullscreen || win.isFullScreen()) view.setBounds({ x: 0, y: 0, width: w, height: h });
  else view.setBounds({ x: 0, y: TOOLBAR_H, width: w, height: Math.max(0, h - TOOLBAR_H) });
}

// ---------- viewer server (page + signalling) ----------

function sse(res, data) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function startServer() {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      fs.createReadStream(path.join(__dirname, 'viewer.html')).pipe(res);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/who') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ app: 'shared-browser', name: os.hostname(), sharing }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/events') {
      const id = nextId++;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      });
      viewers.set(id, res);
      sse(res, { type: 'hello', id, sharing, mode });
      if (sharing && mode === 'page') uiCall('hostJoin', id);
      sendShare();
      req.on('close', () => {
        viewers.delete(id);
        ui('viewer-leave', id);
        sendShare();
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/signal') {
      const id = Number(url.searchParams.get('id'));
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
      req.on('end', () => {
        try {
          if (viewers.has(id)) ui('signal-in', id, JSON.parse(body));
          res.writeHead(204).end();
        } catch {
          res.writeHead(400).end();
        }
      });
      return;
    }

    // What OBS shows, passed straight through from the plugin while "Share OBS" is on.
    if (req.method === 'GET' && url.pathname === '/obs/stream') {
      if (!sharing || mode !== 'obs') { res.writeHead(404).end(); return; }
      const up = http.get({ host: '127.0.0.1', port: obsPort(), path: '/stream' }, (from) => {
        res.writeHead(from.statusCode, {
          'Content-Type': 'video/mp4',
          'Cache-Control': 'no-store',
          'X-Stream-Mime': from.headers['x-stream-mime'] || '',
        });
        res.socket.setNoDelay(true);
        from.pipe(res);
        obsStreams.add(up);
        from.on('close', () => { obsStreams.delete(up); res.end(); });
      });
      up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.on('close', () => { obsStreams.delete(up); up.destroy(); });
      return;
    }

    res.writeHead(404).end();
  });

  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE' && port < BASE_PORT + 20) { port++; server.listen(port, '0.0.0.0'); }
    else console.error(e);
  });
  server.on('listening', sendShare);
  server.listen(port, '0.0.0.0');

  setInterval(() => { for (const res of viewers.values()) res.write(': ping\n\n'); }, 20000);
}

// ---------- OBS ----------

const obsStreams = new Set(); // streams being passed on to viewers

// The plugin's port, read from its own settings in case it was changed there.
function obsPort() {
  try {
    const file = path.join(app.getPath('appData'), 'obs-studio', 'plugin_config', 'obs-lil-share', 'settings.json');
    const p = Number(JSON.parse(fs.readFileSync(file, 'utf8')).port);
    if (p >= 1024 && p <= 65535) return p;
  } catch {}
  return OBS_PORT;
}

// Is OBS open with the plugin switched on?
function obsReady() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: obsPort(), path: '/who', timeout: 1500 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; if (body.length > 500) req.destroy(); });
      res.on('end', () => { try { resolve(JSON.parse(body).app === 'obs-lil-share'); } catch { resolve(false); } });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

function stopObsStreams() {
  for (const up of obsStreams) up.destroy();
  obsStreams.clear();
}

// ---------- finding each other on the network (no addresses to type) ----------

function broadcastAddresses() {
  const out = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4') continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      out.add(ip.map((b, i) => b | (~mask[i] & 255)).join('.'));
    }
  }
  return [...out];
}

// While sharing, answer "is anyone sharing?" calls from other copies of this app.
function startBeacon() {
  const beacon = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  beacon.on('error', (e) => console.error('discovery:', e.message));
  beacon.on('message', (buf, from) => {
    let m;
    try { m = JSON.parse(buf); } catch { return; }
    if (!m || m.t !== 'sb-find' || m.id === instanceId || !sharing) return;
    const reply = JSON.stringify({ t: 'sb-here', id: instanceId, name: os.hostname(), port });
    beacon.send(reply, from.port, from.address, () => {});
  });
  beacon.bind(DISCOVERY_PORT);
}

function findHost() {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    let done = false;
    let repeat;
    const finish = (host) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      clearInterval(repeat);
      try { sock.close(); } catch {}
      resolve(host);
    };
    const timeout = setTimeout(() => finish(null), 2500);
    sock.on('error', () => finish(null));
    sock.on('message', (buf, from) => {
      try {
        const m = JSON.parse(buf);
        const p = Number(m.port);
        if (m.t !== 'sb-here' || m.id === instanceId || !(p > 0 && p < 65536)) return;
        finish({ name: String(m.name || 'another computer').slice(0, 40), origin: `http://${from.address}:${p}` });
      } catch {}
    });
    sock.bind(0, () => {
      sock.setBroadcast(true);
      const ask = () => {
        const msg = JSON.stringify({ t: 'sb-find', id: instanceId });
        for (const addr of broadcastAddresses()) sock.send(msg, DISCOVERY_PORT, addr, () => {});
      };
      ask();
      repeat = setInterval(ask, 500);
    });
  });
}

// ---------- mouse pointer for viewers ----------

let lastCursor = '';
function trackCursor() {
  setInterval(() => {
    if (!sharing || viewers.size === 0 || !win || win.isDestroyed()) return;
    const p = screen.getCursorScreenPoint();
    const c = win.getContentBounds();
    const b = view.getBounds();
    const x = (p.x - c.x - b.x) / b.width;
    const y = (p.y - c.y - b.y) / b.height;
    const inside = win.isFocused() && x >= 0 && x <= 1 && y >= 0 && y <= 1;
    const msg = inside ? { x: +x.toFixed(4), y: +y.toFixed(4) } : { hide: true };
    const key = JSON.stringify(msg);
    if (key === lastCursor) return;
    lastCursor = key;
    ui('cursor', msg);
  }, 33);
}

// ---------- window ----------

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 720 + TOOLBAR_H,
    minWidth: 480,
    minHeight: 320,
    backgroundColor: '#1b1c20',
    title: 'Shared Browser',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
  });

  // Web pages live in their own session so only our toolbar may capture the screen.
  const webSession = session.fromPartition('persist:web');
  webSession.setUserAgent(
    app.userAgentFallback.replace(/\s(Electron|shared-browser)\/\S+/gi, '')
  );

  view = new WebContentsView({
    webPreferences: { session: webSession, backgroundThrottling: false },
  });
  win.contentView.addChildView(view);
  layout();
  win.on('resize', layout);

  // The toolbar asks to "share a screen"; always answer with the web page, with its sound.
  session.defaultSession.setDisplayMediaRequestHandler((_req, cb) => {
    const frame = view.webContents.mainFrame;
    cb({ video: frame, audio: frame, enableLocalEcho: true });
  });

  const wc = view.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) wc.loadURL(url);
    return { action: 'deny' };
  });
  wc.on('did-navigate', (_e, url) => {
    if (watching && !url.startsWith(watching.origin)) watching = null;
  });
  // Esc leaves full screen (the toolbar is hidden there, so there is no button for it).
  const escLeaves = (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape' && win.isFullScreen() && !htmlFullscreen) win.setFullScreen(false);
  };
  wc.on('before-input-event', escLeaves);
  win.webContents.on('before-input-event', escLeaves);
  for (const ev of ['did-navigate', 'did-navigate-in-page', 'did-start-loading', 'did-stop-loading', 'page-title-updated']) {
    wc.on(ev, sendState);
  }
  wc.on('enter-html-full-screen', () => { htmlFullscreen = true; layout(); });
  wc.on('leave-html-full-screen', () => { htmlFullscreen = false; layout(); });
  win.on('enter-full-screen', layout);
  win.on('leave-full-screen', layout);

  win.loadFile(path.join(__dirname, 'ui.html'));
  win.webContents.once('did-finish-load', () => { sendShare(); sendState(); });

  const startUrl = process.argv.slice(1).find((a) => /^(https?|file):\/\//i.test(a));
  wc.loadURL(startUrl || HOME);

  win.on('closed', () => { win = null; view = null; });
}

function buildMenu() {
  const wc = () => view && view.webContents;
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'Browser',
      submenu: [
        { label: 'Address bar', accelerator: 'Ctrl+L', click: () => { win.webContents.focus(); ui('focus-url'); } },
        { label: 'Back', accelerator: 'Alt+Left', click: () => wc().navigationHistory.goBack() },
        { label: 'Forward', accelerator: 'Alt+Right', click: () => wc().navigationHistory.goForward() },
        { label: 'Reload', accelerator: 'F5', click: () => wc().reload() },
        { label: 'Reload', accelerator: 'Ctrl+R', click: () => wc().reload(), visible: false },
        { label: 'Zoom in', accelerator: 'Ctrl+=', click: () => wc().setZoomLevel(wc().getZoomLevel() + 0.5) },
        { label: 'Zoom out', accelerator: 'Ctrl+-', click: () => wc().setZoomLevel(wc().getZoomLevel() - 0.5) },
        { label: 'Reset zoom', accelerator: 'Ctrl+0', click: () => wc().setZoomLevel(0) },
        { label: 'Full screen', accelerator: 'F11', click: () => win.setFullScreen(!win.isFullScreen()) },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
  ]));
}

// ---------- toolbar messages ----------

ipcMain.on('go', (_e, text) => { view.webContents.loadURL(toUrl(text)); view.webContents.focus(); });
ipcMain.on('back', () => view.webContents.navigationHistory.goBack());
ipcMain.on('forward', () => view.webContents.navigationHistory.goForward());
ipcMain.on('reload', () => (view.webContents.isLoading() ? view.webContents.stop() : view.webContents.reload()));
ipcMain.on('copy', (_e, text) => clipboard.writeText(String(text)));
ipcMain.on('signal-out', (_e, id, data) => { const res = viewers.get(id); if (res) sse(res, data); });
ipcMain.on('connect', async () => {
  ui('connect-status', 'searching');
  const host = await findHost();
  if (!host || !view) return ui('connect-status', 'none');
  watching = host;
  view.webContents.loadURL(host.origin + '/?auto=1');
  ui('connect-status', 'ok');
});
ipcMain.on('connect-code', async (_e, text) => {
  const origin = readCode(text);
  if (!origin) return ui('connect-status', 'badcode');
  ui('connect-status', 'searching');
  const name = await probe(origin);
  if (!name || !view) return ui('connect-status', 'unreachable');
  watching = { name, origin };
  view.webContents.loadURL(origin + '/?auto=1');
  ui('connect-status', 'ok');
});
ipcMain.on('disconnect', () => {
  watching = null;
  const history = view.webContents.navigationHistory;
  if (history.canGoBack()) history.goBack();
  else view.webContents.loadURL(HOME);
});
ipcMain.on('rejoin', () => { if (sharing && mode === 'page') for (const id of viewers.keys()) uiCall('hostJoin', id); });
ipcMain.on('toggle-obs', async () => {
  if (sharing && mode === 'obs') {
    sharing = false;
    stopObsStreams();
    for (const res of viewers.values()) sse(res, { type: 'paused' });
    return sendShare();
  }
  if (!(await obsReady())) return ui('obs-status', 'missing');
  uiCall('hostStop');
  sharing = true;
  mode = 'obs';
  for (const res of viewers.values()) sse(res, { type: 'obs' });
  sendShare();
});
ipcMain.on('toggle-share', () => {
  if (sharing && mode === 'obs') { stopObsStreams(); sharing = false; } // switch from OBS to the page
  mode = 'page';
  sharing = !sharing;
  if (sharing) {
    for (const [id, res] of viewers) { sse(res, { type: 'resumed' }); uiCall('hostJoin', id); }
  } else {
    uiCall('hostStop');
    for (const res of viewers.values()) sse(res, { type: 'paused' });
  }
  sendShare();
});

app.whenReady().then(() => {
  buildMenu();
  createWindow();
  win.setMenuBarVisibility(false);
  startServer();
  startBeacon();
  trackCursor();
});

app.on('window-all-closed', () => app.quit());
