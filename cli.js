#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const core = require('./core');
const mainMod = require('./main');
const unlock = require('./unlock');
const installer = require('./installer');

function printUsage() {
  console.log(`antigravity-flash-unlock — Gemini 3.8 Flash + 上下文完全解锁 + 可配置自动压缩 (默认 60%)

用法:
  node cli.js install [--path <app.asar>] [--mode dynamic|fixed] [--limit <N>] [--no-cli]
      安装桌面端 ASAR 插件，并完全解锁 Desktop language_server (+ agy CLI) 上下文窗口
  node cli.js uninstall [--path <app.asar>] [--all]
      卸载桌面端 ASAR 插件；加 --all 时同步还原二进制上下文补丁
  node cli.js status [--path <app.asar>] [--json]
      查看 ASAR 插件状态、上下文解锁状态与自动压缩阈值配置
  node cli.js unlock [--cli] [--mode dynamic|fixed|default] [--limit <N>]
      单独调整上下文解锁模式 (默认 dynamic 动态完全解锁)
  node cli.js restore-unlock [--cli]
      从备份还原 language_server / agy CLI 二进制
  node cli.js compact [--threshold <20-99>] [--enable | --disable]
      配置或查看自动压缩阈值 (默认启用, 阈值 60%)
  node cli.js flash-cli
      对本地 agy CLI 应用 Gemini 3.8 Flash + Orchestrator 二进制补丁`);
}

function getArgVal(args, flag) {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return null;
}

