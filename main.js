// Shared Browser - host process.
// A minimal browser whose page (picture + sound) is streamed live over WebRTC
// to any device on the local network that opens the viewer address.

const { app, BrowserWindow, WebContentsView, ipcMain, session, screen, Menu, clipboard } = require('electron');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TOOLBAR_H = 46;
const BASE_PORT = 8477;
const HOME = 'https://www.google.com';

// Hand viewers our real LAN address so the connection is made directly.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

let win, view, server;
let port = BASE_PORT;
let sharing = true;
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
    loading: wc.isLoading(),
    canBack: wc.navigationHistory.canGoBack(),
    canForward: wc.navigationHistory.canGoForward(),
  });
  win.setTitle((wc.getTitle() ? wc.getTitle() + ' - ' : '') + 'Shared Browser');
}

function sendShare() {
  ui('share', { sharing, address: `http://${lanAddress()}:${port}`, viewers: viewers.size });
}

function layout() {
  if (!win || !view) return;
  const [w, h] = win.getContentSize();
  if (htmlFullscreen) view.setBounds({ x: 0, y: 0, width: w, height: h });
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

    if (req.method === 'GET' && url.pathname === '/events') {
      const id = nextId++;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      });
      viewers.set(id, res);
      sse(res, { type: 'hello', id, sharing });
      if (sharing) uiCall('hostJoin', id);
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
  for (const ev of ['did-navigate', 'did-navigate-in-page', 'did-start-loading', 'did-stop-loading', 'page-title-updated']) {
    wc.on(ev, sendState);
  }
  wc.on('enter-html-full-screen', () => { htmlFullscreen = true; layout(); });
  wc.on('leave-html-full-screen', () => { htmlFullscreen = false; layout(); });
  win.on('enter-full-screen', layout);
  win.on('leave-full-screen', layout);

  win.loadFile(path.join(__dirname, 'ui.html'));
  win.webContents.once('did-finish-load', () => { sendShare(); sendState(); });

  const startUrl = process.argv.slice(1).find((a) => /^https?:\/\//i.test(a));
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
ipcMain.on('rejoin', () => { if (sharing) for (const id of viewers.keys()) uiCall('hostJoin', id); });
ipcMain.on('toggle-share', () => {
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
  trackCursor();
});

app.on('window-all-closed', () => app.quit());
