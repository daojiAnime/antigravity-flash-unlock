'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

let ipcMain = null;
let app = null;
try {
  const electron = require('electron');
  if (electron && typeof electron === 'object') {
    ipcMain = electron.ipcMain;
    app = electron.app;
  }
} catch { }

const core = require(fs.existsSync(path.join(__dirname, 'flash-unlock-core.js'))
  ? './flash-unlock-core'
  : './core');
const unlock = require(fs.existsSync(path.join(__dirname, 'flash-unlock-unlock.js'))
  ? './flash-unlock-unlock'
  : './unlock');

const boundWindows = new WeakSet();
const boundWebContents = new WeakSet();
const inFlightInjections = new WeakMap();
const retryTimers = new WeakMap();
const lastAliveCheckAt = new WeakMap();
const sourceCache = new Map();
let ipcRegistered = false;
let settingsWatchStarted = false;

function startSettingsWatchOnce() {
  if (settingsWatchStarted) return;
  settingsWatchStarted = true;
  try {
    const target = getSettingsPath();
    fs.watchFile(target, { interval: 2000, persistent: false }, () => {
      broadcastSettings(loadSettings());
    });
  } catch { }
}

function logRuntime(event, detail = null) {
  try {
    const dir = getStateDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, 'runtime.log');
    try {
      const st = fs.statSync(logPath);
      if (st.size > 128 * 1024) {
        const tail = fs.readFileSync(logPath, 'utf8').slice(-32 * 1024);
        fs.writeFileSync(logPath, tail, 'utf8');
      }
    } catch { }
    const line = `[${new Date().toISOString()}] ${event}${detail ? ` ${JSON.stringify(detail)}` : ''}\n`;
    fs.appendFileSync(logPath, line, 'utf8');
  } catch { }
}

function getStateDir() {
  if (process.env.AGY_FLASH_UNLOCK_DIR && process.env.AGY_FLASH_UNLOCK_DIR.trim()) {
    return path.resolve(process.env.AGY_FLASH_UNLOCK_DIR.trim());
  }
  return path.join(os.homedir(), '.config', 'antigravity-flash-unlock');
}

function getSettingsPath() {
  return path.join(getStateDir(), 'settings.json');
}

function loadSettings() {
  const filePath = getSettingsPath();
  try {
    if (fs.existsSync(filePath)) {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return core.normalizeCompactSettings(raw);
    }
  } catch { }
  return core.normalizeCompactSettings({});
}

function saveSettings(patch = {}) {
  const current = loadSettings();
  const merged = core.normalizeCompactSettings({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });
  const dir = getStateDir();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const target = getSettingsPath();
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, target);
  return merged;
}

function isLocalMainFrameSender(event) {
  try {
    const raw = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
    if (!raw) return null;
    const u = new URL(raw);
    if ((u.protocol === 'https:' || u.protocol === 'http:') && u.hostname === '127.0.0.1') {
      return u;
    }
  } catch { }
  return null;
}

function readCachedFile(filePath) {
  const st = fs.statSync(filePath);
  const prev = sourceCache.get(filePath);
  if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return prev.content;
  const content = fs.readFileSync(filePath, 'utf8');
  sourceCache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, content });
  return content;
}

function getInjectedScriptSource() {
  const corePath = fs.existsSync(path.join(__dirname, 'flash-unlock-core.js'))
    ? path.join(__dirname, 'flash-unlock-core.js')
    : path.join(__dirname, 'core.js');
  const rendererPath = fs.existsSync(path.join(__dirname, 'flash-unlock-renderer.js'))
    ? path.join(__dirname, 'flash-unlock-renderer.js')
    : path.join(__dirname, 'renderer.js');
  const coreSrc = readCachedFile(corePath);
  const rendererSrc = readCachedFile(rendererPath);
  return `(function(){\n${coreSrc}\n${rendererSrc}\n})();`;
}

function broadcastSettings(settings) {
  try {
    const { BrowserWindow, BaseWindow } = require('electron');
    const wins = [
      ...(typeof BrowserWindow?.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : []),
      ...(typeof BaseWindow?.getAllWindows === 'function' ? BaseWindow.getAllWindows() : [])
    ];
    for (const w of wins) {
      if (!w || w.isDestroyed?.()) continue;
      const wc = getWindowWebContents(w);
      if (wc && !wc.isDestroyed?.()) {
        try { wc.send('flash-unlock:settings-changed', settings); } catch { }
      }
    }
  } catch { }
}

