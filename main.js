'use strict';
const { app, BrowserWindow, ipcMain, dialog, Menu, shell, nativeTheme, net, powerSaveBlocker } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const fss = require('fs');
const updater = require('./updater');
const crypto = require('crypto');
const zlib = require('zlib');
const Firmware = require('./src/firmware.js');

const VENDOR_ID = 0x0471;
const PRODUCT_ID = 0x13aa;
const REPO_URL = 'https://github.com/PetrBytes/universal-servo-programmer-mac';
const LOG_MAX_LINES = 3000;
const isAxon = (d) => d && d.vendorId === VENDOR_ID && d.productId === PRODUCT_ID;

let win;

/* PERFORMANCE: switch off Chromium features this app never uses.
 * - SpareRendererForSitePerProcess keeps an extra idle renderer process alive
 * - media/translate/WebRTC services are irrelevant for a USB tool */
app.commandLine.appendSwitch('disable-features', [
  'SpareRendererForSitePerProcess', 'MediaRouter', 'HardwareMediaKeyHandling', 'GlobalMediaControls',
  'Translate', 'WebRtcHideLocalIpsWithMdns', 'AutofillServerCommunication', 'OptimizationHints',
].join(','));

/* ------------------------------------------------------------ storage */
/*
 * 0.2.0 renamed the app from "Axon Servo Programmer", which moves Electron's
 * userData folder. On first launch, copy settings, backups, the activity log and
 * saved browser storage across from the old folder (caches are left behind).
 */