function readCliFlashStatus(cliBin) {
  if (!cliBin) return null;
  const pyPatch = path.join(__dirname, 'agy-flash-patch.py');
  if (!fs.existsSync(pyPatch)) return null;
  try {
    const raw = execFileSync('python3', [pyPatch, '--binary', cliBin, '--locate', '--json'], {
      encoding: 'utf8',
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const parsed = JSON.parse(raw);
    return { ok: true, ...parsed };
  } catch (e) {
    const detail = String(e && e.stderr ? e.stderr : e && e.message ? e.message : '检查失败').trim();
    return { ok: false, error: detail.split(/\r?\n/)[0] || '检查失败' };
  }
}

async function run() {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'status';
  const customAsar = getArgVal(args, '--path');

  if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printUsage();
    return;
  }

  if (cmd === 'install') {
    const asarRes = await installer.installToAsar({ asarPath: customAsar });
    console.log(`✅ 桌面端 ASAR 注入成功: ${asarRes.asarPath}`);

    const gpRes = installer.installGeminiPlugin({});
    console.log(`✅ GUI 插件列表已注册: ${gpRes.pluginDir}`);

    const settings = mainMod.saveSettings({});
    console.log(`✅ 自动压缩配置就绪: ${settings.autoCompactEnabled ? '已启用' : '已关闭'} · 默认阈值 ${settings.autoCompactThreshold}% (${mainMod.getSettingsPath()})`);

    const mode = getArgVal(args, '--mode') || 'dynamic';
    const limitRaw = getArgVal(args, '--limit');
    const limitTokens = limitRaw ? Number(limitRaw) : undefined;
    const desktopBin = unlock.detectTargetBinary();
    if (desktopBin) {
      const dRes = unlock.applyUnlock({ targetPath: desktopBin, mode, limitTokens, syncConfigFiles: true });
      console.log(dRes.ok ? `✅ Desktop 上下文完全解锁: ${dRes.message}` : `⚠️ Desktop 上下文解锁跳过: ${dRes.error}`);
    } else {
      console.log('⚠️ 未检测到 Desktop language_server，跳过二进制解锁');
    }

    if (!args.includes('--no-cli')) {
      const cliBin = unlock.detectCliBinary();
      if (cliBin) {
        const cRes = unlock.applyUnlock({ targetPath: cliBin, mode, limitTokens, syncConfigFiles: true });
        console.log(cRes.ok ? `✅ CLI (agy) 上下文完全解锁: ${cRes.message}` : `⚠️ CLI 上下文解锁跳过: ${cRes.error}`);
        const pyPatch = path.join(__dirname, 'agy-flash-patch.py');
        if (fs.existsSync(pyPatch)) {
          try {
            execFileSync('python3', [pyPatch, '--binary', cliBin, '--in-place'], { stdio: 'inherit' });
          } catch (e) {
            console.warn(`⚠️ agy-flash-patch.py 执行提示: ${e.message}`);
          }
        }
      }
    }
    console.log('ℹ️ 请完全退出 (Cmd+Q) 并重启 Antigravity 桌面端，使 ASAR 与解锁后的 language_server 生效。');
    return;
  }

  if (cmd === 'uninstall') {
    const uRes = await installer.uninstallFromAsar({ asarPath: customAsar });
    console.log(`✅ 已从 app.asar 卸载插件: ${uRes.asarPath}`);
    const gpUn = installer.uninstallGeminiPlugin({});
    console.log(`✅ 已从 GUI 插件列表移除: ${gpUn.pluginDir}`);
    if (args.includes('--all')) {
      const desktopBin = unlock.detectTargetBinary();
      if (desktopBin) {
        const r1 = unlock.restoreUnlock({ targetPath: desktopBin, syncConfigFiles: true });
        console.log(r1.ok ? `✅ Desktop 二进制已还原: ${r1.message}` : `⚠️ Desktop 二进制还原: ${r1.error}`);
      }
      const cliBin = unlock.detectCliBinary();
      if (cliBin) {
        const r2 = unlock.restoreUnlock({ targetPath: cliBin, syncConfigFiles: true });
        console.log(r2.ok ? `✅ CLI 二进制已还原: ${r2.message}` : `⚠️ CLI 二进制还原: ${r2.error}`);
      }
    }
    return;
  }

  if (cmd === 'status') {
    const asar = installer.readAsarStatus(customAsar);
    const pluginReg = installer.readGeminiPluginStatus({});
    const settings = mainMod.loadSettings();
    const desktopBin = unlock.detectTargetBinary();
    const desktop = desktopBin ? await unlock.analyzeBinaryAsync(desktopBin) : null;
    const cliBin = unlock.detectCliBinary();
    const cli = cliBin ? await unlock.analyzeBinaryAsync(cliBin) : null;
    const cliFlash = cliBin ? readCliFlashStatus(cliBin) : null;
    const out = { asar, pluginReg, settings, desktop, cli, cliFlash };
    if (args.includes('--json')) {
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    console.log(`📦 ASAR 挂载: ${asar.ok ? (asar.patched ? '已注入' : '未注入') : asar.error} (${asar.asarPath || '-'})`);
    console.log(`🧩 GUI 插件列表: ${pluginReg.installed && pluginReg.enabled ? '已注册并启用' : '未注册'} (${pluginReg.pluginDir})`);
    console.log(`🗜️ 自动压缩: ${settings.autoCompactEnabled ? '已启用' : '已关闭'} · 阈值 ${settings.autoCompactThreshold}% (${mainMod.getSettingsPath()})`);
    console.log(`🔓 Desktop 上下文: ${desktop ? `${desktop.statusText} (${desktop.configuredSummary})` : '未检测到'}`);
    console.log(`🔓 CLI 上下文: ${cli ? `${cli.statusText} (${cli.configuredSummary}) [${cliBin}]` : '未检测到'}`);
    if (cliFlash) {
      if (cliFlash.ok) {
        const modes = Array.from(new Set((cliFlash.hooks || []).map((h) => h.mode))).join('+');
        console.log(`⚡ CLI Flash 3.8: ${cliFlash.patched ? `已补丁 (${modes})` : '未补丁'} [${cliBin}]`);
      } else {
        console.log(`⚡ CLI Flash 3.8: 检测失败 (${cliFlash.error})`);
      }
    }
    return;
  }

  if (cmd === 'unlock') {
    const isCli = args.includes('--cli');
    const mode = getArgVal(args, '--mode') || 'dynamic';
    const limitRaw = getArgVal(args, '--limit');
    const limitTokens = limitRaw ? Number(limitRaw) : undefined;
    const targetPath = isCli ? unlock.detectCliBinary() : unlock.detectTargetBinary();
    if (!targetPath) throw new Error(isCli ? '未找到 agy CLI 二进制' : '未找到 language_server 二进制');
    const res = unlock.applyUnlock({ targetPath, mode, limitTokens, syncConfigFiles: true });
    if (!res.ok) throw new Error(res.error);
    console.log(`✅ ${res.message}`);
    return;
  }

  if (cmd === 'restore-unlock') {
    const isCli = args.includes('--cli');
    const targetPath = isCli ? unlock.detectCliBinary() : unlock.detectTargetBinary();
    if (!targetPath) throw new Error(isCli ? '未找到 agy CLI 二进制' : '未找到 language_server 二进制');
    const res = unlock.restoreUnlock({ targetPath, syncConfigFiles: true });
    if (!res.ok) throw new Error(res.error);
    console.log(`✅ ${res.message}`);
    return;
  }

  if (cmd === 'compact') {
    const patch = {};
    if (args.includes('--enable')) patch.autoCompactEnabled = true;
    if (args.includes('--disable')) patch.autoCompactEnabled = false;
    const thrRaw = getArgVal(args, '--threshold');
    if (thrRaw !== null) {
      const v = core.validateCompactThreshold(Number(thrRaw));
      if (!v.ok) throw new Error(v.error);
      patch.autoCompactThreshold = v.threshold;
    }
    const next = Object.keys(patch).length ? mainMod.saveSettings(patch) : mainMod.loadSettings();
    console.log(`🗜️ 自动压缩设置: ${next.autoCompactEnabled ? '已启用' : '已关闭'} · 阈值 ${next.autoCompactThreshold}% (${mainMod.getSettingsPath()})`);
    return;
  }

  if (cmd === 'flash-cli') {
    const cliBin = unlock.detectCliBinary();
    if (!cliBin) throw new Error('未找到 agy CLI 二进制');
    const pyPatch = path.join(__dirname, 'agy-flash-patch.py');
    execFileSync('python3', [pyPatch, '--binary', cliBin, '--in-place'], { stdio: 'inherit' });
    return;
  }

  printUsage();
  process.exitCode = 1;
}

run().catch((err) => {
  console.error(`❌ ${err.message}`);
  process.exit(1);
});
