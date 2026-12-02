'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { builtinAsar, collectUnpackedPaths, findAsarPath } = require('./asar-engine');

const TAGS = {
  UTILS_START: '// --- Antigravity Flash Unlock utils Injection Start ---',
  UTILS_END: '// --- Antigravity Flash Unlock utils Injection End ---',
  PRELOAD_START: '// --- Antigravity Flash Unlock preload Injection Start ---',
  PRELOAD_END: '// --- Antigravity Flash Unlock preload Injection End ---'
};

const BUNDLED_ASAR_FILES = [
  ['core.js', 'dist/flash-unlock-core.js'],
  ['renderer.js', 'dist/flash-unlock-renderer.js'],
  ['main.js', 'dist/flash-unlock-main.js'],
  ['unlock.js', 'dist/flash-unlock-unlock.js'],
  ['macos-binary-utils.js', 'dist/macos-binary-utils.js']
];

function stripBetweenMarkers(content, startMarker, endMarker) {
  let out = String(content || '');
  const escapedStart = startMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedEnd = endMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`[ \\t]*${escapedStart}[\\s\\S]*?${escapedEnd}[ \\t]*\\r?\\n?`, 'g');
  out = out.replace(re, '');
  return out;
}

function buildColdStartMainWorldScript(baseDir = __dirname) {
  const coreSrc = fs.readFileSync(path.join(baseDir, 'core.js'), 'utf8');
  return `(function(){
try{
${coreSrc}
if(globalThis.__agFlashUnlockColdBoot)return;
globalThis.__agFlashUnlockColdBoot=true;
var coreRef=globalThis.__AGFlashUnlockCore;
if(!coreRef)return;
function wrapClient(client){
  if(!client||(typeof client!=="object"&&typeof client!=="function"))return client;
  if(typeof client.sendUserCascadeMessage==="function")globalThis.__agFlashUnlockLsClient=client;
  if(typeof client.getMendelFlags==="function"&&!client.__agFlashOrigMendel){
    var origM=client.getMendelFlags;
    client.__agFlashOrigMendel=origM;
    client.getMendelFlags=async function(){
      var res=await origM.apply(this,arguments);
      try{var p=coreRef.patchGetMendelFlagsJsonObject(res);if(p&&p.changed)return p.data;}catch{}
      return res;
    };
  }
  if(typeof client.getUserStatus==="function"&&!client.__agFlashOrigUserStatus){
    var origU=client.getUserStatus;
    client.__agFlashOrigUserStatus=origU;
    client.getUserStatus=async function(){
      var res=await origU.apply(this,arguments);
      try{var p=coreRef.patchGetUserStatusJsonObject(res);if(p&&p.changed)return p.data;}catch{}
      return res;
    };
  }
  if(typeof client.sendUserCascadeMessage==="function"&&!client.__agFlashOrigSend){
    var origS=client.sendUserCascadeMessage;
    client.__agFlashOrigSend=origS;
    client.sendUserCascadeMessage=function(req,opts){
      var nextReq=req;
      try{
        if(typeof globalThis.__agFlashUnlockTransformSend==="function"){
          nextReq=globalThis.__agFlashUnlockTransformSend(req)||req;
        }
      }catch{}
      return origS.call(this,nextReq,opts);
    };
  }
  return client;
}
var prevDec=typeof globalThis.__JETSKI_LS_CLIENT_DECORATOR__==="function"?globalThis.__JETSKI_LS_CLIENT_DECORATOR__:null;
globalThis.__JETSKI_LS_CLIENT_DECORATOR__=function(c){
  var t=c;
  if(prevDec){try{var o=prevDec(c);if(o)t=o;}catch{}}
  return wrapClient(t);
};
if(typeof globalThis.fetch==="function"&&!globalThis.fetch.__agFlashUnlockOrig){
  var origF=globalThis.fetch;
  var wf=async function(){
    var res=await origF.apply(this,arguments);
    try{
      var u=typeof arguments[0]==="string"?arguments[0]:(arguments[0]&&arguments[0].url||"");
      var isUS=/(?:^|\\/)GetUserStatus(?:$|[?#])/i.test(u);
      var isMF=!isUS&&/(?:^|\\/)GetMendelFlags(?:$|[?#])/i.test(u);
      if((isUS||isMF)&&res&&res.ok!==false&&typeof res.clone==="function"&&typeof Response==="function"){
        var ct=String(res.headers&&res.headers.get&&res.headers.get("content-type")||"").toLowerCase();
        if(ct.includes("application/grpc-web+json")){
          var ab=await res.clone().arrayBuffer();
          var p1=(isUS?coreRef.patchGetUserStatusGrpcWebBytes:coreRef.patchGetMendelFlagsGrpcWebBytes)(new Uint8Array(ab));
          if(p1&&p1.changed){var h1=new Headers(res.headers||undefined);try{h1.delete("content-length");}catch{}return new Response(p1.bytes,{status:res.status,statusText:res.statusText,headers:h1});}
        }else if(ct.includes("application/json")||ct.includes("application/connect+json")){
          var txt=await res.clone().text();
          var p2=(isUS?coreRef.patchGetUserStatusJsonObject:coreRef.patchGetMendelFlagsJsonObject)(JSON.parse(txt));
          if(p2&&p2.changed){var h2=new Headers(res.headers||undefined);try{h2.delete("content-length");}catch{}return new Response(JSON.stringify(p2.data),{status:res.status,statusText:res.statusText,headers:h2});}
        }
      }
    }catch{}
    return res;
  };
  wf.__agFlashUnlockOrig=origF;
  globalThis.fetch=wf;
}
}catch{}
})();`;
}