function migrateOldData() {
  try {
    const now = app.getPath('userData');
    const old = path.join(app.getPath('appData'), 'Axon Servo Programmer');
    if (old === now || !fss.existsSync(old) || fss.existsSync(now)) return;
    const SKIP = new Set(['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'Crashpad', 'blob_storage', 'Shared Dictionary', 'SingletonLock', 'SingletonSocket', 'SingletonCookie']);
    fss.mkdirSync(now, { recursive: true });
    for (const name of fss.readdirSync(old)) {
      if (SKIP.has(name)) continue;
      fss.cpSync(path.join(old, name), path.join(now, name), { recursive: true, errorOnExist: false });
    }
  } catch { /* best effort: the app still works with fresh settings */ }
}
migrateOldData();

const dataPath = (...p) => path.join(app.getPath('userData'), ...p);
const backupsDir = () => dataPath('backups');
const logFile = () => dataPath('activity.log');
const settingsFile = () => dataPath('settings.json');

const THEMES = ['system', 'light', 'dark', 'midnight', 'aurora', 'sunset', 'glass'];
const LOG_RETENTION = ['forever', 'session', 'last100', 'last500', 'last1000', 'days7', 'days30'];
// The app always checks shortly after launch; this is how often it re-checks while open.
const UPDATE_INTERVALS = { hourly: 3600e3, '6h': 6 * 3600e3, daily: 24 * 3600e3, weekly: 7 * 24 * 3600e3 };
const DEFAULT_SETTINGS = {
  theme: 'system', glass: 60, showLog: true, autoRead: true, showDemo: true,
  logRetention: 'forever', autoUpdate: true, updateInterval: '6h', includePrerelease: true,
  lastUpdateCheck: 0, skippedVersion: '', onboarded: false, doubleQuit: true,
};
const themeSourceFor = (t) => (t === 'light' ? 'light' : ['dark', 'midnight', 'aurora', 'sunset'].includes(t) ? 'dark' : 'system');
let settings = { ...DEFAULT_SETTINGS };

function loadSettings() {
  try { settings = { ...DEFAULT_SETTINGS, ...JSON.parse(fss.readFileSync(settingsFile(), 'utf8')) }; }
  catch { settings = { ...DEFAULT_SETTINGS }; }
  if (!THEMES.includes(settings.theme)) settings.theme = 'system';
  if (!(settings.updateInterval in UPDATE_INTERVALS)) settings.updateInterval = '6h'; // migrate old 'launch'
  nativeTheme.themeSource = themeSourceFor(settings.theme);
}
async function saveSettings() {
  await fs.mkdir(app.getPath('userData'), { recursive: true });
  await fs.writeFile(settingsFile(), JSON.stringify(settings, null, 2));
}

// Serialise log writes so lines never interleave or get lost.
let logQueue = Promise.resolve();
function appendLog(lines) {
  logQueue = logQueue.then(async () => {
    await fs.mkdir(app.getPath('userData'), { recursive: true });
    await fs.appendFile(logFile(), lines.map((l) => String(l).replace(/\n/g, ' ') + '\n').join(''));
  }).catch(() => {});
  return logQueue;
}
let retentionApplied = false;
async function readLog() {
  await logQueue;
  let lines;
  try { lines = (await fs.readFile(logFile(), 'utf8')).split('\n').filter(Boolean); } catch { return []; }
  const before = lines.length;
  if (!retentionApplied) {
    // Retention is applied once per launch, to the history from earlier sessions.
    retentionApplied = true;
    const r = settings.logRetention;
    if (r === 'session') lines = [];
    else if (r.startsWith('last')) lines = lines.slice(-Number(r.slice(4)));
    else if (r.startsWith('days')) {
      const cutoff = Date.now() - Number(r.slice(4)) * 24 * 3600e3;
      lines = lines.filter((l) => { const t = Date.parse(l.slice(0, 19).replace(' ', 'T')); return !Number.isFinite(t) || t >= cutoff; });
    }
  }
  if (lines.length > LOG_MAX_LINES) lines = lines.slice(-LOG_MAX_LINES);
  if (lines.length !== before) await fs.writeFile(logFile(), lines.length ? lines.join('\n') + '\n' : '');
  return lines;
}

/* ------------------------------------------------------------- window */
function bgColor() {
  if (settings.theme === 'glass') return '#00000000';
  if (settings.theme === 'midnight') return '#000000';
  return nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#f5f5f7';
}
function applyWindowTheme() {
  if (!win) return;
  try { win.setVibrancy(settings.theme === 'glass' ? 'under-window' : null); } catch { /* not macOS */ }
  win.setBackgroundColor(bgColor());
}

function createWindow() {
  win = new BrowserWindow({
    width: 1120,
    height: 780,
    minWidth: 940,
    minHeight: 640,
    title: 'Universal Servo Programmer',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    backgroundColor: bgColor(),
    vibrancy: settings.theme === 'glass' ? 'under-window' : undefined,
    visualEffectState: 'followWindow',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false, // the dictionary service costs memory and isn't needed
      enableWebSQL: false,
      v8CacheOptions: 'bypassHeatCheck', // cache compiled JS on first run -> faster launches
      backgroundThrottling: true,
    },
  });

  const ses = win.webContents.session;
  ses.on('select-hid-device', (event, details, callback) => {
    event.preventDefault();
    const dev = details.deviceList.find(isAxon);
    callback(dev ? dev.deviceId : '');
  });
  ses.setPermissionCheckHandler((_wc, permission) => permission === 'hid');
  ses.setDevicePermissionHandler((d) => d.deviceType === 'hid' && isAxon(d.device));

  win.on('close', (e) => { if (!confirmQuitSync()) e.preventDefault(); else allowQuit = true; });
  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

nativeTheme.on('updated', () => { if (win) win.setBackgroundColor(bgColor()); });

/* -------------------------------------------- quit / close protection */
let rendererState = { busy: false, dirty: false };
let allowQuit = false;
let sleepBlock = null;
ipcMain.on('state', (_e, s) => {
  rendererState = { busy: !!(s && s.busy), dirty: !!(s && s.dirty) };
  // Keep the Mac from sleeping while the servo is being written or flashed.
  if (rendererState.busy && sleepBlock === null) sleepBlock = powerSaveBlocker.start('prevent-app-suspension');
  else if (!rendererState.busy && sleepBlock !== null) { powerSaveBlocker.stop(sleepBlock); sleepBlock = null; }
});

function confirmQuitSync() {
  if (allowQuit) return true;
  if (rendererState.busy) {
    dialog.showMessageBoxSync(win, { type: 'warning', buttons: ['OK'], message: 'Please wait — the servo is being written.', detail: 'Quitting now could leave the servo half-written. The app will be ready to quit in a moment.' });
    return false;
  }
  if (rendererState.dirty) {
    const r = dialog.showMessageBoxSync(win, { type: 'question', buttons: ['Cancel', 'Quit Without Writing'], defaultId: 0, cancelId: 0, message: 'You have changes that haven’t been written to the servo.', detail: 'If you quit now they will be lost.' });
    return r === 1;
  }
  return true;
}
app.on('before-quit', (e) => { if (!confirmQuitSync()) e.preventDefault(); else allowQuit = true; });

// ⌘Q must be pressed twice within 1.5 s (like Chrome's "press ⌘Q again to quit").
// Quitting from the Dock or at shutdown is unaffected.
let lastQuitPress = 0;
function quitShortcut() {
  const now = Date.now();
  if (!settings.doubleQuit || now - lastQuitPress < 1500 || !win || win.isDestroyed()) { app.quit(); return; }
  lastQuitPress = now;
  win.webContents.send('quit-hint');
}

function buildMenu() {
  const send = (ch) => () => win && win.webContents.send('menu', ch);
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { label: 'Check for Updates…', click: send('check-updates') },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: send('settings') },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
        { type: 'separator' },
        { label: 'Quit Universal Servo Programmer', accelerator: 'CmdOrCtrl+Q', click: quitShortcut },
      ],
    },
    {
      label: 'File',
      submenu: [
        { label: 'Open Profile…', accelerator: 'CmdOrCtrl+O', click: send('open-profile') },
        { label: 'Save Profile…', accelerator: 'CmdOrCtrl+S', click: send('save-profile') },
        { type: 'separator' },
        { label: 'Show Backups Folder', click: async () => { await fs.mkdir(backupsDir(), { recursive: true }); shell.openPath(backupsDir()); } },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'Servo',
      submenu: [
        { label: 'Read', accelerator: 'CmdOrCtrl+R', click: send('read') },
        { label: 'Write', accelerator: 'CmdOrCtrl+Return', click: send('write') },
        { label: 'Discard Changes', click: send('revert') },
        { type: 'separator' },
        { label: 'Restore a Backup…', click: send('restore') },
        { label: 'Default (Factory Reset)…', click: send('factory') },
        { label: 'Switch Mode (CR / Servo)…', click: send('switch-mode') },
        { type: 'separator' },
        { label: 'Demo Mode (no hardware)', click: send('demo') },
        { label: 'Back to Start Screen', click: send('home') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Show/Hide Activity Log', accelerator: 'CmdOrCtrl+L', click: send('log') },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    // No Close item: ⌘W does nothing, only ⌘Q quits (as requested).
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }] },
    { role: 'help', submenu: [{ label: 'Project on GitHub', click: () => shell.openExternal(REPO_URL) }, { label: 'Report a Problem', click: () => shell.openExternal(REPO_URL + '/issues') }, { type: 'separator' }, { role: 'toggleDevTools' }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ---------------------------------------------------------------- IPC */
ipcMain.handle('app:info', () => ({ version: app.getVersion(), repo: REPO_URL, electron: process.versions.electron }));
ipcMain.handle('open:repo', () => shell.openExternal(REPO_URL));
ipcMain.handle('open:backups', async () => { await fs.mkdir(backupsDir(), { recursive: true }); return shell.openPath(backupsDir()); });

ipcMain.handle('settings:get', () => settings);
ipcMain.on('settings:sync', (e) => { e.returnValue = { theme: settings.theme, glass: settings.glass, dark: nativeTheme.shouldUseDarkColors }; });
ipcMain.handle('settings:set', async (_e, patch = {}) => {
  const next = { ...settings };
  if (THEMES.includes(patch.theme)) next.theme = patch.theme;
  if (Number.isFinite(patch.glass)) next.glass = Math.max(0, Math.min(100, Math.round(patch.glass)));
  for (const k of ['showLog', 'autoRead', 'showDemo', 'autoUpdate', 'includePrerelease', 'onboarded', 'doubleQuit']) if (typeof patch[k] === 'boolean') next[k] = patch[k];
  if (LOG_RETENTION.includes(patch.logRetention)) next.logRetention = patch.logRetention;
  if (patch.updateInterval in UPDATE_INTERVALS) next.updateInterval = patch.updateInterval;
  if (typeof patch.skippedVersion === 'string') next.skippedVersion = patch.skippedVersion.slice(0, 40);
  const themeChanged = next.theme !== settings.theme;
  settings = next;
  nativeTheme.themeSource = themeSourceFor(settings.theme);
  if (themeChanged) applyWindowTheme();
  await saveSettings();
  scheduleUpdateChecks();
  return settings;
});

ipcMain.handle('log:read', () => readLog());
ipcMain.handle('log:append', (_e, lines) => appendLog(Array.isArray(lines) ? lines.slice(0, 100) : [String(lines)]));
ipcMain.handle('log:clear', async () => { await logQueue; await fs.rm(logFile(), { force: true }); return true; });

const CACHE_DIRS = ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'Shared Dictionary', 'Crashpad'];
async function dirSize(p) {
  let total = 0;
  let entries;
  try { entries = await fs.readdir(p, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const full = path.join(p, e.name);
    if (e.isDirectory()) total += await dirSize(full);
    else { try { total += (await fs.stat(full)).size; } catch { /* gone */ } }
  }
  return total;
}
async function cacheSize() {
  let total = 0;
  for (const d of CACHE_DIRS) total += await dirSize(dataPath(d));
  total += await dirSize(updater.workDir());
  return total;
}
ipcMain.handle('cache:size', () => cacheSize());

/* Automatic tidy-up at launch: leftovers from updates and an oversized cache. */
const CACHE_AUTO_CLEAR_BYTES = 150 * 1024 * 1024;
async function cleanupOnLaunch() {
  // 1. Downloaded update DMGs / staged apps from a previous update (never throws).
  await updater.clean();
  // 2. Any old app copy the swap helper couldn't remove.
  const bundle = path.resolve(process.execPath, '..', '..', '..');
  if (bundle.endsWith('.app')) {
    try {
      for (const f of await fs.readdir(path.dirname(bundle))) {
        if (f.startsWith('.axon-old-') && f.endsWith('.app')) await fs.rm(path.join(path.dirname(bundle), f), { recursive: true, force: true });
      }
    } catch { /* no access */ }
  }
  // 3. If Chromium's caches have grown large, clear them.
  if (await cacheSize() > CACHE_AUTO_CLEAR_BYTES && win) {
    const ses = win.webContents.session;
    await ses.clearCache();
    try { await ses.clearCodeCaches({}); } catch { /* older Electron */ }
  }
}
ipcMain.handle('cache:clear', async () => {
  const before = await cacheSize();
  const ses = win.webContents.session;
  await ses.clearCache();
  try { await ses.clearCodeCaches({}); } catch { /* older Electron */ }
  await ses.clearStorageData({ storages: ['cachestorage', 'shadercache', 'serviceworkers'] });
  await updater.clean(); // keeps a download that's in progress or ready to install
  const after = await cacheSize();
  return { before, after, freed: Math.max(0, before - after) };
});
ipcMain.handle('log:size', async () => { try { return (await fs.stat(logFile())).size; } catch { return 0; } });
ipcMain.handle('backups:size', () => dirSize(backupsDir()));
ipcMain.handle('backups:clear', async () => {
  const dir = backupsDir();
  let n = 0;
  try {
    for (const f of await fs.readdir(dir)) if (f.endsWith('.json')) { await fs.rm(path.join(dir, f), { force: true }); n++; }
  } catch { /* none */ }
  return n;
});
ipcMain.handle('backups:count', async () => {
  try { return (await fs.readdir(backupsDir())).filter((f) => f.endsWith('.json')).length; } catch { return 0; }
});

ipcMain.handle('profile:save', async (_e, { suggestedName, data }) => {
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Save Servo Profile',
    defaultPath: path.join(app.getPath('documents'), `${suggestedName || 'servo'}.servoprofile.json`),
    filters: [{ name: 'Servo Profile', extensions: ['json'] }],
  });
  if (canceled || !filePath) return null;
  await fs.writeFile(filePath, JSON.stringify(data, null, 2));
  return path.basename(filePath);
});

ipcMain.handle('profile:open', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: 'Open Servo Profile',
    defaultPath: app.getPath('documents'),
    filters: [{ name: 'Servo Profile', extensions: ['json'] }],
    properties: ['openFile'],
  });
  if (canceled || !filePaths[0]) return null;
  const text = await fs.readFile(filePaths[0], 'utf8');
  return { name: path.basename(filePaths[0]), data: JSON.parse(text) };
});