function registerIpcOnce() {
  if (ipcRegistered || !ipcMain || typeof ipcMain.handle !== 'function') return;
  ipcRegistered = true;

  ipcMain.handle('flash-unlock:get-settings', async (event) => {
    if (!isLocalMainFrameSender(event)) throw new Error('Forbidden');
    return { ok: true, settings: loadSettings() };
  });

  ipcMain.handle('flash-unlock:save-settings', async (event, payload) => {
    if (!isLocalMainFrameSender(event)) throw new Error('Forbidden');
    if (payload && payload.autoCompactThreshold !== undefined) {
      const v = core.validateCompactThreshold(payload.autoCompactThreshold);
      if (!v.ok) return { ok: false, error: v.error };
    }
    const settings = saveSettings(payload);
    broadcastSettings(settings);
    return { ok: true, settings };
  });

  ipcMain.handle('flash-unlock:unlock-status', async (event) => {
    if (!isLocalMainFrameSender(event)) throw new Error('Forbidden');
    try {
      const desktopBin = unlock.detectTargetBinary();
      const desktop = desktopBin ? await unlock.analyzeBinaryAsync(desktopBin) : { status: 'not_found' };
      const cliBin = unlock.detectCliBinary();
      const cli = cliBin ? await unlock.analyzeBinaryAsync(cliBin) : null;
      return { ok: true, desktop, cli };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('flash-unlock:apply-unlock', async (event, opts = {}) => {
    if (!isLocalMainFrameSender(event)) throw new Error('Forbidden');
    try {
      const mode = opts?.mode || 'dynamic';
      const desktopBin = unlock.detectTargetBinary();
      const desktop = desktopBin
        ? await unlock.applyUnlockAsync({ targetPath: desktopBin, mode, limitTokens: opts?.limitTokens, syncConfigFiles: true })
        : { ok: false, error: '未找到 language_server' };
      let cli = null;
      if (opts?.includeCli !== false) {
        const cliBin = unlock.detectCliBinary();
        if (cliBin) {
          cli = await unlock.applyUnlockAsync({ targetPath: cliBin, mode, limitTokens: opts?.limitTokens, syncConfigFiles: true });
        }
      }
      return { ok: Boolean(desktop?.ok), desktop, cli };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
}

function getWindowWebContents(win) {
  if (!win || win.isDestroyed?.()) return null;
  if (win.webContents && !win.webContents.isDestroyed?.()) return win.webContents;
  try {
    const children = typeof win.contentView?.children === 'object' ? win.contentView.children : [];
    for (const child of children) {
      if (child?.webContents && !child.webContents.isDestroyed?.()) {
        const url = child.webContents.getURL?.() || '';
        if (/^https?:\/\/127\.0\.0\.1:\d+\//.test(url)) return child.webContents;
      }
    }
    for (const child of children) {
      if (child?.webContents && !child.webContents.isDestroyed?.()) {
        const url = child.webContents.getURL?.() || '';
        if (!url.startsWith('data:')) return child.webContents;
      }
    }
  } catch { }
  return null;
}

function scheduleRetry(win, options = {}) {
  if (!win || win.isDestroyed?.()) return;
  const attempt = Number(options.attempt || 0);
  const delays = [300, 600, 1000, 1500, 2500];
  if (attempt >= delays.length) return;
  const prev = retryTimers.get(win);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    retryTimers.delete(win);
    if (!win || win.isDestroyed?.()) return;
    void ensureInjected(win, { ...options, attempt: attempt + 1 }).catch(() => false);
  }, delays[attempt]);
  if (typeof timer.unref === 'function') timer.unref();
  retryTimers.set(win, timer);
}

async function ensureInjected(win, options = {}) {
  if (!win || win.isDestroyed?.()) return false;
  const existing = inFlightInjections.get(win);
  if (existing) {
    if (options.force) {
      await existing.catch(() => false);
      if (!win || win.isDestroyed?.()) return false;
      return ensureInjected(win, options);
    }
    return existing;
  }

  let task = null;
  task = (async () => {
    await Promise.resolve();
    try {
      if (!win || win.isDestroyed?.()) return false;
      const wc = getWindowWebContents(win);
      if (!wc || wc.isDestroyed?.()) {
        scheduleRetry(win, options);
        return false;
      }
      const url = String(wc.getURL?.() || '');
      if (!/^https?:\/\/127\.0\.0\.1:\d+\//i.test(url)) {
        scheduleRetry(win, options);
        return false;
      }

      if (!options.force) {
        const alive = await wc.executeJavaScript('Boolean(window.__AGFlashUnlock && typeof window.__AGFlashUnlock.openConfig === "function")').catch(() => false);
        if (alive === true) {
          lastAliveCheckAt.set(win, Date.now());
          return true;
        }
      }
      const src = getInjectedScriptSource();
      const res = await wc.executeJavaScript(src);
      if (res !== false) lastAliveCheckAt.set(win, Date.now());
      logRuntime('inject:ok', { wcId: wc.id, url: url.slice(0, 40), result: res !== false });
      return res !== false;
    } catch (err) {
      logRuntime('inject:err', { error: err?.message || String(err) });
      scheduleRetry(win, options);
      return false;
    } finally {
      if (task && inFlightInjections.get(win) === task) inFlightInjections.delete(win);
    }
  })();
  inFlightInjections.set(win, task);
  return task;
}

async function openConfigPopup(targetWin = null, forceOpen = true) {
  try {
    const { BrowserWindow, BaseWindow } = require('electron');
    const allWins = [
      ...(typeof BrowserWindow?.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : []),
      ...(typeof BaseWindow?.getAllWindows === 'function' ? BaseWindow.getAllWindows() : [])
    ];
    const win = (targetWin && !targetWin.isDestroyed?.() ? targetWin : null)
      || (typeof BrowserWindow?.getFocusedWindow === 'function' ? BrowserWindow.getFocusedWindow() : null)
      || (typeof BaseWindow?.getFocusedWindow === 'function' ? BaseWindow.getFocusedWindow() : null)
      || allWins.find(w => w && !w.isDestroyed?.() && getWindowWebContents(w));
    if (!win) return false;
    await ensureInjected(win, { force: false });
    const wc = getWindowWebContents(win);
    if (!wc || wc.isDestroyed?.()) return false;
    const arg = typeof forceOpen === 'boolean' ? String(forceOpen) : '';
    await wc.executeJavaScript(`Boolean(window.__AGFlashUnlock?.openConfig?.(${arg}))`).catch(() => false);
    return true;
  } catch {
    return false;
  }
}

let menuHookAttempts = 0;
function ensureMenuHook() {
  try {
    const { Menu, MenuItem } = require('electron');
    if (!Menu || !MenuItem) return;
    const appMenu = Menu.getApplicationMenu?.();
    if (!appMenu || !Array.isArray(appMenu.items) || appMenu.items.length === 0) {
      if (menuHookAttempts++ < 15) {
        const t = setTimeout(ensureMenuHook, 500);
        if (typeof t.unref === 'function') t.unref();
      }
      return;
    }
    const already = appMenu.items.some(top => top?.submenu?.items?.some(it => it?.id === 'flash-unlock-settings'));
    if (already) return;
    const targetMenu = appMenu.items.find(it => /antigravity|file|window|help/i.test(String(it?.label || ''))) || appMenu.items[0];
    if (!targetMenu?.submenu) return;
    targetMenu.submenu.insert(Math.min(1, targetMenu.submenu.items.length), new MenuItem({
      id: 'flash-unlock-settings',
      label: 'Flash 3.8 & 自动压缩设置…',
      accelerator: 'CmdOrCtrl+Shift+U',
      click: (_item, focusedWin) => { void openConfigPopup(focusedWin); }
    }));
    Menu.setApplicationMenu(appMenu);
  } catch { }
}

function installFlashUnlock(win) {
  registerIpcOnce();
  startSettingsWatchOnce();
  ensureMenuHook();
  if (!win || win.isDestroyed?.()) return;
  logRuntime('install:win', { winId: win.id || null });

  if (!boundWindows.has(win)) {
    boundWindows.add(win);
    const onActive = () => {
      if (Date.now() - (lastAliveCheckAt.get(win) || 0) < 10000) return;
      void ensureInjected(win, { force: false }).catch(() => false);
    };
    win.on?.('show', onActive);
    win.on?.('restore', onActive);
    win.on?.('focus', onActive);
  }

  const bindWc = (wc) => {
    if (!wc || boundWebContents.has(wc)) return;
    boundWebContents.add(wc);
    logRuntime('bind:wc', { wcId: wc.id, url: String(wc.getURL?.() || '').slice(0, 40) });
    wc.on('before-input-event', (event, input) => {
      try {
        if (input?.type === 'keyDown' && (input.meta || input.control) && input.shift && !input.alt
          && String(input.key || '').toLowerCase() === 'u') {
          event.preventDefault();
          void openConfigPopup(win, null);
        }
      } catch { }
    });
    wc.on('did-finish-load', () => {
      lastAliveCheckAt.delete(win);
      logRuntime('event:did-finish-load', { wcId: wc.id, url: String(wc.getURL?.() || '').slice(0, 40) });
      void ensureInjected(win, { force: true }).catch(() => false);
    });
    wc.on('dom-ready', () => void ensureInjected(win, { force: false }).catch(() => false));
    wc.on('did-navigate', () => {
      lastAliveCheckAt.delete(win);
      void ensureInjected(win, { force: false }).catch(() => false);
    });
    wc.on('did-navigate-in-page', () => void ensureInjected(win, { force: false }).catch(() => false));
  };

  const wc = getWindowWebContents(win);
  if (wc) bindWc(wc);
  try {
    if (win.contentView && typeof win.contentView.on === 'function') {
      win.contentView.on('child-added', () => {
        const nextWc = getWindowWebContents(win);
        if (nextWc) bindWc(nextWc);
      });
    }
  } catch { }
  void ensureInjected(win, { force: false }).catch(() => false);
}

if (app && typeof app.on === 'function') {
  app.on('browser-window-created', (_e, win) => installFlashUnlock(win));
}

module.exports = {
  getStateDir,
  getSettingsPath,
  loadSettings,
  saveSettings,
  installFlashUnlock,
  ensureInjected,
  registerIpcOnce
};