function generatePreloadCode(baseDir = __dirname) {
  const coldScriptLiteral = JSON.stringify(buildColdStartMainWorldScript(baseDir));
  return `${TAGS.PRELOAD_START}
try {
  const _fuElectron = typeof electron_1 !== 'undefined' ? electron_1 : require('electron');
  if (_fuElectron && _fuElectron.webFrame && typeof _fuElectron.webFrame.executeJavaScript === 'function') {
    const _fuColdP = _fuElectron.webFrame.executeJavaScript(${coldScriptLiteral}, false);
    if (_fuColdP && typeof _fuColdP.catch === 'function') _fuColdP.catch(function () {});
  }
  _fuElectron.contextBridge.exposeInMainWorld('flashUnlockAPI', {
    getSettings: () => _fuElectron.ipcRenderer.invoke('flash-unlock:get-settings'),
    saveSettings: (payload) => _fuElectron.ipcRenderer.invoke('flash-unlock:save-settings', payload),
    getUnlockStatus: () => _fuElectron.ipcRenderer.invoke('flash-unlock:unlock-status'),
    applyUnlock: (opts) => _fuElectron.ipcRenderer.invoke('flash-unlock:apply-unlock', opts),
    onSettingsChanged: (cb) => {
      if (typeof cb !== 'function') return () => {};
      const handler = (_e, next) => cb(next);
      _fuElectron.ipcRenderer.on('flash-unlock:settings-changed', handler);
      return () => _fuElectron.ipcRenderer.removeListener('flash-unlock:settings-changed', handler);
    },
    onOpenConfig: (cb) => {
      if (typeof cb !== 'function') return () => {};
      const handler = () => cb();
      _fuElectron.ipcRenderer.on('flash-unlock:open-config', handler);
      return () => _fuElectron.ipcRenderer.removeListener('flash-unlock:open-config', handler);
    }
  });
} catch {}
${TAGS.PRELOAD_END}
`;
}