// Axon's .sfw Mode firmware (Servo / CR). Read as bytes; parsed and checked in the renderer.
ipcMain.handle('firmware:open', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: 'Choose Axon Mode Firmware (.sfw)',
    defaultPath: app.getPath('downloads'),
    filters: [{ name: 'Axon Servo Firmware', extensions: ['sfw'] }],
    properties: ['openFile'],
  });
  if (canceled || !filePaths[0]) return null;
  const st = await fs.stat(filePaths[0]);
  if (st.size > 256 * 1024) throw new Error('That file is too big to be Axon servo firmware.');
  return { name: path.basename(filePaths[0]), data: Array.from(await fs.readFile(filePaths[0])) };
});
/*
 * Built-in firmware: downloaded from the maker's own link only when picked, and
 * only accepted if its SHA-256 matches the app's list. Verified copies are kept in
 * the app's data folder so it also works offline (e.g. at a competition).
 */
ipcMain.handle('firmware:get', async (_e, id) => {
  const entry = Firmware.CATALOG.find((c) => c.id === id);
  if (!entry || !Firmware.ALLOWED_DOWNLOAD.test(entry.url)) throw new Error('Unknown firmware.');
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const file = dataPath('firmware', `${entry.id}.sfw`);
  const name = entry.entry ? entry.entry.split('/').pop() : decodeURIComponent(new URL(entry.url).pathname.split('/').pop());
  try {
    const b = await fs.readFile(file);
    if (sha(b) === entry.sha256) return { name, data: Array.from(b), official: entry.id, cached: true };
  } catch { /* not cached yet */ }
  let res;
  try { res = await net.fetch(entry.url, { redirect: 'error' }); }
  catch { throw new Error('Couldn’t download the firmware. Check the internet connection, or choose a file from this Mac.'); }
  if (!res.ok) throw new Error(`Couldn’t download the firmware (HTTP ${res.status}). Choose a file from this Mac instead.`);
  let b = Buffer.from(await res.arrayBuffer());
  if (b.length > 2 * 1024 * 1024) throw new Error('The download is too big to be servo firmware. Nothing was flashed.');
  // AGFRC publishes its files inside zips: take the one listed file out of it.
  if (entry.entry) b = Buffer.from(Firmware.zipEntry(b, entry.entry, (raw) => zlib.inflateRawSync(raw)));
  if (b.length !== entry.size || sha(b) !== entry.sha256) throw new Error('The downloaded firmware doesn’t match the known official file, so it won’t be used. Nothing was flashed.');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, b);
  return { name, data: Array.from(b), official: entry.id, cached: false };
});

