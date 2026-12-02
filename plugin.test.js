'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const http = require('node:http');
const core = require('./core');
const mainMod = require('./main');
const installer = require('./installer');
const unlock = require('./unlock');
const { builtinAsar } = require('./asar-engine');
const { createSidecarHandler } = require('./sidecars/settings/main');

test('core: 默认自动压缩阈值为 60% 且范围校验 (20~99)', () => {
  const def = core.normalizeCompactSettings({});
  assert.equal(def.autoCompactEnabled, true);
  assert.equal(def.autoCompactThreshold, 60);

  assert.equal(core.validateCompactThreshold(60).ok, true);
  assert.equal(core.validateCompactThreshold(20).ok, true);
  assert.equal(core.validateCompactThreshold(99).ok, true);
  assert.equal(core.validateCompactThreshold(19).ok, false);
  assert.equal(core.validateCompactThreshold(100).ok, false);
  assert.equal(core.validateCompactThreshold(60.5).ok, false);
});

test('core: GetUserStatus (wire/redux/grpc-web) 与 GetMendelFlags 幂等注入 gemini-3.8-flash-tiered', () => {
  const usPayload = {
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: 'Gemini 4 Neon', modelId: 'gemini-4-neon', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M533' } }
        ],
        clientModelSorts: [
          { groups: [{ modelLabels: ['Gemini 4 Neon', 'Orchestrator (Carbon)'] }] }
        ]
      }
    }
  };
  const us1 = core.patchGetUserStatusJsonObject(usPayload);
  assert.equal(us1.changed, true);
  assert.equal(us1.data.userStatus.cascadeModelConfigData.clientModelConfigs.some(c => c.modelId === 'gemini-3.8-flash-tiered'), true);
  assert.equal(core.patchGetUserStatusJsonObject(us1.data).changed, false);

  const mfPayload = {
    experimentConfig: {
      experiments: [
        {
          keyString: 'orchestrator-model-roles',
          string: JSON.stringify({ orchestrators: ['gemini-4-neon'], executors: ['gemini-4-hydrogen'] })
        }
      ]
    }
  };
  const mf1 = core.patchGetMendelFlagsJsonObject(mfPayload);
  assert.equal(mf1.changed, true);
  const roles = JSON.parse(mf1.data.experimentConfig.experiments[0].string);
  assert.equal(roles.orchestrators.includes('gemini-3.8-flash-tiered'), true);
  assert.equal(roles.executors.includes('gemini-3.8-flash-tiered'), true);
  assert.equal(core.patchGetMendelFlagsJsonObject(mf1.data).changed, false);

  const body = Buffer.from(JSON.stringify(mfPayload), 'utf8');
  const frame = Buffer.alloc(5 + body.length);
  frame[0] = 0;
  frame.writeUInt32BE(body.length, 1);
  body.copy(frame, 5);
  const grpcPatched = core.patchGetMendelFlagsGrpcWebBytes(frame);
  assert.equal(grpcPatched.changed, true);
  assert.equal(core.patchGetMendelFlagsGrpcWebBytes(grpcPatched.bytes).changed, false);
});

test('core: summarizeGeneratorContext 正确计算 1M 上下文百分比', () => {
  const caps = core.extractModelCapabilitiesMap({
    response: {
      models: {
        'gemini-3.8-flash-tiered': { model: 'MODEL_PLACEHOLDER_M322', maxTokens: 1048576 }
      }
    }
  });
  const ctx = core.summarizeGeneratorContext([
    {
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M322',
        usage: { inputTokens: 100000, cacheReadTokens: 520000, outputTokens: 10000 }
      }
    }
  ], caps);
  assert.equal(ctx.actual, 630000);
  assert.equal(ctx.budget, 1048576);
  assert.ok(ctx.pct >= 60.0 && ctx.pct < 60.2);
});