function patchUtilsSource(rawContent) {
  let clean = stripBetweenMarkers(rawContent, TAGS.UTILS_START, TAGS.UTILS_END);
  clean = clean
    .replace(/\n[ \t]*try\s*\{\s*require\("\.\/flash-unlock-main"\)\.installFlashUnlock\(wins\[0\]\);[\s\S]*?\}\s*catch\s*\{\}/g, '')
    .replace(/\bconst _fuWin\s*=\s*createWindow\(`\$\{constants_1\.WINDOW_ORIGIN\}:\$\{port\}\/`\);\s*\n[ \t]*try\s*\{\s*require\("\.\/flash-unlock-main"\)\.installFlashUnlock\(_fuWin\);[\s\S]*?\}\s*catch\s*\{\}/g, 'createWindow(`${constants_1.WINDOW_ORIGIN}:${port}/`);');

  const hookBlock = `${TAGS.UTILS_START}\n    try { require("./flash-unlock-main").installFlashUnlock(win); } catch {}\n${TAGS.UTILS_END}\n`;
  let injected = false;
  const loadHubRegex = /([ \t]*(?:(?:await|void)\s+)?(?:[A-Za-z_$][\w$]*\.)*loadHubWindowUrl\s*\(\s*win\b[^;\r\n]*\)\s*;\s*\r?\n)/g;
  const hubMatches = clean.match(loadHubRegex) || [];
  if (hubMatches.length === 1) {
    clean = clean.replace(loadHubRegex, `${hookBlock}$1`);
    injected = true;
  } else {
    const loadUrlRegex = /([ \t]*(?:(?:await|void)\s+)?win\.loadURL\([^;\r\n]*\)\s*;\s*\r?\n)/g;
    const urlMatches = clean.match(loadUrlRegex) || [];
    if (urlMatches.length === 1) {
      clean = clean.replace(loadUrlRegex, `${hookBlock}$1`);
      injected = true;
    }
  }
  if (!injected) {
    throw new Error('未在 dist/utils.js 找到唯一的 createWindow 窗口加载锚点');
  }

  clean = clean.replace(
    /(\bwins\[0\]\.focus\(\);)/,
    `$1\n        try { require("./flash-unlock-main").installFlashUnlock(wins[0]); } catch {}`
  );
  clean = clean.replace(
    /(createWindow\(`\$\{constants_1\.WINDOW_ORIGIN\}:\$\{port\}\/`\);)/,
    `const _fuWin = $1\n        try { require("./flash-unlock-main").installFlashUnlock(_fuWin); } catch {}`
  );
  return clean;
}

function unpatchUtilsSource(rawContent) {
  let clean = stripBetweenMarkers(rawContent, TAGS.UTILS_START, TAGS.UTILS_END);
  clean = clean
    .replace(/\n[ \t]*try\s*\{\s*require\("\.\/flash-unlock-main"\)\.installFlashUnlock\(wins\[0\]\);[\s\S]*?\}\s*catch\s*\{\}/g, '')
    .replace(/const _fuWin\s*=\s*createWindow\(`\$\{constants_1\.WINDOW_ORIGIN\}:\$\{port\}\/`\);\s*\n[ \t]*try\s*\{\s*require\("\.\/flash-unlock-main"\)\.installFlashUnlock\(_fuWin\);[\s\S]*?\}\s*catch\s*\{\}/g, 'createWindow(`${constants_1.WINDOW_ORIGIN}:${port}/`);');
  return clean;
}

function patchPreloadSource(rawContent, baseDir = __dirname) {
  const clean = stripBetweenMarkers(rawContent, TAGS.PRELOAD_START, TAGS.PRELOAD_END).replace(/\s+$/, '');
  return `${clean}\n\n${generatePreloadCode(baseDir)}`;
}

function unpatchPreloadSource(rawContent) {
  return stripBetweenMarkers(rawContent, TAGS.PRELOAD_START, TAGS.PRELOAD_END).replace(/\s+$/, '') + '\n';
}