ipcMain.handle('open:axon-firmware', () => shell.openExternal('https://docs.axon-robotics.com/archive/programmer#software-download'));

ipcMain.handle('backup:save', async (_e, data) => {
  const dir = backupsDir();
  await fs.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const safe = String(data.name || 'servo').replace(/[^A-Za-z0-9_-]+/g, '_');
  const files = (await fs.readdir(dir)).filter((f) => f.startsWith(safe + '_')).sort();
  if (files.length) {
    try {
      const last = JSON.parse(await fs.readFile(path.join(dir, files[files.length - 1]), 'utf8'));
      if (JSON.stringify(last.block) === JSON.stringify(data.block)) return files[files.length - 1];
    } catch { /* ignore unreadable backup */ }
  }
  const file = `${safe}_${stamp}.json`;
  await fs.writeFile(path.join(dir, file), JSON.stringify({ ...data, savedAt: new Date().toISOString() }, null, 2));
  return file;
});

ipcMain.handle('backup:list', async () => {
  const dir = backupsDir();
  await fs.mkdir(dir, { recursive: true });
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json')).sort().reverse();
  const out = [];
  for (const f of files.slice(0, 100)) {
    try {
      const d = JSON.parse(await fs.readFile(path.join(dir, f), 'utf8'));
      out.push({ file: f, name: d.name, savedAt: d.savedAt, family: d.family, block: d.block, version: d.version });
    } catch { /* skip */ }
  }
  return out;
});

