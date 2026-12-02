'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { timingSafeEqual } = require('crypto');

const pluginRoot = path.resolve(__dirname, '../..');
const core = require(path.join(pluginRoot, 'core'));
const mainMod = require(path.join(pluginRoot, 'main'));
const unlock = require(path.join(pluginRoot, 'unlock'));

function findPreloadJs(env = process.env) {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR && path.join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js')
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
    } catch { }
  }
  return '';
}

function readJsonBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function renderSidecarHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Flash 3.8</title>
  <script src="/preload.js"></script>
  <style>
    :root {
      color-scheme: light dark;
      --fu-bg: var(--background, #131314);
      --fu-surface: var(--card, rgba(255, 255, 255, 0.03));
      --fu-surface-2: var(--secondary, rgba(255, 255, 255, 0.055));
      --fu-fg: var(--foreground, #eceef2);
      --fu-muted: var(--muted-foreground, #8e95a2);
      --fu-border: var(--border, rgba(255, 255, 255, 0.09));
      --fu-accent: #38bdf8;
      --fu-accent-fg: #082f49;
      --fu-ok: #34d399;
      --fu-warn: #fbbf24;
      --fu-err: #f87171;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 18px 20px 24px;
      background: var(--fu-bg);
      color: var(--fu-fg);
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .shell {
      width: 100%;
      max-width: 640px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 20px;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--fu-border);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }
    .brand-mark {
      width: 28px;
      height: 28px;
      border-radius: 8px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: rgba(56, 189, 248, 0.12);
      border: 1px solid rgba(56, 189, 248, 0.28);
      color: var(--fu-accent);
      flex: none;
    }
    .brand-text { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
    .title {
      margin: 0;
      font-size: 14.5px;
      font-weight: 600;
      letter-spacing: -0.01em;
      line-height: 1.25;
    }
    .subtitle { font-size: 11.5px; color: var(--fu-muted); }
    .ver {
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      color: var(--fu-muted);
      padding: 3px 8px;
      border-radius: 6px;
      border: 1px solid var(--fu-border);
      background: var(--fu-surface);
    }
    .section {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .section-label {
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: var(--fu-muted);
      padding: 0 2px;
    }
    .list {
      border: 1px solid var(--fu-border);
      border-radius: 10px;
      background: var(--fu-surface);
      overflow: hidden;
    }
    .item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 11px 14px;
      min-height: 44px;
    }
    .item + .item { border-top: 1px solid var(--fu-border); }
    .item-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
    .item-title { font-size: 13px; font-weight: 500; color: var(--fu-fg); }
    .item-desc { font-size: 11.5px; color: var(--fu-muted); }
    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      color: var(--fu-muted);
    }
    .dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: currentColor;
      flex: none;
    }
    /* Switch */
    .switch {
      position: relative;
      display: inline-flex;
      align-items: center;
      flex: none;
      cursor: pointer;
    }
    .switch input {
      position: absolute;
      opacity: 0;
      width: 1px;
      height: 1px;
    }
    .track {
      width: 34px;
      height: 20px;
      border-radius: 999px;
      background: rgba(148, 163, 184, 0.25);
      border: 1px solid var(--fu-border);
      position: relative;
      transition: background 140ms ease, border-color 140ms ease;
    }
    .track::after {
      content: "";
      position: absolute;
      top: 2px;
      left: 2px;
      width: 14px;
      height: 14px;
      border-radius: 50%;
      background: #fff;
      box-shadow: 0 1px 2px rgba(0,0,0,0.35);
      transition: transform 140ms cubic-bezier(0.2, 0.8, 0.2, 1);
    }
    .switch input:checked + .track {
      background: var(--fu-accent);
      border-color: var(--fu-accent);
    }
    .switch input:checked + .track::after {
      transform: translateX(14px);
    }
    .switch input:focus-visible + .track {
      outline: 2px solid var(--fu-accent);
      outline-offset: 2px;
    }
    /* Threshold Block */
    .thr-block {
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding: 13px 14px;
      border-top: 1px solid var(--fu-border);
    }
    .thr-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .thr-input-wrap {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 3px 8px 3px 6px;
      border-radius: 7px;
      border: 1px solid var(--fu-border);
      background: var(--fu-surface-2);
    }
    .thr-input-wrap:focus-within {
      border-color: var(--fu-accent);
    }
    input[type="number"] {
      width: 40px;
      border: 0;
      outline: none;
      background: transparent;
      color: var(--fu-fg);
      font: 600 13px/1.2 inherit;
      font-variant-numeric: tabular-nums;
      text-align: right;
    }
    input[type="number"]::-webkit-inner-spin-button { opacity: 0.45; }
    .thr-unit { font-size: 12px; color: var(--fu-muted); font-weight: 500; }
    .range-row {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    input[type="range"] {
      flex: 1;
      height: 4px;
      accent-color: var(--fu-accent);
      cursor: pointer;
    }
    .range-edge {
      font-size: 11px;
      color: var(--fu-muted);
      font-variant-numeric: tabular-nums;
      min-width: 28px;
    }
    .segmented {
      display: grid;
      grid-template-columns: repeat(5, 1fr);
      gap: 4px;
      padding: 3px;
      border-radius: 8px;
      background: var(--fu-surface-2);
      border: 1px solid var(--fu-border);
    }
    .segmented button {
      appearance: none;
      border: 1px solid transparent;
      background: transparent;
      color: var(--fu-muted);
      border-radius: 6px;
      padding: 6px 0;
      font: 500 12px/1.1 inherit;
      font-variant-numeric: tabular-nums;
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease, border-color 120ms ease, transform 80ms ease;
    }
    .segmented button:hover { color: var(--fu-fg); background: rgba(255, 255, 255, 0.04); }
    .segmented button:active { transform: scale(0.97); }
    .segmented button.active {
      background: var(--fu-bg);
      color: var(--fu-accent);
      border-color: rgba(56, 189, 248, 0.38);
      font-weight: 600;
    }
    .footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-top: 4px;
    }
    .hint {
      font-size: 11.5px;
      color: var(--fu-muted);
      min-height: 16px;
    }
    .action-btn {
      appearance: none;
      border: 1px solid rgba(56, 189, 248, 0.4);
      background: rgba(56, 189, 248, 0.14);
      color: var(--fu-accent);
      border-radius: 8px;
      padding: 7px 14px;
      font: 500 12.5px/1.2 inherit;
      cursor: pointer;
      white-space: nowrap;
      transition: background 120ms ease, transform 80ms ease, border-color 120ms ease;
    }
    .action-btn:hover:not(:disabled) {
      background: rgba(56, 189, 248, 0.22);
      border-color: var(--fu-accent);
      transform: translateY(-1px);
    }
    .action-btn:active:not(:disabled) { transform: scale(0.98); }
    .action-btn:disabled { opacity: 0.55; cursor: default; }
    button:focus-visible { outline: 2px solid var(--fu-accent); outline-offset: 2px; }
  </style>
</head>
<body>
  <main class="shell">
    <header class="topbar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
            <path d="M13 2L4 14h7l-2 8 9-12h-7l2-8z"/>
          </svg>
        </span>
        <div class="brand-text">
          <h1 class="title">Flash 3.8 & 上下文解锁</h1>
          <span class="subtitle">Gemini 3.8 Flash · 1M 动态上下文 · 自动压缩</span>
        </div>
      </div>
      <span class="ver">v1.0.0</span>
    </header>

    <section class="section" aria-label="运行状态">
      <div class="section-label">通道与解锁状态</div>
      <div class="list">
        <div class="item">
          <div class="item-main">
            <span class="item-title">Gemini 3.8 Flash + Orchestrator</span>
            <span class="item-desc">主模型选择器与 Planner / Executor 角色注入</span>
          </div>
          <span class="status-pill" style="color:var(--fu-ok)"><span class="dot"></span>已启用</span>
        </div>
        <div class="item">
          <div class="item-main">
            <span class="item-title">Desktop language_server</span>
            <span class="item-desc">移除 256K 截断，动态跟随模型物理上限</span>
          </div>
          <span id="desktop-status" class="status-pill"><span class="dot"></span><span>检测中…</span></span>
        </div>
        <div class="item">
          <div class="item-main">
            <span class="item-title">agy CLI</span>
            <span class="item-desc">终端二进制同步解锁与模型补丁</span>
          </div>
          <span id="cli-status" class="status-pill"><span class="dot"></span><span>检测中…</span></span>
        </div>
      </div>
    </section>

    <section class="section" aria-label="自动压缩配置">
      <div class="section-label">自动压缩策略</div>
      <div class="list">
        <label class="item" for="chk-auto" style="cursor:pointer">
          <div class="item-main">
            <span class="item-title">原生后台静默压缩</span>
            <span class="item-desc">注入 CheckpointConfig 上限，由 language_server 后台自动压缩（支持长任务中途触发，无消息气泡）</span>
          </div>
          <span class="switch">
            <input id="chk-auto" type="checkbox" />
            <span class="track" aria-hidden="true"></span>
          </span>
        </label>
        <div class="thr-block">
          <div class="thr-head">
            <div class="item-main">
              <span class="item-title">触发阈值</span>
              <span id="thr-preview" class="item-desc">默认 60%（1M 模型约 629K tokens 触发）</span>
            </div>
            <label class="thr-input-wrap" for="inp-threshold">
              <input id="inp-threshold" type="number" min="20" max="99" step="1" />
              <span class="thr-unit">%</span>
            </label>
          </div>
          <div class="range-row">
            <span class="range-edge">20%</span>
            <input id="rng-threshold" type="range" min="20" max="99" step="1" aria-label="压缩阈值滑块" />
            <span class="range-edge" style="text-align:right">99%</span>
          </div>
          <div class="segmented" id="presets">
            <button type="button" data-p="50">50%</button>
            <button type="button" data-p="60">60%</button>
            <button type="button" data-p="70">70%</button>
            <button type="button" data-p="80">80%</button>
            <button type="button" data-p="90">90%</button>
          </div>
        </div>
      </div>
    </section>

    <footer class="footer">
      <span id="msg" class="hint">按 Cmd+Shift+U 也可随时弹窗配置</span>
      <button type="button" class="action-btn" id="btn-unlock">重新校验解锁</button>
    </footer>
  </main>
  <script>
    (() => {
      const params = new URLSearchParams(location.search);
      const token = params.get('token') || '';
      const chkAuto = document.getElementById('chk-auto');
      const inpThr = document.getElementById('inp-threshold');
      const rngThr = document.getElementById('rng-threshold');
      const presets = document.getElementById('presets');
      const desktopEl = document.getElementById('desktop-status');
      const cliEl = document.getElementById('cli-status');
      const msgEl = document.getElementById('msg');
      const thrPreviewEl = document.getElementById('thr-preview');
      const btnUnlock = document.getElementById('btn-unlock');

      let settings = { autoCompactEnabled: true, autoCompactThreshold: 60 };

      const apiUrl = (p) => token ? p + '?token=' + encodeURIComponent(token) : p;
      const headers = (json) => {
        const h = {};
        if (token) h['x-sidecar-token'] = token;
        if (json) h['content-type'] = 'application/json';
        return h;
      };

      function formatUnlock(info) {
        if (!info) return { text: '未检测到', color: 'var(--fu-muted)' };
        if (info.status === 'patched_loaded') return { text: '已解锁 (生效中)', color: 'var(--fu-ok)' };
        if (info.status === 'patched_pending_restart' || info.status === 'patched_runtime_unconfirmed') {
          return { text: '已解锁 (1M)', color: 'var(--fu-ok)' };
        }
        if (info.status === 'not_patched') return { text: '未解锁 (256K 限制)', color: 'var(--fu-err)' };
        return { text: info.statusText || '未知', color: 'var(--fu-muted)' };
      }

      function setStatusPill(el, info) {
        const res = formatUnlock(info);
        el.style.color = res.color;
        const label = el.querySelector('span:last-child');
        if (label) label.textContent = res.text;
        else el.textContent = res.text;
      }

      function updatePreview(pct) {
        if (!thrPreviewEl) return;
        const approxK = Math.round((1048576 * pct) / 100 / 1000);
        thrPreviewEl.textContent = settings.autoCompactEnabled
          ? ('1M 模型约 ' + approxK + 'K tokens 触发后端原生压缩（20% ~ 99%）')
          : '已关闭，将使用解锁后的 983K 全量上下文窗口';
      }

      function render(statusData) {
        chkAuto.checked = settings.autoCompactEnabled;
        if (document.activeElement !== inpThr) inpThr.value = String(settings.autoCompactThreshold);
        if (document.activeElement !== rngThr) rngThr.value = String(settings.autoCompactThreshold);
        updatePreview(settings.autoCompactThreshold);
        for (const b of presets.querySelectorAll('button[data-p]')) {
          b.classList.toggle('active', Number(b.getAttribute('data-p')) === settings.autoCompactThreshold);
        }
        if (statusData) {
          setStatusPill(desktopEl, statusData.desktop);
          setStatusPill(cliEl, statusData.cli);
        }
      }

      async function refresh() {
        try {
          const res = await fetch(apiUrl('/api/status'), { headers: headers(false) });
          if (!res.ok) return;
          const data = await res.json();
          if (data.settings) settings = data.settings;
          render(data);
        } catch {}
      }

      async function save(patch) {
        const res = await fetch(apiUrl('/api/settings'), {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify(patch)
        });
        const data = await res.json().catch(() => ({}));
        if (data.ok && data.settings) {
          settings = data.settings;
          msgEl.textContent = '已保存 · ' + (settings.autoCompactEnabled ? ('达到 ' + settings.autoCompactThreshold + '% 自动压缩') : '自动压缩已关闭');
          render();
        } else if (data.error) {
          msgEl.textContent = data.error;
        }
      }

      chkAuto.addEventListener('change', () => { void save({ autoCompactEnabled: chkAuto.checked }); });
      const commitThr = (val) => {
        const n = Number(val);
        if (!Number.isInteger(n) || n < 20 || n > 99) {
          msgEl.textContent = '阈值需为 20 ~ 99 的整数';
          return;
        }
        void save({ autoCompactThreshold: n });
      };
      inpThr.addEventListener('change', () => commitThr(inpThr.value));
      inpThr.addEventListener('keydown', (e) => { if (e.key === 'Enter') commitThr(inpThr.value); });
      rngThr.addEventListener('input', () => {
        inpThr.value = rngThr.value;
        for (const b of presets.querySelectorAll('button[data-p]')) {
          b.classList.toggle('active', Number(b.getAttribute('data-p')) === Number(rngThr.value));
        }
      });
      rngThr.addEventListener('change', () => commitThr(rngThr.value));
      presets.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-p]');
        if (b) void save({ autoCompactThreshold: Number(b.getAttribute('data-p')) });
      });
      btnUnlock.addEventListener('click', async () => {
        btnUnlock.disabled = true;
        msgEl.textContent = '正在应用动态上下文解锁…';
        try {
          const res = await fetch(apiUrl('/api/unlock'), { method: 'POST', headers: headers(true), body: '{}' });
          const data = await res.json().catch(() => ({}));
          msgEl.textContent = data.ok ? '✅ 动态解锁已就绪（重启生效）' : (data.error || '解锁失败');
          await refresh();
        } finally {
          btnUnlock.disabled = false;
        }
      });

      void refresh();
      setInterval(refresh, 4000);
    })();
  </script>