function readAsarStatus(customAsar = null) {
  const asarPath = customAsar ? path.resolve(customAsar) : findAsarPath();
  if (!asarPath || !fs.existsSync(asarPath)) {
    return { ok: false, error: '未找到 Antigravity app.asar', asarPath: asarPath || null };
  }
  const utilsBuf = builtinAsar.extractFile(asarPath, 'dist/utils.js');
  const preloadBuf = builtinAsar.extractFile(asarPath, 'dist/preload.js');
  const utilsStr = utilsBuf.toString('utf8');
  const preloadStr = preloadBuf.toString('utf8');
  const patched = utilsStr.includes(TAGS.UTILS_START) && preloadStr.includes(TAGS.PRELOAD_START);
  return { ok: true, asarPath, patched };
}

async function repackAsarWithChanges(asarPath, replacements = {}, deletions = []) {
  const tmpExtract = fs.mkdtempSync(path.join(os.tmpdir(), 'fu-asar-'));
  const tmpAsar = `${asarPath}.flash-tmp-${process.pid}`;
  try {
    const unpackedPaths = collectUnpackedPaths(builtinAsar, asarPath);
    builtinAsar.extractAll(asarPath, tmpExtract);
    for (const delRel of deletions) {
      const target = path.join(tmpExtract, delRel);
      if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    }
    for (const [rel, buf] of Object.entries(replacements)) {
      const target = path.join(tmpExtract, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf);
    }
    await builtinAsar.createPackageWithOptions(tmpExtract, tmpAsar, { unpackedPaths });
    fs.renameSync(tmpAsar, asarPath);
  } finally {
    fs.rmSync(tmpExtract, { recursive: true, force: true });
    fs.rmSync(tmpAsar, { force: true });
    fs.rmSync(`${tmpAsar}.unpacked`, { recursive: true, force: true });
  }
}

async function installToAsar(options = {}) {
  const asarPath = options.asarPath ? path.resolve(options.asarPath) : findAsarPath();
  if (!asarPath || !fs.existsSync(asarPath)) {
    throw new Error('未找到 Antigravity app.asar');
  }
  const baseDir = options.sourceDir || __dirname;
  const rawUtils = builtinAsar.extractFile(asarPath, 'dist/utils.js').toString('utf8');
  const rawPreload = builtinAsar.extractFile(asarPath, 'dist/preload.js').toString('utf8');

  const nextUtils = patchUtilsSource(rawUtils);
  const nextPreload = patchPreloadSource(rawPreload, baseDir);

  const replacements = {
    'dist/utils.js': Buffer.from(nextUtils, 'utf8'),
    'dist/preload.js': Buffer.from(nextPreload, 'utf8')
  };
  for (const [srcRel, asarRel] of BUNDLED_ASAR_FILES) {
    const srcPath = path.join(baseDir, srcRel);
    replacements[asarRel] = fs.readFileSync(srcPath);
  }

  await repackAsarWithChanges(asarPath, replacements, []);
  return { ok: true, asarPath, filesCount: Object.keys(replacements).length };
}

async function uninstallFromAsar(options = {}) {
  const asarPath = options.asarPath ? path.resolve(options.asarPath) : findAsarPath();
  if (!asarPath || !fs.existsSync(asarPath)) {
    throw new Error('未找到 Antigravity app.asar');
  }
  const rawUtils = builtinAsar.extractFile(asarPath, 'dist/utils.js').toString('utf8');
  const rawPreload = builtinAsar.extractFile(asarPath, 'dist/preload.js').toString('utf8');

  const nextUtils = unpatchUtilsSource(rawUtils);
  const nextPreload = unpatchPreloadSource(rawPreload);

  const deletions = BUNDLED_ASAR_FILES.map(([, asarRel]) => asarRel);
  await repackAsarWithChanges(asarPath, {
    'dist/utils.js': Buffer.from(nextUtils, 'utf8'),
    'dist/preload.js': Buffer.from(nextPreload, 'utf8')
  }, deletions);
  return { ok: true, asarPath };
}

