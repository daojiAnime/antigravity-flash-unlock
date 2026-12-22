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

test('macos-binary-utils + unlock [S4]: arm64 重签使用 16KB 页大小，且 4KB 旧签名幂等自动修复', () => {
  const macUtils = require('./macos-binary-utils');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fu-macho-'));
  try {
    const makeMachO = (cputype) => {
      const buf = Buffer.alloc(0x200);
      buf.writeUInt32LE(0xfeedfacf, 0);
      buf.writeUInt32LE(cputype, 4);
      buf.writeUInt32LE(2, 16); // ncmds: __TEXT + __LINKEDIT
      buf.writeUInt32LE(144, 20); // sizeofcmds
      buf.writeUInt32LE(0x19, 32); // LC_SEGMENT_64(__TEXT)
      buf.writeUInt32LE(72, 36);
      buf.write('__TEXT', 40, 'ascii');
      buf.writeBigUInt64LE(0x100000000n, 56);
      buf.writeBigUInt64LE(0x200n, 64);
      buf.writeBigUInt64LE(0n, 72);
      buf.writeBigUInt64LE(0x200n, 80);
      buf.writeUInt32LE(0x19, 104); // LC_SEGMENT_64(__LINKEDIT)
      buf.writeUInt32LE(72, 108);
      buf.write('__LINKEDIT', 112, 'ascii');
      buf.writeBigUInt64LE(0x100000200n, 128);
      buf.writeBigUInt64LE(0n, 136);
      buf.writeBigUInt64LE(0x200n, 144);
      buf.writeBigUInt64LE(0n, 152);
      return buf;
    };
    const arm64Path = path.join(tmpDir, 'bin_arm64');
    const x64Path = path.join(tmpDir, 'bin_x64');
    fs.writeFileSync(arm64Path, makeMachO(macUtils.CPU_TYPE_ARM64));
    fs.writeFileSync(x64Path, makeMachO(macUtils.CPU_TYPE_X86_64));

    const signCalls = [];
    let reportedPageSize = 4096;
    const mockCodesign = (_bin, args) => {
      if (args[0] === '-dv') return `CodeDirectory v=20400\nPage size=${reportedPageSize}\n`;
      if (args.includes('--sign')) signCalls.push(args);
      return '';
    };

    // 1. arm64 重签携带 --pagesize 16384，x64 不携带
    const rArm = macUtils.resignMachOFileSync(arm64Path, null, { _execFileSync: mockCodesign });
    assert.equal(rArm.pagesize, 16384);
    assert.equal(signCalls[0][signCalls[0].indexOf('--pagesize') + 1], '16384');

    signCalls.length = 0;
    const rX64 = macUtils.resignMachOFileSync(x64Path, null, { _execFileSync: mockCodesign });
    assert.equal(rX64.pagesize, null);
    assert.ok(!signCalls[0].includes('--pagesize'));

    // 2. 已补丁 arm64 若旧签名为 4KB，幂等分支自动触发 16KB 原子修复（仅 darwin 生效）
    if (process.platform === 'darwin') {
      signCalls.length = 0;
      const baseRes = { ok: true, alreadyPatched: true, message: '已是动态模式。' };
      const analysis = { status: 'patched_runtime_unconfirmed', arch: 'arm64', targetPath: arm64Path };

      reportedPageSize = 4096;
      const repaired = unlock.maybeRepairArm64PageSizeSync(
        { mode: 'dynamic' },
        analysis,
        baseRes,
        { _execFileSync: mockCodesign }
      );
      assert.equal(repaired.resigned, true);
      assert.equal(repaired.signResult.pagesize, 16384);
      assert.equal(signCalls.length, 1);

      // 已是 16KB 签名或切回 default 模式时，不应重复重签
      signCalls.length = 0;
      reportedPageSize = 16384;
      const skipped16k = unlock.maybeRepairArm64PageSizeSync(
        { mode: 'dynamic' },
        analysis,
        baseRes,
        { _execFileSync: mockCodesign }
      );
      assert.equal(skipped16k, baseRes);
      assert.equal(signCalls.length, 0);

      reportedPageSize = 4096;
      const skippedDefault = unlock.maybeRepairArm64PageSizeSync(
        { mode: 'default' },
        analysis,
        baseRes,
        { _execFileSync: mockCodesign }
      );
      assert.equal(skippedDefault, baseRes);
      assert.equal(signCalls.length, 0);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('agy-flash-patch.py [S1]: encode_veneer 生成符合 ARMv8 ISA 真值的 ADRP+ADD+BR 并拒绝超 ±4GB 偏移', () => {
  const { execFileSync } = require('child_process');
  const scriptPath = path.join(__dirname, 'agy-flash-patch.py');
  const pyCode = `
import importlib.util, struct, sys

spec = importlib.util.spec_from_file_location("agy_flash_patch", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)

# 独立真值（已由 Apple otool -tVj 反汇编核验）
# 正向 >128MB: 0x100001174 -> 0x10b07c4c0 (+0xb07b000 页 + 0x4c0)
fwd = struct.unpack("<III", mod.encode_veneer(0x100001174, 0x10b07c4c0))
assert fwd == (0xF00583D0, 0x91130210, 0xD61F0200), f"fwd={tuple(hex(w) for w in fwd)}"

# 反向 >128MB: 0x180001000 -> 0x100001234 (-0x80000000 页 + 0x234)
bwd = struct.unpack("<III", mod.encode_veneer(0x180001000, 0x100001234))
assert bwd == (0x90C00010, 0x9108D210, 0xD61F0200), f"bwd={tuple(hex(w) for w in bwd)}"

# 超过 ±4GB 必须报错
for src, dst in [(0x100000000, 0x200001000), (0x200001000, 0x100000000)]:
    try:
        mod.encode_veneer(src, dst)
        raise AssertionError(f"expected PatchError for {src:#x} -> {dst:#x}")
    except mod.PatchError:
        pass
print("OK")
`;
  const out = execFileSync('python3', ['-B', '-c', pyCode, scriptPath], { encoding: 'utf8' });
  assert.equal(out.trim(), 'OK');
});

test('agy-flash-patch.py [S2]: patch_binary 端到端覆盖 >128MB veneer/直跳、幂等、header 16B 预留与函数尾 RET 兜底', () => {
  const { execFileSync } = require('child_process');
  const scriptPath = path.join(__dirname, 'agy-flash-patch.py');
  const pyCode = `
import importlib.util, json, struct, sys

spec = importlib.util.spec_from_file_location("agy_flash_patch", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)

def build_synthetic_macho(*, header_gap: int, has_cs: bool, add_ret_pad_funcs: bool = False) -> tuple[bytes, int, int]:
    # 构造 128.1MB __TEXT 段，使低地址 hook (>128MB) 必走 veneer，高地址 hook (<128MB) 走直跳
    seg_size = 0x8020000
    tail_pad = 0x1000
    last_sect_end = seg_size - tail_pad
    buf = bytearray(seg_size)

    ncmds = 2 if has_cs else 1
    lc_text_size = 72 + 80 * 2
    sizeofcmds = lc_text_size + (16 if has_cs else 0)
    hdr_end = 32 + sizeofcmds
    text_off = hdr_end + header_gap
    text_size = 0x01000000  # 16MB __text

    # mach_header_64
    struct.pack_into("<IIIIIIII", buf, 0, 0xFEEDFACF, 0x0100000C, 0, 2, ncmds, sizeofcmds, 0, 0)
    # LC_SEGMENT_64(__TEXT)
    off = 32
    struct.pack_into("<II", buf, off, 0x19, lc_text_size)
    buf[off + 8:off + 14] = b"__TEXT"
    struct.pack_into("<QQQQIIII", buf, off + 24, 0x100000000, seg_size, 0, seg_size, 5, 5, 2, 0)
    # Section 1: __text
    s1 = off + 72
    buf[s1:s1 + 6] = b"__text"
    struct.pack_into("<QQI", buf, s1 + 32, 0x100000000 + text_off, text_size, text_off)
    # Section 2: __lrodata_gopcln (紧跟 __text 一直占到 seg_size - tail_pad)
    s2 = s1 + 80
    ro_off = text_off + text_size
    ro_size = last_sect_end - ro_off
    buf[s2:s2 + 16] = b"__lrodata_gopcln"
    struct.pack_into("<QQI", buf, s2 + 32, 0x100000000 + ro_off, ro_size, ro_off)
    if has_cs:
        cs_off = off + lc_text_size
        struct.pack_into("<IIII", buf, cs_off, 0x1D, 16, 0, 0)

    # 3 个目标函数指令 + 2 个候选 padding 函数（测试函数尾 RET 兜底）
    f_fetch_e = 0x000100   # va ~ 0x1000002xx -> 到 cave 0x10801f040 超 128MB
    f_disp_e  = 0x000200   # va ~ 0x1000003xx -> 超 128MB
    f_nonterm = 0x000300   # 结尾为非终结指令 + 12B 零（必须跳过）
    f_retpad1 = 0x000400   # 结尾为 RET + 12B 零（可分配）
    f_retpad2 = 0x000500   # 结尾为 RET + 12B 零（可分配）
    f_orch_e  = 0x00800000 # va ~ 0x100800xxx -> 到 cave 0x10801f040 约 120MB (<128MB, 直跳)

    struct.pack_into("<IIII", buf, text_off + f_fetch_e, mod.ENC_MOV_X1_XZR, 0xAA1F03E2, 0xF85F83FD, 0xAA1F03E3)
    struct.pack_into("<IIII", buf, text_off + f_disp_e, 0xB4000062, mod.enc_ldp(3, 4, 2, 0x8), 0x14000003, 0xAA1F03E3)
    struct.pack_into("<III", buf, text_off + f_orch_e, mod.ENC_ORR_X6_XZR_1, 0xAA0603E7, 0x94000010)
    if add_ret_pad_funcs:
        struct.pack_into("<I", buf, text_off + f_nonterm, 0x91000000)  # add x0, x0, #0
        struct.pack_into("<I", buf, text_off + f_retpad1, mod.ENC_RET)
        struct.pack_into("<I", buf, text_off + f_retpad2, mod.ENC_RET)

    # 最小合法 Go pclntab（nfunc=1008，紧放于 ro_off 头部便于毫秒级定位）
    nfunc = 1008
    names = [
        mod.SYM_FETCH, mod.SYM_TO_CONFIG, "dummy.nonterm", "dummy.ret1", "dummy.ret2", "dummy.after", mod.SYM_ORCH_ROLES,
    ]
    func_entries = [
        (f_fetch_e, 0x10), (f_disp_e, 0x10), (f_nonterm, 0x10), (f_retpad1, 0x10), (f_retpad2, 0x10),
        (f_retpad2 + 0x10, 0x10), (f_orch_e, 0x40),
    ]
    # 在相邻函数边界间不留假空洞：用非终结指令占位 f_fetch_e / f_disp_e 末尾
    struct.pack_into("<I", buf, text_off + f_disp_e - 4, 0x91000000)
    struct.pack_into("<I", buf, text_off + f_nonterm - 4, 0x91000000)
    struct.pack_into("<I", buf, text_off + f_retpad1 - 4, 0x91000000)
    struct.pack_into("<I", buf, text_off + f_retpad2 - 4, 0x91000000)
    if add_ret_pad_funcs:
        # 仅给 dummy.ret1 (0x400..0x410) 与 dummy.ret2 (0x500..0x510) 保留 RET + 12B 零填充
        func_entries[2] = (f_nonterm, 0x10)
        func_entries[3] = (f_retpad1, 0x10)
        func_entries[4] = (f_retpad2, 0x10)
        names.insert(4, "dummy.gap1")
        func_entries.insert(4, (f_retpad1 + 0x10, 0x10))
        struct.pack_into("<I", buf, text_off + f_retpad1 + 0x10, 0x91000000)
        struct.pack_into("<I", buf, text_off + f_retpad2 + 0x10, 0x91000000)
        struct.pack_into("<I", buf, text_off + f_orch_e - 4, 0x91000000)
    while len(func_entries) < nfunc:
        idx = len(func_entries)
        func_entries.append((f_orch_e + 0x100 + idx * 0x10, 0x10))
        names.append(f"dummy.f{idx}")

    name_blob = bytearray()
    name_offs = []
    for n in names:
        name_offs.append(len(name_blob))
        name_blob += n.encode("ascii") + b"\\x00"

    pcln_base = ro_off + 0x100
    fnstart_rel = 0x80
    pcln_rel = (fnstart_rel + len(name_blob) + 0x1F) & ~0x1F
    struct.pack_into("<IBBBB", buf, pcln_base, mod.PCLNTAB_MAGIC, 0, 0, 4, 8)
    struct.pack_into("<Q", buf, pcln_base + 8, nfunc)
    struct.pack_into("<Q", buf, pcln_base + 32, fnstart_rel)
    struct.pack_into("<Q", buf, pcln_base + 64, pcln_rel)
    buf[pcln_base + fnstart_rel:pcln_base + fnstart_rel + len(name_blob)] = name_blob

    ftab_off = pcln_base + pcln_rel
    finfo_base_rel = (nfunc + 1) * 8
    for i, (eoff, _sz) in enumerate(func_entries):
        finfo_rel = finfo_base_rel + i * 8
        struct.pack_into("<II", buf, ftab_off + i * 8, eoff, finfo_rel)
        struct.pack_into("<Ii", buf, ftab_off + finfo_rel, eoff, name_offs[i])
    last_e, last_sz = func_entries[-1]
    struct.pack_into("<II", buf, ftab_off + nfunc * 8, last_e + last_sz, 0)

    # 嵌入与真实二进制同形态的 pretty-printed orchestrator-model-roles JSON（压缩空白后足够塞入两个模型名）
    inner = json.dumps({"orchestrators": ["gemini-3.5-pro", "claude-4"], "executors": ["gemini-3.5-pro", "claude-4"]}, indent=8)
    outer = json.dumps(inner).encode("ascii")
    roles_payload = b'"orchestrator-model-roles": ' + outer
    roles_pos = ro_off + 0x20000
    buf[roles_pos:roles_pos + len(roles_payload)] = roles_payload
    return bytes(buf), hdr_end, text_off

# 场景 1 + 2: 无 LC_CODE_SIGNATURE + 40B header 间隙 -> 2 个超距 hook 用 veneer 且不碰 [hdr_end, hdr_end+16)，1 个近距直跳，二次运行幂等
raw1, hdr_end1, _ = build_synthetic_macho(header_gap=40, has_cs=False)
res1 = mod.patch_binary(raw1)
assert not res1.unchanged and not res1.patched and res1.is_fresh
by_name = {h.name: h for h in res1.hooks}
assert by_name["fetchAvailable"].mode == "veneer"
assert by_name["modelDetailsToCfg"].mode == "veneer"
assert by_name["parseOrchRoles"].mode == "direct"
# header 末尾 16B 必须保持全零（为 codesign 追加 LC_CODE_SIGNATURE 预留）
assert res1.buf[hdr_end1:hdr_end1 + 16] == b"\\x00" * 16
# 二次调用必须完全幂等
res2 = mod.patch_binary(res1.buf)
assert res2.unchanged and res2.patched and not res2.is_fresh
assert res2.buf == res1.buf
assert [h.tramp_va for h in res2.hooks] == [h.tramp_va for h in res1.hooks]

# 场景 3: 0B header 间隙 -> 兜底使用 pclntab 函数尾 RET 后 12B 零填充，并跳过非终结指令后的零区
raw3, _, text_off3 = build_synthetic_macho(header_gap=0, has_cs=True, add_ret_pad_funcs=True)
res3 = mod.patch_binary(raw3)
tramp_offs = sorted(h.tramp_off for h in res3.hooks if h.mode == "veneer")
assert tramp_offs == [text_off3 + 0x404, text_off3 + 0x504], f"got {[hex(x) for x in tramp_offs]}"
assert res3.buf[text_off3 + 0x304:text_off3 + 0x310] == b"\\x00" * 12  # 非终结指令后零区未被触碰
print("OK")
`;
  const out = execFileSync('python3', ['-B', '-c', pyCode, scriptPath], { encoding: 'utf8' });
  assert.equal(out.trim(), 'OK');
});

test('agy-flash-patch.py [S3]: CLI --locate --json 契约与 --restore 原子还原且无临时文件残留', () => {
  const { execFileSync } = require('child_process');
  const scriptPath = path.join(__dirname, 'agy-flash-patch.py');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fu-agy-cli-'));
  try {
    const binPath = path.join(tmpDir, 'agy_mini');
    const mkCode = `
import json, struct, sys
seg_size, tail_pad = 0x20000, 0x1000
buf = bytearray(seg_size)
lc_text_size = 72 + 80 * 2
sizeofcmds = lc_text_size + 16
text_off, text_size = 0x200, 0x4000
ro_off, ro_size = text_off + text_size, (seg_size - tail_pad) - (text_off + text_size)
struct.pack_into("<IIIIIIII", buf, 0, 0xFEEDFACF, 0x0100000C, 0, 2, 2, sizeofcmds, 0, 0)
off = 32
struct.pack_into("<II", buf, off, 0x19, lc_text_size)
buf[off + 8:off + 14] = b"__TEXT"
struct.pack_into("<QQQQIIII", buf, off + 24, 0x100000000, seg_size, 0, seg_size, 5, 5, 2, 0)
s1, s2 = off + 72, off + 72 + 80
buf[s1:s1 + 6] = b"__text"
struct.pack_into("<QQI", buf, s1 + 32, 0x100000000 + text_off, text_size, text_off)
buf[s2:s2 + 16] = b"__lrodata_gopcln"
struct.pack_into("<QQI", buf, s2 + 32, 0x100000000 + ro_off, ro_size, ro_off)
struct.pack_into("<IIII", buf, off + lc_text_size, 0x1D, 16, 0, 0)

struct.pack_into("<III", buf, text_off + 0x100, 0xAA1F03E1, 0xAA1F03E2, 0xF85F83FD)
struct.pack_into("<III", buf, text_off + 0x200, 0xB4000062, 0xA9409043, 0x14000003)
struct.pack_into("<III", buf, text_off + 0x300, 0xB24003E6, 0xAA0603E7, 0x94000010)

nfunc = 1004
names = [
    "codeassistclient.(*CodeAssistClient).fetchAvailableModels",
    "codeassistclient.modelDetailsToClientModelConfig",
    "store.parseOrchestratorRoles",
] + [f"f.{i}" for i in range(nfunc - 3)]
entries = [0x100, 0x200, 0x300] + [0x400 + i * 8 for i in range(nfunc - 3)]
name_blob, name_offs = bytearray(), []
for n in names:
    name_offs.append(len(name_blob))
    name_blob += n.encode("ascii") + b"\\x00"
pcln_base = ro_off + 0x100
fnstart_rel = 0x80
pcln_rel = (fnstart_rel + len(name_blob) + 0x1F) & ~0x1F
struct.pack_into("<IBBBB", buf, pcln_base, 0xFFFFFFF1, 0, 0, 4, 8)
struct.pack_into("<Q", buf, pcln_base + 8, nfunc)
struct.pack_into("<Q", buf, pcln_base + 32, fnstart_rel)
struct.pack_into("<Q", buf, pcln_base + 64, pcln_rel)
buf[pcln_base + fnstart_rel:pcln_base + fnstart_rel + len(name_blob)] = name_blob
ftab = pcln_base + pcln_rel
finfo_base = (nfunc + 1) * 8
for i, e in enumerate(entries):
    finfo = finfo_base + i * 8
    struct.pack_into("<II", buf, ftab + i * 8, e, finfo)
    struct.pack_into("<Ii", buf, ftab + finfo, e, name_offs[i])
struct.pack_into("<II", buf, ftab + nfunc * 8, entries[-1] + 8, 0)

inner = json.dumps({"orchestrators": ["gemini-3.5-pro", "claude-4"], "executors": ["gemini-3.5-pro", "claude-4"]}, indent=8)
payload = b'"orchestrator-model-roles": ' + json.dumps(inner).encode("ascii")
buf[ro_off + 0x10000:ro_off + 0x10000 + len(payload)] = payload
open(sys.argv[1], "wb").write(buf)
`;
    execFileSync('python3', ['-B', '-c', mkCode, binPath], { encoding: 'utf8' });

    const locateOut = execFileSync('python3', ['-B', scriptPath, '--binary', binPath, '--locate', '--json'], { encoding: 'utf8' });
    const summary = JSON.parse(locateOut);
    assert.equal(summary.patched, false);
    assert.equal(summary.hooks.length, 3);
    assert.ok(summary.hooks.every((h) => h.mode === 'direct'));
    assert.equal(summary.orchestratorRoles.willChange, true);

    assert.throws(
      () => execFileSync('python3', ['-B', scriptPath, '--binary', binPath, '--restore'], { stdio: 'pipe' }),
      /Backup not found/
    );

    const origBytes = fs.readFileSync(binPath);
    fs.writeFileSync(`${binPath}.flash-bak`, origBytes);
    fs.writeFileSync(binPath, Buffer.from('corrupted-placeholder'));
    execFileSync('python3', ['-B', scriptPath, '--binary', binPath, '--restore'], { encoding: 'utf8' });
    assert.equal(Buffer.compare(fs.readFileSync(binPath), origBytes), 0);
    assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.includes('.restoring')), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('agy-flash-patch.py [S4]: 适配 agy 1.5.32 fetchAvailableModelsEntry + entry_store 变体且重复打补丁幂等', () => {
  const { execFileSync } = require('child_process');
  const scriptPath = path.join(__dirname, 'agy-flash-patch.py');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fu-agy-cli-s4-'));
  try {
    const binPath = path.join(tmpDir, 'agy_mini_entry');
    const mkCode = `
import json, struct, sys
seg_size, tail_pad = 0x20000, 0x1000
buf = bytearray(seg_size)
lc_text_size = 72 + 80 * 2
sizeofcmds = lc_text_size + 16
text_off, text_size = 0x200, 0x4000
ro_off, ro_size = text_off + text_size, (seg_size - tail_pad) - (text_off + text_size)
struct.pack_into("<IIIIIIII", buf, 0, 0xFEEDFACF, 0x0100000C, 0, 2, 2, sizeofcmds, 0, 0)
off = 32
struct.pack_into("<II", buf, off, 0x19, lc_text_size)
buf[off + 8:off + 14] = b"__TEXT"
struct.pack_into("<QQQQIIII", buf, off + 24, 0x100000000, seg_size, 0, seg_size, 5, 5, 2, 0)
s1, s2 = off + 72, off + 72 + 80
buf[s1:s1 + 6] = b"__text"
struct.pack_into("<QQI", buf, s1 + 32, 0x100000000 + text_off, text_size, text_off)
buf[s2:s2 + 16] = b"__lrodata_gopcln"
struct.pack_into("<QQI", buf, s2 + 32, 0x100000000 + ro_off, ro_size, ro_off)
struct.pack_into("<IIII", buf, off + lc_text_size, 0x1D, 16, 0, 0)

# new fetch shape: cbz x1, +8 ; ret ; str x0, [sp, #0x60] ; ret
struct.pack_into("<IIII", buf, text_off + 0x100, 0xB4000041, 0xD65F03C0, 0xF90033E0, 0xD65F03C0)
struct.pack_into("<III", buf, text_off + 0x200, 0xB4000062, 0xA9409043, 0x14000003)
struct.pack_into("<III", buf, text_off + 0x300, 0xB24003E6, 0xAA0603E7, 0x94000010)

nfunc = 1004
names = [
    "google3/third_party/jetski/language_server/code_assist_client/codeassistclient.(*CodeAssistClient).fetchAvailableModelsEntry",
    "codeassistclient.modelDetailsToClientModelConfig",
    "store.parseOrchestratorRoles",
] + [f"f.{i}" for i in range(nfunc - 3)]
entries = [0x100, 0x200, 0x300] + [0x400 + i * 8 for i in range(nfunc - 3)]
name_blob, name_offs = bytearray(), []
for n in names:
    name_offs.append(len(name_blob))
    name_blob += n.encode("ascii") + b"\\x00"
pcln_base = ro_off + 0x100
fnstart_rel = 0x80
pcln_rel = (fnstart_rel + len(name_blob) + 0x1F) & ~0x1F
struct.pack_into("<IBBBB", buf, pcln_base, 0xFFFFFFF1, 0, 0, 4, 8)
struct.pack_into("<Q", buf, pcln_base + 8, nfunc)
struct.pack_into("<Q", buf, pcln_base + 32, fnstart_rel)
struct.pack_into("<Q", buf, pcln_base + 64, pcln_rel)
buf[pcln_base + fnstart_rel:pcln_base + fnstart_rel + len(name_blob)] = name_blob
ftab = pcln_base + pcln_rel
finfo_base = (nfunc + 1) * 8
for i, e in enumerate(entries):
    finfo = finfo_base + i * 8
    struct.pack_into("<II", buf, ftab + i * 8, e, finfo)
    struct.pack_into("<Ii", buf, ftab + finfo, e, name_offs[i])
struct.pack_into("<II", buf, ftab + nfunc * 8, entries[-1] + 8, 0)

inner = json.dumps({"orchestrators": ["gemini-3.5-pro", "claude-4"], "executors": ["gemini-3.5-pro", "claude-4"]}, indent=8)
payload = b'"orchestrator-model-roles": ' + json.dumps(inner).encode("ascii")
buf[ro_off + 0x10000:ro_off + 0x10000 + len(payload)] = payload
open(sys.argv[1], "wb").write(buf)
`;
    execFileSync('python3', ['-B', '-c', mkCode, binPath], { encoding: 'utf8' });

    const locateOut = execFileSync('python3', ['-B', scriptPath, '--binary', binPath, '--locate', '--json'], { encoding: 'utf8' });
    const summary = JSON.parse(locateOut);
    assert.equal(summary.patched, false);
    assert.equal(summary.hooks.length, 3);
    assert.equal(summary.hooks[0].name, 'fetchAvailable');
    assert.equal(summary.hooks[0].patched, false);

    const verifyCode = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("agy_flash_patch", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)
raw = open(sys.argv[2], "rb").read()
r1 = mod.patch_binary(raw)
assert not r1.unchanged and r1.is_fresh
assert r1.hooks[0].name == "fetchAvailable"
assert r1.hooks[0].site_off == 0x308, hex(r1.hooks[0].site_off)
r2 = mod.patch_binary(r1.buf)
assert r2.unchanged and r2.patched and not r2.is_fresh
assert r2.buf == r1.buf
print("OK")
`;
    const out = execFileSync('python3', ['-B', '-c', verifyCode, scriptPath, binPath], { encoding: 'utf8' });
    assert.equal(out.trim(), 'OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