ipcMain.handle('confirm', async (_e, { message, detail, ok = 'OK', destructive = false }) => {
  const { response } = await dialog.showMessageBox(win, {
    type: destructive ? 'warning' : 'question',
    buttons: [ok, 'Cancel'],
    defaultId: destructive ? 1 : 0,
    cancelId: 1,
    message,
    detail,
  });
  return response === 0;
});

/* ------------------------------------------------------------ updates */
let updateState = { status: 'idle', info: null, error: null, progress: 0, file: null };
const pushUpdate = () => win && !win.isDestroyed() && win.webContents.send('update:state', updateState);
const setUpdate = (patch) => { updateState = { ...updateState, ...patch }; pushUpdate(); return updateState; };

async function checkForUpdates({ manual = false } = {}) {
  if (['checking', 'downloading', 'installing'].includes(updateState.status)) return updateState;
  setUpdate({ status: 'checking', error: null, phase: null });
  try {
    const info = await updater.check(net.fetch, app.getVersion(), { includePrerelease: settings.includePrerelease, arch: process.arch });
    settings.lastUpdateCheck = Date.now();
    await saveSettings();
    if (info && !manual && settings.skippedVersion === info.version) return setUpdate({ status: 'uptodate', info: null, skipped: info.version });
    if (updateState.file && updateState.info && info && updateState.info.version === info.version) return setUpdate({ status: 'ready', info });
    return setUpdate({ status: info ? 'available' : 'uptodate', info, checkedAt: Date.now() });
  } catch (e) {
    return setUpdate({ status: 'error', phase: 'check', error: e.message });
  }
}

