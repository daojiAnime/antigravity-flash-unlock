(function () {
  'use strict';

  const core = typeof __AGFlashUnlockCore !== 'undefined'
    ? __AGFlashUnlockCore
    : globalThis.__AGFlashUnlockCore;
  if (!core) return false;

  if (globalThis.__AGFlashUnlock?.dispose) {
    try { globalThis.__AGFlashUnlock.dispose(); } catch { }
  }

  const UUID_RE = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
  const state = {
    disposed: false,
    ctx: null,
    modelCaps: {},
    modelCapDetails: {},
    lastModelsSyncAt: 0,
    modelsSyncBusy: false,
    compactBusy: false,
    settings: core.normalizeCompactSettings({}),
    unlockDesktopStatus: null,
    modalOpen: false,
    statusMsg: '',
    lastAppliedLimit: null
  };
  const cascadeConfigByRoute = new Map();
  let lastCascadeConfig = null;
  let hookedLsClient = null;
  let mendelRefreshedOnce = false;
  let unsubSettings = null;
  let unsubOpenConfig = null;
  let hostEl = null;
  let shadow = null;

  function getCsrf() {
    try {
      const cfg = globalThis.__APP_CONFIG__;
      if (cfg && typeof cfg.csrfToken === 'string' && cfg.csrfToken.trim()) return cfg.csrfToken.trim();
      const raw = document.cookie || '';
      const m = raw.match(/(?:^|;\s*)agy_session_csrf_token=([^;]+)/);
      if (m && m[1]) return decodeURIComponent(m[1]);
    } catch { }
    return null;
  }

  function parseRoute() {
    try {
      const loc = globalThis.location;
      if (!loc) return null;
      const pathname = String(loc.pathname || '');
      const search = String(loc.search || '');
      const focusMatch = search.match(/[?&]focused=([^&#]+)/i);
      if (focusMatch && UUID_RE.test(decodeURIComponent(focusMatch[1]))) {
        return decodeURIComponent(focusMatch[1]);
      }
      const m = pathname.match(/\/c\/([^/?#]+)/i);
      if (!m) return null;
      const segs = decodeURIComponent(m[1]).split(/[+,]/).map(s => s.trim()).filter(s => UUID_RE.test(s));
      return segs[0] || null;
    } catch {
      return null;
    }
  }

  function ingestModelCapabilities(json) {
    const details = core.extractModelCapDetails(json);
    Object.assign(state.modelCapDetails, details);
    for (const [k, v] of Object.entries(details)) {
      state.modelCaps[k] = v.maxTokens;
    }
  }

  function indexReduxModelEnums(cmcd) {
    const list = Array.isArray(cmcd?.clientModelConfigs) ? cmcd.clientModelConfigs : [];
    for (const cfg of list) {
      const enumVal = cfg?.modelOrAlias?.choice?.case === 'model' ? cfg.modelOrAlias.choice.value : null;
      if (enumVal === null || enumVal === undefined) continue;
      const idKey = String(cfg?.modelId || '').trim().toLowerCase().replace(/^model_/, '');
      const detail = (idKey && state.modelCapDetails[idKey]) || null;
      if (detail) {
        state.modelCapDetails[String(enumVal)] = detail;
        state.modelCaps[String(enumVal)] = detail.maxTokens;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Module 1: Gemini 3.8 Flash + Orchestrator & Native Checkpoint Hook
  // -------------------------------------------------------------------------
  function transformOutgoingSendRequest(req) {
    if (!req || typeof req !== 'object') return req;
    if (req.cascadeConfig && typeof req.cascadeConfig === 'object') {
      lastCascadeConfig = req.cascadeConfig;
      if (req.cascadeId) {
        cascadeConfigByRoute.set(String(req.cascadeId), req.cascadeConfig);
        if (cascadeConfigByRoute.size > 64) {
          cascadeConfigByRoute.delete(cascadeConfigByRoute.keys().next().value);
        }
      }
    }
    const res = core.applyCheckpointConfigToSendRequest(req, state.settings, state.modelCapDetails);
    if (res.changed) {
      state.lastAppliedLimit = res.targetLimit;
      return res.req;
    }
    return req;
  }
  globalThis.__agFlashUnlockTransformSend = transformOutgoingSendRequest;

  async function maybePatchModelRpcResponse(urlStr, response) {
    try {
      if (!response || response.ok === false || typeof response.clone !== 'function' || typeof Response !== 'function') {
        return response;
      }
      const sUrl = String(urlStr || '');
      const isUserStatus = /(?:^|\/)GetUserStatus(?:$|[?#])/i.test(sUrl);
      const isMendel = !isUserStatus && /(?:^|\/)GetMendelFlags(?:$|[?#])/i.test(sUrl);
      const isAvailModels = !isUserStatus && !isMendel && /(?:^|\/)GetAvailableModels(?:$|[?#])/i.test(sUrl);

      if (isAvailModels) {
        try {
          const cloned = await response.clone().json();
          ingestModelCapabilities(cloned);
        } catch { }
        return response;
      }
      if (!isUserStatus && !isMendel) return response;

      const ct = String(response.headers?.get?.('content-type') || '').toLowerCase();
      if (ct.includes('application/grpc-web+json')) {
        const ab = await response.clone().arrayBuffer();
        const fn = isUserStatus ? core.patchGetUserStatusGrpcWebBytes : core.patchGetMendelFlagsGrpcWebBytes;
        const patched = fn(new Uint8Array(ab));
        if (!patched?.changed) return response;
        const headers = typeof Headers === 'function' ? new Headers(response.headers || undefined) : response.headers;
        try { headers?.delete?.('content-length'); } catch { }
        return new Response(patched.bytes, { status: response.status, statusText: response.statusText, headers });
      }
      if (ct.includes('application/json') || ct.includes('application/connect+json')) {
        const text = await response.clone().text();
        const parsed = JSON.parse(text);
        const fn = isUserStatus ? core.patchGetUserStatusJsonObject : core.patchGetMendelFlagsJsonObject;
        const patched = fn(parsed);
        if (!patched?.changed) return response;
        const headers = typeof Headers === 'function' ? new Headers(response.headers || undefined) : response.headers;
        try { headers?.delete?.('content-length'); } catch { }
        return new Response(JSON.stringify(patched.data), { status: response.status, statusText: response.statusText, headers });
      }
    } catch { }
    return response;
  }

  const origFetch = typeof globalThis.fetch === 'function' ? globalThis.fetch : null;
  const rawFetch = origFetch?.__agFlashUnlockOrig || origFetch;
  const wrappedFetch = (origFetch && !origFetch.__agFlashUnlockOrig)
    ? async function (...args) {
      const res = await origFetch.apply(this, args);
      const urlStr = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
      return maybePatchModelRpcResponse(urlStr, res);
    }
    : null;
  if (wrappedFetch) {
    wrappedFetch.__agFlashUnlockOrig = origFetch;
    globalThis.fetch = wrappedFetch;
  }

  function findHostContexts() {
    const result = { store: null, authService: null };
    try {
      const rootEl = document.getElementById('root');
      if (!rootEl) return result;
      const fiberKey = Object.keys(rootEl).find(k => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$'));
      if (!fiberKey) return result;
      const queue = [rootEl[fiberKey]];
      const visited = new Set();
      let visits = 0;
      while (queue.length > 0 && visits < 1500) {
        const node = queue.shift();
        if (!node || typeof node !== 'object' || visited.has(node)) continue;
        visited.add(node);
        visits++;
        if (!result.store) {
          const candidates = [
            node.memoizedProps?.value?.store,
            node.memoizedProps?.store,
            node.pendingProps?.value?.store,
            node.pendingProps?.store,
            node.stateNode?.current?.memoizedProps?.value?.store
          ];
          for (const store of candidates) {
            if (store && typeof store.getState === 'function' && typeof store.dispatch === 'function') {
              try {
                const st = store.getState();
                if (st && typeof st === 'object' && 'userStatus' in st) {
                  result.store = store;
                  break;
                }
              } catch { }
            }
          }
        }
        if (!result.authService) {
          const authSvc = node.memoizedProps?.value?.core?.authService || node.pendingProps?.value?.core?.authService;
          if (authSvc && typeof authSvc._onAuthStateChange === 'function' && authSvc._authState) {
            result.authService = authSvc;
          }
        }
        if (result.store && result.authService) break;
        if (node.stateNode?.current && !visited.has(node.stateNode.current)) queue.push(node.stateNode.current);
        if (node.child && !visited.has(node.child)) queue.push(node.child);
        if (node.sibling && !visited.has(node.sibling)) queue.push(node.sibling);
      }
    } catch { }
    return result;
  }

  function installLsClientHooks(lsClient) {
    if (!lsClient || typeof lsClient !== 'object') return;
    if (typeof lsClient.sendUserCascadeMessage === 'function') {
      globalThis.__agFlashUnlockLsClient = lsClient;
    }
    if (typeof lsClient.getMendelFlags === 'function' && !lsClient.__agFlashOrigMendel) {
      const orig = lsClient.getMendelFlags;
      lsClient.__agFlashOrigMendel = orig;
      lsClient.getMendelFlags = async function (...args) {
        const res = await orig.apply(this, args);
        try {
          const patched = core.patchGetMendelFlagsJsonObject(res);
          if (patched?.changed) return patched.data;
        } catch { }
        return res;
      };
      hookedLsClient = lsClient;
    }
    if (typeof lsClient.getUserStatus === 'function' && !lsClient.__agFlashOrigUserStatus) {
      const orig = lsClient.getUserStatus;
      lsClient.__agFlashOrigUserStatus = orig;
      lsClient.getUserStatus = async function (...args) {
        const res = await orig.apply(this, args);
        try {
          const patched = core.patchGetUserStatusJsonObject(res);
          if (patched?.changed) return patched.data;
        } catch { }
        return res;
      };
      hookedLsClient = lsClient;
    }
    if (typeof lsClient.sendUserCascadeMessage === 'function' && !lsClient.__agFlashOrigSend) {
      const orig = lsClient.sendUserCascadeMessage;
      lsClient.__agFlashOrigSend = orig;
      lsClient.sendUserCascadeMessage = function (req, opts) {
        let nextReq = req;
        try {
          if (typeof globalThis.__agFlashUnlockTransformSend === 'function') {
            nextReq = globalThis.__agFlashUnlockTransformSend(req) || req;
          }
        } catch { }
        return orig.call(this, nextReq, opts);
      };
      hookedLsClient = lsClient;
    }
  }

  function syncModelsToHostStore() {
    if (state.disposed) return true;
    const { store, authService } = findHostContexts();
    if (authService?._lsClient) installLsClientHooks(authService._lsClient);
    if (!mendelRefreshedOnce && authService && authService._authState?.state === 'signedIn') {
      mendelRefreshedOnce = true;
      try { authService._onAuthStateChange(authService._authState); } catch { }
    }
    if (!store) return false;
    const curUserStatus = store.getState()?.userStatus;
    const cmcd = curUserStatus?.cascadeModelConfigData;
    if (!cmcd || !Array.isArray(cmcd.clientModelConfigs) || !cmcd.clientModelConfigs.length) return false;
    indexReduxModelEnums(cmcd);
    const patched = core.injectHiddenModelsIntoCascadeConfig(cmcd, { format: 'redux' });
    if (patched?.changed) {
      store.dispatch({
        type: 'userStatus/setUserStatus',
        payload: { ...curUserStatus, cascadeModelConfigData: patched.data }
      });
    }
    return true;
  }

  async function syncModelCapsIfNeeded() {
    if (state.modelsSyncBusy || (Date.now() - state.lastModelsSyncAt < 300000 && Object.keys(state.modelCapDetails).length > 0)) return;
    const csrf = getCsrf();
    if (!csrf || !rawFetch) return;
    state.modelsSyncBusy = true;
    try {
      const res = await rawFetch('/exa.language_server_pb.LanguageServerService/GetAvailableModels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-codeium-csrf-token': csrf },
        body: JSON.stringify({ forceRefresh: false })
      });
      if (res.ok) {
        ingestModelCapabilities(await res.json());
        state.lastModelsSyncAt = Date.now();
        const { store } = findHostContexts();
        const cmcd = store?.getState?.()?.userStatus?.cascadeModelConfigData;
        if (cmcd) indexReduxModelEnums(cmcd);
      }
    } catch { }
    finally { state.modelsSyncBusy = false; }
  }

  const syncTimers = [];
  (function scheduleBootSync() {
    const delays = [300, 900, 2000, 4500];
    let idx = 0;
    const step = () => {
      if (state.disposed) return;
      void syncModelCapsIfNeeded();
      if (syncModelsToHostStore()) return;
      if (idx < delays.length) syncTimers.push(setTimeout(step, delays[idx++]));
    };
    syncTimers.push(setTimeout(step, 50));
  })();

  // -------------------------------------------------------------------------
  // Module 2: 按需上下文读取 & 纯后台 RPC /compact
  // -------------------------------------------------------------------------
  async function fetchCurrentContextOnce() {
    const route = parseRoute();
    const csrf = getCsrf();
    if (!route || !csrf || !rawFetch) {
      state.ctx = null;
      return null;
    }
    try {
      await syncModelCapsIfNeeded();
      const res = await rawFetch('/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-codeium-csrf-token': csrf },
        body: JSON.stringify({ cascadeId: route, generatorMetadataOffset: 0, includeMessages: false })
      });
      if (!res.ok) return null;
      const data = await res.json();
      const rows = Array.isArray(data?.generatorMetadata) ? data.generatorMetadata : [];
      state.ctx = core.summarizeGeneratorContext(rows.slice(-3), state.modelCaps, null);
      return state.ctx;
    } catch {
      return null;
    }
  }

  function resolveFallbackCascadeConfig() {
    try {
      const { store } = findHostContexts();
      const cmcd = store?.getState?.()?.userStatus?.cascadeModelConfigData;
      const defModel = cmcd?.defaultOverrideModelConfig?.modelOrAlias?.choice?.value
        ?? cmcd?.clientModelConfigs?.[0]?.modelOrAlias?.choice?.value;
      if (defModel !== undefined && defModel !== null) {
        return {
          $typeName: 'exa.cortex_pb.CascadeConfig',
          plannerConfig: {
            $typeName: 'exa.cortex_pb.CascadePlannerConfig',
            planModel: defModel
          }
        };
      }
    } catch { }
    return null;
  }

  async function requestOfficialCompact() {
    if (state.compactBusy) return false;
    const route = parseRoute();
    if (!route) {
      state.statusMsg = '当前无可压缩的活跃会话';
      renderUi();
      return false;
    }
    const lsClient = globalThis.__agFlashUnlockLsClient || findHostContexts().authService?._lsClient || null;
    const cascadeConfig = cascadeConfigByRoute.get(route) || lastCascadeConfig || resolveFallbackCascadeConfig();
    if (!lsClient || typeof lsClient.sendUserCascadeMessage !== 'function') {
      state.statusMsg = '未捕获到 language_server RPC 客户端';
      renderUi();
      return false;
    }
    if (!cascadeConfig) {
      state.statusMsg = '请先在本窗口发送任意消息以绑定会话模型配置';
      renderUi();
      return false;
    }
    state.compactBusy = true;
    state.statusMsg = '正在通过后台 RPC 触发 /compact…';
    renderUi();
    try {
      const rpcReq = core.buildCompactSlashRpcRequest(route, cascadeConfig);
      await lsClient.sendUserCascadeMessage(rpcReq);
      state.statusMsg = '✅ 已通过后台 RPC 提交官方 /compact';
      return true;
    } catch (err) {
      state.statusMsg = `RPC 压缩失败: ${err?.message || String(err)}`;
      return false;
    } finally {
      state.compactBusy = false;
      renderUi();
    }
  }

  // -------------------------------------------------------------------------
  // Module 3: 无胶囊居中弹窗配置 (Cmd/Ctrl+Shift+U 或顶部菜单唤起)
  // -------------------------------------------------------------------------
  function fmtTokens(n) {
    if (!Number.isFinite(n) || n <= 0) return '-';
    if (n >= 1000000) return `${(n / 1000000).toFixed(2)}M`;
    if (n >= 1000) return `${Math.round(n / 1000)}K`;
    return String(n);
  }

  function ensureModalBuilt() {
    if (state.disposed || typeof document === 'undefined' || hostEl) return;
    hostEl = document.createElement('div');
    hostEl.id = 'ag-flash-unlock-host';
    hostEl.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:auto;';
    shadow = hostEl.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host { font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif; font-size: 13px; }
        .backdrop {
          position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
          background: rgba(9, 10, 14, 0.62); backdrop-filter: blur(6px);
          z-index: 2147483647; pointer-events: auto;
        }
        .modal {
          width: 400px; max-width: calc(100vw - 32px); padding: 18px 20px;
          border-radius: 14px; border: 1px solid rgba(255,255,255,0.1);
          background: #141518; color: #eceef2;
          box-shadow: 0 24px 60px rgba(0,0,0,0.65);
          display: flex; flex-direction: column; gap: 14px;
        }
        .hdr { display: flex; justify-content: space-between; align-items: center; padding-bottom: 10px; border-bottom: 1px solid rgba(255,255,255,0.08); }
        .hdr-left { display: flex; align-items: center; gap: 9px; font-weight: 600; font-size: 14px; letter-spacing: -0.01em; }
        .hdr-mark {
          width: 24px; height: 24px; border-radius: 7px; display: inline-flex; align-items: center; justify-content: center;
          background: rgba(56,189,248,0.14); border: 1px solid rgba(56,189,248,0.28); color: #38bdf8;
        }
        .close-x {
          border: none; background: transparent; color: #8e95a2; font-size: 15px;
          line-height: 1; cursor: pointer; padding: 4px 7px; border-radius: 7px;
        }
        .close-x:hover { background: rgba(255,255,255,0.08); color: #fff; }
        .group {
          border: 1px solid rgba(255,255,255,0.08); border-radius: 10px;
          background: rgba(255,255,255,0.025); overflow: hidden;
        }
        .row {
          display: flex; justify-content: space-between; align-items: center; gap: 10px;
          padding: 9px 12px; font-size: 12.5px;
        }
        .row + .row { border-top: 1px solid rgba(255,255,255,0.07); }
        .muted { color: #8e95a2; font-size: 11.5px; font-variant-numeric: tabular-nums; }
        .switch { position: relative; display: inline-flex; align-items: center; cursor: pointer; }
        .switch input { position: absolute; opacity: 0; width: 1px; height: 1px; }
        .track {
          width: 34px; height: 20px; border-radius: 999px;
          background: rgba(148,163,184,0.26); border: 1px solid rgba(255,255,255,0.1);
          position: relative; transition: background 140ms ease, border-color 140ms ease;
        }
        .track::after {
          content: ""; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px;
          border-radius: 50%; background: #fff; transition: transform 140ms cubic-bezier(0.2,0.8,0.2,1);
        }
        .switch input:checked + .track { background: #38bdf8; border-color: #38bdf8; }
        .switch input:checked + .track::after { transform: translateX(14px); }
        .thr-box { padding: 10px 12px; border-top: 1px solid rgba(255,255,255,0.07); display: flex; flex-direction: column; gap: 9px; }
        .thr-top { display: flex; justify-content: space-between; align-items: center; font-size: 12.5px; }
        .thr-input {
          display: inline-flex; align-items: center; gap: 3px; padding: 3px 7px; border-radius: 6px;
          border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.05);
        }
        input[type="number"] {
          width: 40px; border: 0; outline: none; background: transparent; color: #f8fafc;
          font: 600 12.5px/1.2 inherit; font-variant-numeric: tabular-nums; text-align: right;
        }
        .presets {
          display: grid; grid-template-columns: repeat(5, 1fr); gap: 3px; padding: 3px;
          border-radius: 8px; background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08);
        }
        .btn {
          border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.05);
          color: #eceef2; border-radius: 7px; padding: 6px 12px; font: 500 12px/1.2 inherit; cursor: pointer;
          transition: background 120ms ease, border-color 120ms ease, transform 80ms ease;
        }
        .btn:hover { border-color: rgba(56,189,248,0.65); color: #fff; }
        .btn:active { transform: scale(0.98); }
        .btn.primary { background: rgba(56,189,248,0.16); border-color: rgba(56,189,248,0.45); color: #38bdf8; }
        .presets .btn { border-color: transparent; background: transparent; color: #8e95a2; padding: 5px 0; font-variant-numeric: tabular-nums; }
        .presets .btn.active { border-color: rgba(56,189,248,0.38); background: #141518; color: #38bdf8; font-weight: 600; }
        .footer { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
      </style>
      <div class="backdrop" id="backdrop">
        <div class="modal" id="modal-card" role="dialog" aria-modal="true" aria-label="Flash 3.8 与自动压缩设置">
          <div class="hdr">
            <div class="hdr-left">
              <span class="hdr-mark" aria-hidden="true">⚡</span>
              <span>Flash 3.8 & 上下文解锁</span>
            </div>
            <button class="close-x" id="btn-close" type="button" title="关闭 (Esc)">✕</button>
          </div>
          <div class="group">
            <div class="row">
              <span>当前会话上下文</span>
              <span class="muted" id="ctx-line">按需读取</span>
            </div>
            <div class="row">
              <span>Gemini 3.8 + Orchestrator</span>
              <span style="color:#34d399;font-weight:500">已启用</span>
            </div>
            <div class="row">
              <span>上下文完全解锁</span>
              <span id="unlock-badge" class="muted">检测中…</span>
            </div>
          </div>
          <div class="group">
            <label class="row" for="chk-auto" style="cursor:pointer">
              <span>原生后台静默压缩 (Checkpoint)</span>
              <span class="switch">
                <input id="chk-auto" type="checkbox" />
                <span class="track" aria-hidden="true"></span>
              </span>
            </label>
            <div class="thr-box">
              <div class="thr-top">
                <span>自动压缩阈值 (默认 60%)</span>
                <label class="thr-input" for="inp-threshold">
                  <input id="inp-threshold" type="number" min="20" max="99" step="1" />
                  <span class="muted">%</span>
                </label>
              </div>
              <div class="presets" id="presets">
                <button class="btn" data-p="50" type="button">50%</button>
                <button class="btn" data-p="60" type="button">60%</button>
                <button class="btn" data-p="70" type="button">70%</button>
                <button class="btn" data-p="80" type="button">80%</button>
                <button class="btn" data-p="90" type="button">90%</button>
              </div>
            </div>
          </div>
          <div class="footer">
            <button class="btn" id="btn-unlock" type="button">重新校验解锁</button>
            <button class="btn primary" id="btn-compact" type="button">RPC 立即压缩</button>
          </div>
          <div id="status-msg" class="muted" style="min-height:15px"></div>
        </div>
      </div>
    `;

    const backdrop = shadow.getElementById('backdrop');
    const card = shadow.getElementById('modal-card');
    const chkAuto = shadow.getElementById('chk-auto');
    const inpThr = shadow.getElementById('inp-threshold');

    const closeModal = () => {
      state.modalOpen = false;
      renderUi();
    };
    backdrop.addEventListener('click', closeModal);
    card.addEventListener('click', (e) => e.stopPropagation());
    shadow.getElementById('btn-close').addEventListener('click', closeModal);

    const persistSettings = async (patch) => {
      const next = core.normalizeCompactSettings({ ...state.settings, ...patch });
      state.settings = next;
      if (globalThis.flashUnlockAPI?.saveSettings) {
        const out = await globalThis.flashUnlockAPI.saveSettings(next);
        if (out?.ok && out.settings) {
          state.settings = out.settings;
          state.statusMsg = `已保存：${out.settings.autoCompactEnabled ? `后端静默压缩 ${out.settings.autoCompactThreshold}%` : '已关闭自动压缩 (使用全量上限)'}`;
        } else if (out?.error) {
          state.statusMsg = out.error;
        }
      }
      renderUi();
    };

    chkAuto.addEventListener('change', () => void persistSettings({ autoCompactEnabled: chkAuto.checked }));
    const commitThresholdInput = () => {
      const v = core.validateCompactThreshold(Number(inpThr.value));
      if (!v.ok) {
        state.statusMsg = v.error;
        renderUi();
        return;
      }
      void persistSettings({ autoCompactThreshold: v.threshold });
    };
    inpThr.addEventListener('change', commitThresholdInput);
    inpThr.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') commitThresholdInput();
    });
    shadow.getElementById('presets').addEventListener('click', (e) => {
      const btn = e.target?.closest?.('button[data-p]');
      if (!btn) return;
      void persistSettings({ autoCompactThreshold: Number(btn.getAttribute('data-p')) });
    });
    shadow.getElementById('btn-compact').addEventListener('click', () => void requestOfficialCompact());
    shadow.getElementById('btn-unlock').addEventListener('click', async () => {
      if (!globalThis.flashUnlockAPI?.applyUnlock) return;
      state.statusMsg = '正在应用动态上下文解锁…';
      renderUi();
      const res = await globalThis.flashUnlockAPI.applyUnlock({ mode: 'dynamic', includeCli: true });
      state.statusMsg = res?.ok ? '✅ 已解锁，重启 Antigravity 生效' : (res?.desktop?.error || res?.error || '解锁失败');
      await refreshUnlockStatus();
    });
  }

  async function refreshUnlockStatus() {
    if (!globalThis.flashUnlockAPI?.getUnlockStatus) return;
    try {
      const res = await globalThis.flashUnlockAPI.getUnlockStatus();
      if (res?.ok) state.unlockDesktopStatus = res.desktop;
      renderUi();
    } catch { }
  }

  function openConfig(forceOpen) {
    if (state.disposed) return false;
    state.modalOpen = typeof forceOpen === 'boolean' ? forceOpen : !state.modalOpen;
    if (state.modalOpen) {
      ensureModalBuilt();
      void refreshUnlockStatus();
      void fetchCurrentContextOnce().then(() => renderUi());
    }
    renderUi();
    return state.modalOpen;
  }

  function renderUi() {
    if (state.disposed) return;
    const mountParent = typeof document !== 'undefined' ? (document.body || document.documentElement) : null;
    if (!state.modalOpen) {
      if (hostEl?.isConnected) {
        try { hostEl.remove(); } catch { }
      }
      return;
    }
    ensureModalBuilt();
    if (!hostEl || !shadow || !mountParent) return;
    if (!hostEl.isConnected) mountParent.appendChild(hostEl);

    const ctxLine = shadow.getElementById('ctx-line');
    const chkAuto = shadow.getElementById('chk-auto');
    const inpThr = shadow.getElementById('inp-threshold');
    const unlockBadge = shadow.getElementById('unlock-badge');
    const statusMsg = shadow.getElementById('status-msg');

    const thr = state.settings.autoCompactThreshold;
    const pct = state.ctx?.pct;
    const pctLabel = Number.isFinite(pct) ? `${Math.round(pct)}%` : '';

    if (ctxLine) {
      ctxLine.textContent = state.ctx?.actual != null && state.ctx?.budget
        ? `${fmtTokens(state.ctx.actual)} / ${fmtTokens(state.ctx.budget)} (${pctLabel})`
        : '无活跃会话数据';
    }
    if (chkAuto) chkAuto.checked = state.settings.autoCompactEnabled;
    if (inpThr && document.activeElement !== inpThr && shadow.activeElement !== inpThr) {
      inpThr.value = String(thr);
    }
    for (const btn of shadow.querySelectorAll('#presets button[data-p]')) {
      btn.classList.toggle('active', Number(btn.getAttribute('data-p')) === thr);
    }
    if (unlockBadge) {
      const st = state.unlockDesktopStatus?.status;
      if (st === 'patched_loaded') {
        unlockBadge.textContent = '已解锁 (生效中)';
        unlockBadge.style.color = '#34d399';
      } else if (st === 'patched_pending_restart' || st === 'patched_runtime_unconfirmed') {
        unlockBadge.textContent = '已解锁 (1M)';
        unlockBadge.style.color = '#34d399';
      } else if (st === 'not_patched') {
        unlockBadge.textContent = '未解锁 (256K 限制)';
        unlockBadge.style.color = '#f87171';
      } else {
        unlockBadge.textContent = state.unlockDesktopStatus?.statusText || '未知';
        unlockBadge.style.color = '#8e95a2';
      }
    }
    if (statusMsg) statusMsg.textContent = state.statusMsg || '';
  }

  const onKeyDown = (e) => {
    if (state.disposed) return;
    if (e.key === 'Escape' && state.modalOpen) {
      openConfig(false);
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && String(e.key || '').toLowerCase() === 'u') {
      e.preventDefault?.();
      openConfig();
    }
  };
  document.addEventListener?.('keydown', onKeyDown);

  if (globalThis.flashUnlockAPI?.getSettings) {
    void globalThis.flashUnlockAPI.getSettings().then((res) => {
      if (!state.disposed && res?.ok && res.settings) {
        state.settings = core.normalizeCompactSettings(res.settings);
        if (state.modalOpen) renderUi();
      }
    }).catch(() => { });
  }
  if (globalThis.flashUnlockAPI?.onSettingsChanged) {
    unsubSettings = globalThis.flashUnlockAPI.onSettingsChanged((next) => {
      if (!state.disposed && next) {
        state.settings = core.normalizeCompactSettings(next);
        if (state.modalOpen) renderUi();
      }
    });
  }
  if (globalThis.flashUnlockAPI?.onOpenConfig) {
    unsubOpenConfig = globalThis.flashUnlockAPI.onOpenConfig(() => openConfig(true));
  }

  function dispose() {
    if (state.disposed) return;
    state.disposed = true;
    while (syncTimers.length) clearTimeout(syncTimers.pop());
    document.removeEventListener?.('keydown', onKeyDown);
    try { unsubSettings?.(); } catch { }
    try { unsubOpenConfig?.(); } catch { }
    if (globalThis.__agFlashUnlockTransformSend === transformOutgoingSendRequest) {
      delete globalThis.__agFlashUnlockTransformSend;
    }
    if (globalThis.fetch === wrappedFetch && wrappedFetch?.__agFlashUnlockOrig) {
      globalThis.fetch = wrappedFetch.__agFlashUnlockOrig;
    }
    if (hookedLsClient) {
      if (hookedLsClient.__agFlashOrigMendel) {
        hookedLsClient.getMendelFlags = hookedLsClient.__agFlashOrigMendel;
        delete hookedLsClient.__agFlashOrigMendel;
      }
      if (hookedLsClient.__agFlashOrigUserStatus) {
        hookedLsClient.getUserStatus = hookedLsClient.__agFlashOrigUserStatus;
        delete hookedLsClient.__agFlashOrigUserStatus;
      }
      if (hookedLsClient.__agFlashOrigSend) {
        hookedLsClient.sendUserCascadeMessage = hookedLsClient.__agFlashOrigSend;
        delete hookedLsClient.__agFlashOrigSend;
      }
    }
    try { hostEl?.remove?.(); } catch { }
    if (globalThis.__AGFlashUnlock?.dispose === dispose) {
      delete globalThis.__AGFlashUnlock;
    }
  }

  globalThis.__AGFlashUnlock = {
    dispose,
    openConfig,
    getState: () => ({ ...state }),
    transformSend: transformOutgoingSendRequest,
    requestCompact: () => requestOfficialCompact()
  };
  return true;
})();