test('main: settings.json 持久化默认 60% 并支持更新读取', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fu-settings-'));
  const prev = process.env.AGY_FLASH_UNLOCK_DIR;
  process.env.AGY_FLASH_UNLOCK_DIR = tmpDir;
  try {
    const def = mainMod.loadSettings();
    assert.deepEqual(def, { autoCompactEnabled: true, autoCompactThreshold: 60 });
    const saved = mainMod.saveSettings({ autoCompactThreshold: 72, autoCompactEnabled: false });
    assert.deepEqual(saved, { autoCompactEnabled: false, autoCompactThreshold: 72 });
    assert.deepEqual(mainMod.loadSettings(), { autoCompactEnabled: false, autoCompactThreshold: 72 });
  } finally {
    if (prev === undefined) delete process.env.AGY_FLASH_UNLOCK_DIR;
    else process.env.AGY_FLASH_UNLOCK_DIR = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('installer: utils.js 与 preload.js 注入与无损卸载幂等闭环', () => {
  const origUtils = [
    'async function loadHubWindowUrl(win, targetUrl, options) {',
    '    const x = 1;',
    '}',
    'function createWindow(url) {',
    '    const win = {};',
    '    void loadHubWindowUrl(win, url, { skipBootstrapMint: false });',
    '    return win;',
    '}',
    'const showOrCreateWindow = (port) => {',
    '    if (wins.length > 0) {',
    '        wins[0].show();',
    '        wins[0].focus();',
    '    } else if (port > 0) {',
    '        createWindow(`${constants_1.WINDOW_ORIGIN}:${port}/`);',
    '    }',
    '};'
  ].join('\n');
  const origPreload = '"use strict";\nconst electron_1 = require("electron");\n';

  const patchedUtils = installer.patchUtilsSource(origUtils);
  assert.match(patchedUtils, /flash-unlock-main/);
  assert.equal(installer.patchUtilsSource(patchedUtils), patchedUtils, 'utils 注入必须幂等');
  assert.equal(installer.unpatchUtilsSource(patchedUtils), origUtils, 'utils 卸载必须逐字节还原');

  const patchedPreload = installer.patchPreloadSource(origPreload);
  assert.match(patchedPreload, /exposeInMainWorld\('flashUnlockAPI'/);
  assert.match(patchedPreload, /__JETSKI_LS_CLIENT_DECORATOR__/);
  assert.doesNotThrow(() => new vm.Script(patchedPreload, { filename: 'preload.js' }));
  assert.equal(installer.patchPreloadSource(patchedPreload), patchedPreload, 'preload 注入必须幂等');
  assert.equal(installer.unpatchPreloadSource(patchedPreload), origPreload, 'preload 卸载必须逐字节还原');
});

test('main: ensureInjected 在窗口初始空 URL 时不触发 TDZ 异常并在就绪后成功注入', async () => {
  let curUrl = '';
  const executed = [];
  const fakeWin = {
    isDestroyed: () => false,
    webContents: {
      id: 1,
      isDestroyed: () => false,
      getURL: () => curUrl,
      executeJavaScript: async (code) => {
        executed.push(code);
        if (code.includes('Boolean(window.__AGFlashUnlock')) return false;
        return true;
      }
    }
  };
  const r1 = await mainMod.ensureInjected(fakeWin, { force: false });
  assert.equal(r1, false);
  curUrl = 'https://127.0.0.1:63626/';
  const r2 = await mainMod.ensureInjected(fakeWin, { force: true });
  assert.equal(r2, true);
  assert.equal(executed.length, 1);
});

test('core: CheckpointConfig 后台压缩阈值计算与 SendUserCascadeMessage 注入', () => {
  const details = core.extractModelCapDetails({
    response: {
      models: {
        'gemini-3.8-flash-tiered': { model: 'MODEL_PLACEHOLDER_M322', maxTokens: 1048576, maxOutputTokens: 65536 },
        'claude-opus-5-5-high': { model: 'MODEL_PLACEHOLDER_M402', maxTokens: 1000000, maxOutputTokens: 128000 }
      }
    }
  });
  const req60 = {
    cascadeId: '11111111-1111-4111-8111-111111111111',
    items: [{ chunk: { case: 'text', value: 'hello' } }],
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M322' } }
  };
  const r1 = core.applyCheckpointConfigToSendRequest(req60, { autoCompactEnabled: true, autoCompactThreshold: 60 }, details);
  assert.equal(r1.changed, true);
  assert.equal(r1.req.cascadeConfig.checkpointConfig.enabled, true);
  assert.equal(r1.req.cascadeConfig.checkpointConfig.maxTokenLimit, 629145);

  // 高阈值不得超过 maxTokens - maxOutputTokens（避免后端校验拒绝）
  const reqClaude95 = {
    cascadeId: '11111111-1111-4111-8111-111111111111',
    items: [{ chunk: { case: 'text', value: 'hello' } }],
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M402' } }
  };
  const r2 = core.applyCheckpointConfigToSendRequest(reqClaude95, { autoCompactEnabled: true, autoCompactThreshold: 95 }, details);
  assert.equal(r2.req.cascadeConfig.checkpointConfig.maxTokenLimit, 872000);

  // 关闭自动压缩时不注入 maxTokenLimit
  const rOff = core.applyCheckpointConfigToSendRequest(req60, { autoCompactEnabled: false, autoCompactThreshold: 60 }, details);
  assert.equal(rOff.changed, false);

  // /compact RPC 本身不覆盖 checkpointConfig
  const compactRpc = core.buildCompactSlashRpcRequest('11111111-1111-4111-8111-111111111111', req60.cascadeConfig);
  assert.equal(compactRpc.items[0].chunk.value.scopeItem.value.info.name, 'compact');
  assert.equal(compactRpc.items[0].chunk.value.scopeItem.value.info.type, 1);
  assert.equal(core.applyCheckpointConfigToSendRequest(compactRpc, { autoCompactEnabled: true, autoCompactThreshold: 60 }, details).changed, false);
});

test('renderer: 零后台轮询、原生 CheckpointConfig 注入、纯 RPC 立即压缩与无胶囊弹窗', async () => {
  const coreSrc = fs.readFileSync(path.join(__dirname, 'core.js'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(__dirname, 'renderer.js'), 'utf8');

  const mkEl = (id = '') => ({
    id,
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    textContent: '',
    style: {},
    children: [],
    isConnected: false,
    attributes: new Map(),
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    setAttribute(k, v) { this.attributes.set(k, String(v)); },
    getAttribute(k) { return this.attributes.get(k) || null; },
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    appendChild(ch) { this.children.push(ch); ch.isConnected = true; ch._parent = this; return ch; },
    remove() {
      this.isConnected = false;
      if (this._parent) this._parent.children = this._parent.children.filter(c => c !== this);
    },
    attachShadow() { return shadowRoot; }
  });

  const shadowEls = new Map([
    ['backdrop', mkEl('backdrop')],
    ['modal-card', mkEl('modal-card')],
    ['btn-close', mkEl('btn-close')],
    ['ctx-line', mkEl('ctx-line')],
    ['chk-auto', mkEl('chk-auto')],
    ['inp-threshold', mkEl('inp-threshold')],
    ['presets', mkEl('presets')],
    ['btn-unlock', mkEl('btn-unlock')],
    ['btn-compact', mkEl('btn-compact')],
    ['unlock-badge', mkEl('unlock-badge')],
    ['status-msg', mkEl('status-msg')]
  ]);
  const shadowRoot = {
    innerHTML: '',
    activeElement: null,
    getElementById: (id) => shadowEls.get(id) || null,
    querySelectorAll: () => []
  };
  const doc = {
    hidden: false,
    cookie: '',
    activeElement: null,
    body: mkEl('body'),
    createElement: () => mkEl(),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {}
  };

  const sentRpcRequests = [];
  let intervalCalls = 0;
  const mockLsClient = {
    sendUserCascadeMessage: async (req) => {
      sentRpcRequests.push(req);
      return {};
    }
  };

  const sandbox = {
    console, Date, Math, JSON, Set, Map, Array, Number, String, Boolean, Object, RegExp, Promise,
    TextDecoder, TextEncoder, Uint8Array, ArrayBuffer, setTimeout, clearTimeout,
    setInterval: () => { intervalCalls += 1; return intervalCalls; },
    clearInterval: () => {},
    window: { innerWidth: 1280 },
    document: doc,
    location: { pathname: '/c/11111111-1111-4111-8111-111111111111', search: '' },
    __APP_CONFIG__: { csrfToken: 'test-csrf' },
    __agFlashUnlockLsClient: mockLsClient,
    fetch: async (url) => {
      if (String(url).includes('GetAvailableModels')) {
        return {
          ok: true,
          json: async () => ({
            response: {
              models: { 'gemini-3.8-flash-tiered': { model: 'MODEL_PLACEHOLDER_M322', maxTokens: 1048576, maxOutputTokens: 65536 } }
            }
          })
        };
      }
      return { ok: true, json: async () => ({}) };
    },
    flashUnlockAPI: {
      getSettings: async () => ({ ok: true, settings: { autoCompactEnabled: true, autoCompactThreshold: 60 } }),
      saveSettings: async (p) => ({ ok: true, settings: core.normalizeCompactSettings(p) }),
      getUnlockStatus: async () => ({ ok: true, desktop: { status: 'patched_loaded' } })
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${coreSrc}\n${rendererSrc}`, sandbox);

  await new Promise(r => setTimeout(r, 80));
  assert.equal(intervalCalls, 0, '不应启动任何后台 setInterval 轮询');
  assert.equal(doc.body.children.length, 0, '默认无胶囊 UI，弹窗关闭时不挂载 DOM');
  assert.equal(sandbox.__AGFlashUnlock.openConfig(true), true);
  assert.equal(doc.body.children.length, 1, '调用 openConfig(true) 后直接弹出居中配置窗口');
  assert.equal(sandbox.__AGFlashUnlock.openConfig(false), false);
  assert.equal(doc.body.children.length, 0, '关闭配置弹窗后移除挂载节点');

  // 验证出站 SendUserCascadeMessage 自动注入原生 checkpointConfig.maxTokenLimit
  const transformed = sandbox.__AGFlashUnlock.transformSend({
    cascadeId: '11111111-1111-4111-8111-111111111111',
    items: [{ chunk: { case: 'text', value: 'hi' } }],
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M322' } }
  });
  assert.equal(transformed.cascadeConfig.checkpointConfig.enabled, true);
  assert.equal(transformed.cascadeConfig.checkpointConfig.maxTokenLimit, 629145);

  // 验证手动立即压缩走纯后台 RPC（复用缓存的 cascadeConfig）
  const compactOk = await sandbox.__AGFlashUnlock.requestCompact();
  assert.equal(compactOk, true);
  assert.equal(sentRpcRequests.length, 1);
  assert.equal(sentRpcRequests[0].cascadeId, '11111111-1111-4111-8111-111111111111');
  assert.equal(sentRpcRequests[0].items[0].chunk.value.scopeItem.value.info.name, 'compact');
  sandbox.__AGFlashUnlock.dispose();
});

test('unlock: validateContextLimit 拒绝非法范围并保留 1M 合法工程边界', () => {
  assert.equal(unlock.validateContextLimit(1048576).ok, true);
  assert.equal(unlock.validateContextLimit(1000000).ok, true);
  assert.equal(unlock.validateContextLimit(100).ok, false);
});

test('installer: 真实 ASAR 打包 -> 安装 -> 状态检测 -> 卸载闭环', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fu-e2e-asar-'));
  const srcDir = path.join(tmpDir, 'src');
  const distDir = path.join(srcDir, 'dist');
  const asarPath = path.join(tmpDir, 'app.asar');
  fs.mkdirSync(distDir, { recursive: true });

  const origUtils = [
    'async function loadHubWindowUrl(win, targetUrl, options) {',
    '    return targetUrl;',
    '}',
    'function createWindow(url) {',
    '    const win = {};',
    '    void loadHubWindowUrl(win, url, { skipBootstrapMint: false });',
    '    return win;',
    '}',
    'const showOrCreateWindow = (port) => {',
    '    if (wins.length > 0) {',
    '        wins[0].focus();',
    '    } else if (port > 0) {',
    '        createWindow(`${constants_1.WINDOW_ORIGIN}:${port}/`);',
    '    }',
    '};'
  ].join('\n');
  const origPreload = '"use strict";\nconst electron_1 = require("electron");\n';

  fs.writeFileSync(path.join(distDir, 'utils.js'), origUtils, 'utf8');
  fs.writeFileSync(path.join(distDir, 'preload.js'), origPreload, 'utf8');
  await builtinAsar.createPackage(srcDir, asarPath);

  try {
    assert.equal(installer.readAsarStatus(asarPath).patched, false);

    const inst = await installer.installToAsar({ asarPath });
    assert.equal(inst.ok, true);
    assert.equal(installer.readAsarStatus(asarPath).patched, true);
    assert.ok(builtinAsar.extractFile(asarPath, 'dist/flash-unlock-core.js').length > 0);
    assert.ok(builtinAsar.extractFile(asarPath, 'dist/flash-unlock-renderer.js').length > 0);
    assert.ok(builtinAsar.extractFile(asarPath, 'dist/flash-unlock-main.js').length > 0);

    const uninst = await installer.uninstallFromAsar({ asarPath });
    assert.equal(uninst.ok, true);
    assert.equal(installer.readAsarStatus(asarPath).patched, false);
    assert.equal(builtinAsar.extractFile(asarPath, 'dist/utils.js').toString('utf8'), origUtils);
    assert.equal(builtinAsar.extractFile(asarPath, 'dist/preload.js').toString('utf8'), origPreload);
    assert.throws(() => builtinAsar.extractFile(asarPath, 'dist/flash-unlock-core.js'), /File not found in ASAR/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('installer: Gemini 插件目录与 config.json 注册与卸载闭环', () => {
  const tmpGemini = fs.mkdtempSync(path.join(os.tmpdir(), 'fu-gemini-'));
  try {
    const pre = installer.readGeminiPluginStatus({ geminiDir: tmpGemini });
    assert.equal(pre.installed, false);
    assert.equal(pre.enabled, false);

    const ins = installer.installGeminiPlugin({ geminiDir: tmpGemini });
    assert.equal(ins.ok, true);
    const mid = installer.readGeminiPluginStatus({ geminiDir: tmpGemini });
    assert.equal(mid.installed, true);
    assert.equal(mid.enabled, true);
    assert.equal(fs.existsSync(path.join(ins.pluginDir, 'plugin.json')), true);
    assert.equal(fs.existsSync(path.join(ins.pluginDir, 'assets/logo.svg')), true);
    assert.equal(fs.existsSync(path.join(ins.pluginDir, 'sidecars/settings/sidecar.json')), true);
    assert.equal(fs.existsSync(path.join(ins.pluginDir, 'sidecars/settings/main.js')), true);

    installer.uninstallGeminiPlugin({ geminiDir: tmpGemini });
    const post = installer.readGeminiPluginStatus({ geminiDir: tmpGemini });
    assert.equal(post.installed, false);
    assert.equal(post.enabled, false);
  } finally {
    fs.rmSync(tmpGemini, { recursive: true, force: true });
  }
});

test('sidecar: HTTP API 鉴权与阈值配置读写 (默认 60%)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fu-sidecar-'));
  const prev = process.env.AGY_FLASH_UNLOCK_DIR;
  process.env.AGY_FLASH_UNLOCK_DIR = tmpDir;
  const server = http.createServer(createSidecarHandler({ token: 'secret-tok' }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    const unauth = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(unauth.status, 401);

    const stRes = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { 'x-sidecar-token': 'secret-tok' }
    });
    assert.equal(stRes.status, 200);
    const stJson = await stRes.json();
    assert.equal(stJson.settings.autoCompactThreshold, 60);

    const saveRes = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: 'POST',
      headers: { 'x-sidecar-token': 'secret-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ autoCompactThreshold: 75, autoCompactEnabled: true })
    });
    assert.equal(saveRes.status, 200);
    const saveJson = await saveRes.json();
    assert.equal(saveJson.settings.autoCompactThreshold, 75);
    assert.equal(mainMod.loadSettings().autoCompactThreshold, 75);
  } finally {
    await new Promise((r) => server.close(r));
    if (prev === undefined) delete process.env.AGY_FLASH_UNLOCK_DIR;
    else process.env.AGY_FLASH_UNLOCK_DIR = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