let updateTimer = null;
function scheduleUpdateChecks() {
  if (updateTimer) clearInterval(updateTimer);
  updateTimer = null;
  if (!settings.autoUpdate) return;
  // Wake every 10 minutes and check if the chosen interval has passed (cheap: no network unless due).
  updateTimer = setInterval(() => {
    const iv = UPDATE_INTERVALS[settings.updateInterval] || UPDATE_INTERVALS['6h'];
    if (settings.autoUpdate && Date.now() - (settings.lastUpdateCheck || 0) >= iv) checkForUpdates();
  }, 10 * 60e3);
}

ipcMain.handle('update:state', () => updateState);
ipcMain.handle('update:check', () => checkForUpdates({ manual: true }));
ipcMain.handle('update:skip', async (_e, version) => { settings.skippedVersion = String(version || ''); await saveSettings(); return setUpdate({ status: 'uptodate', info: null }); });
ipcMain.handle('update:download', async () => {
  const info = updateState.info;
  if (!info) throw new Error('No update to download.');
  if (updateState.status === 'downloading') return updateState;
  setUpdate({ status: 'downloading', progress: 0, error: null, phase: null });
  try {
    let lastSent = 0;
    const file = await updater.download(net.fetch, info, (got, total) => {
      const p = total ? got / total : 0;
      if (p - lastSent >= 0.01 || p === 1) { lastSent = p; setUpdate({ progress: p }); }
    });
    return setUpdate({ status: 'ready', file, progress: 1 });
  } catch (e) {
    return setUpdate({ status: 'error', phase: 'download', error: e.message });
  }
});
ipcMain.handle('update:install', async () => {
  const { info, file } = updateState;
  if (!info || !file) throw new Error('Download the update first.');
  if (rendererState.busy) throw new Error('Wait for the servo write to finish first.');
  setUpdate({ status: 'installing', error: null });
  const target = await updater.currentBundle(process.execPath);
  try {
    if (!target || process.platform !== 'darwin') throw Object.assign(new Error('manual'), { manual: true });
    const staged = await updater.stage(file, info.version);
    await updater.scheduleSwap(staged, target, process.pid);
    allowQuit = true;
    setTimeout(() => app.quit(), 300);
    return setUpdate({ status: 'relaunching' });
  } catch (e) {
    // Anything unexpected: hand the DMG to the user instead of risking a broken install.
    try {
      const dest = await updater.openManually(file, app.getPath('downloads'), shell.openPath);
      return setUpdate({ status: 'manual', error: e.manual ? null : e.message, manualPath: dest });
    } catch (e2) {
      return setUpdate({ status: 'error', phase: 'install', error: e2.message });
    }
  }
});

app.setAboutPanelOptions({ applicationName: 'Universal Servo Programmer', credits: 'Unofficial. Not affiliated with Axon or AGFRC.\n' + REPO_URL });

app.whenReady().then(() => {
  loadSettings();
  buildMenu();
  createWindow();
  scheduleUpdateChecks();
  cleanupOnLaunch().catch(() => {});
  // Like most apps: always look for an update shortly after launch.
  if (settings.autoUpdate) setTimeout(() => checkForUpdates(), 3000);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => app.quit());