</body>
</html>`;
}

function createSidecarHandler({ token = '', env = process.env } = {}) {
  const preloadJs = findPreloadJs(env);
  const cleanToken = String(token || '').trim();

  function isAuthorized(req, url) {
    if (url.pathname === '/preload.js') return true;
    if (!cleanToken) return false;
    const rawHeader = req.headers['x-sidecar-token'];
    const provided = String((Array.isArray(rawHeader) ? rawHeader[0] : rawHeader) || url.searchParams.get('token') || '');
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(cleanToken, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  return async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(preloadJs);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderSidecarHtml());
      return;
    }
    if (!isAuthorized(req, url)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      const settings = mainMod.loadSettings();
      const desktopBin = unlock.detectTargetBinary();
      const desktop = desktopBin ? await unlock.analyzeBinaryAsync(desktopBin) : null;
      const cliBin = unlock.detectCliBinary();
      const cli = cliBin ? await unlock.analyzeBinaryAsync(cliBin) : null;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, settings, desktop, cli }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      try {
        const body = await readJsonBody(req);
        if (body && body.autoCompactThreshold !== undefined) {
          const v = core.validateCompactThreshold(body.autoCompactThreshold);
          if (!v.ok) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: v.error }));
            return;
          }
        }
        const settings = mainMod.saveSettings(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, settings }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/unlock') {
      try {
        const desktopBin = unlock.detectTargetBinary();
        const desktop = desktopBin
          ? await unlock.applyUnlockAsync({ targetPath: desktopBin, mode: 'dynamic', syncConfigFiles: true })
          : { ok: false, error: '未找到 language_server' };
        const cliBin = unlock.detectCliBinary();
        const cli = cliBin
          ? await unlock.applyUnlockAsync({ targetPath: cliBin, mode: 'dynamic', syncConfigFiles: true })
          : null;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: Boolean(desktop?.ok), desktop, cli, error: desktop?.error || null }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'not_found' }));
  };
}

if (require.main === module) {
  const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  const token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    process.stderr.write('Missing or invalid ANTIGRAVITY_SIDECAR_WEB_PORT\n');
    process.exit(1);
  }
  const server = http.createServer(createSidecarHandler({ token, env: process.env }));
  server.listen(port, '127.0.0.1');
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      server.close(() => process.exit(0));
    });
  }
}

module.exports = { createSidecarHandler, renderSidecarHtml };