const GEMINI_PLUGIN_ID = 'antigravity-flash-unlock';
const GEMINI_PLUGIN_FILES = [
  'plugin.json',
  'assets/logo.svg',
  'core.js',
  'main.js',
  'unlock.js',
  'macos-binary-utils.js',
  'sidecars/settings/sidecar.json',
  'sidecars/settings/main.js'
];

function resolveGeminiConfigPaths(options = {}) {
  const home = options.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const root = options.geminiDir ? path.resolve(options.geminiDir) : path.join(home, '.gemini');
  const configDir = path.join(root, 'config');
  return {
    root,
    configPath: path.join(configDir, 'config.json'),
    pluginDir: path.join(configDir, 'plugins', GEMINI_PLUGIN_ID)
  };
}

function readGeminiConfig(configPath) {
  if (!fs.existsSync(configPath)) return {};
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function installGeminiPlugin(options = {}) {
  const baseDir = options.sourceDir || __dirname;
  const { configPath, pluginDir } = resolveGeminiConfigPaths(options);
  const stageDir = `${pluginDir}.staging-${process.pid}-${Date.now()}`;
  try {
    for (const rel of GEMINI_PLUGIN_FILES) {
      const src = path.join(baseDir, rel);
      const dst = path.join(stageDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
    if (fs.existsSync(pluginDir)) {
      fs.rmSync(pluginDir, { recursive: true, force: true });
    }
    fs.mkdirSync(path.dirname(pluginDir), { recursive: true });
    fs.renameSync(stageDir, pluginDir);

    const cfg = readGeminiConfig(configPath);
    cfg.plugins = cfg.plugins && typeof cfg.plugins === 'object' ? cfg.plugins : {};
    cfg.plugins[GEMINI_PLUGIN_ID] = { ...(cfg.plugins[GEMINI_PLUGIN_ID] || {}), enabled: true };
    writeJsonAtomic(configPath, cfg);
    return { ok: true, pluginDir, configPath };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

function uninstallGeminiPlugin(options = {}) {
  const { configPath, pluginDir } = resolveGeminiConfigPaths(options);
  if (fs.existsSync(pluginDir)) {
    fs.rmSync(pluginDir, { recursive: true, force: true });
  }
  if (fs.existsSync(configPath)) {
    const cfg = readGeminiConfig(configPath);
    if (cfg.plugins && typeof cfg.plugins === 'object') {
      delete cfg.plugins[GEMINI_PLUGIN_ID];
    }
    if (cfg.sidecars && typeof cfg.sidecars === 'object') {
      for (const key of Object.keys(cfg.sidecars)) {
        if (key === GEMINI_PLUGIN_ID || key.startsWith(`${GEMINI_PLUGIN_ID}/`)) {
          delete cfg.sidecars[key];
        }
      }
    }
    writeJsonAtomic(configPath, cfg);
  }
  return { ok: true, pluginDir, configPath };
}

function readGeminiPluginStatus(options = {}) {
  const { configPath, pluginDir } = resolveGeminiConfigPaths(options);
  const manifestExists = fs.existsSync(path.join(pluginDir, 'plugin.json'));
  const sidecarExists = fs.existsSync(path.join(pluginDir, 'sidecars', 'settings', 'sidecar.json'));
  let enabled = false;
  try {
    const cfg = readGeminiConfig(configPath);
    enabled = cfg?.plugins?.[GEMINI_PLUGIN_ID]?.enabled === true;
  } catch { }
  return {
    installed: manifestExists && sidecarExists,
    enabled,
    pluginDir,
    configPath
  };
}

module.exports = {
  TAGS,
  BUNDLED_ASAR_FILES,
  GEMINI_PLUGIN_ID,
  GEMINI_PLUGIN_FILES,
  patchUtilsSource,
  unpatchUtilsSource,
  patchPreloadSource,
  unpatchPreloadSource,
  readAsarStatus,
  installToAsar,
  uninstallFromAsar,
  installGeminiPlugin,
  uninstallGeminiPlugin,
  readGeminiPluginStatus
};
