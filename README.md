# antigravity-flash-unlock

Antigravity 桌面端与 `agy` CLI 的独立精简插件，只做三件事：

1. 恢复隐藏模型 `gemini-3.8-flash-tiered`（`MODEL_PLACEHOLDER_M322`）及 Orchestrator（Planner / Executor）角色支持。
2. 解锁 `language_server` 与 `agy` 二进制的 `256K` 上下文硬截断，默认按 `dynamic` 模式动态透传模型物理上限（1M 模型可用窗口约 `983,040` tokens）。
3. 接管出站 `SendUserCascadeMessage` 的 `cascadeConfig.checkpointConfig.maxTokenLimit`，由 `language_server` 原生 `CheckpointHandler` 在后台静默压缩（默认阈值 `60%`，支持 `20% ~ 99%` 可配），并保留纯 RPC 的手动 `/compact` 触发入口。

不包含账单统计、多账号切换、汉化词典或界面重排版功能，也无常驻悬浮胶囊或后台轮询定时器。

---

## 环境要求

- Node.js `>= 22.4.0`（纯内置模块运行，无需 `npm install`）
- Python 3（可选，仅在为独立 `agy` CLI 运行 `agy-flash-patch.py` 二进制补丁时需要）
- 平台支持：macOS Apple Silicon（`arm64`，已在本机 Antigravity `2.37.0` 实测）与 Windows `x86-64`（`unlock.js` 包含 PE64 补丁路径；暂不支持 Intel Mac `x86-64`）

---

## 快速开始

```sh
# 1. 安装（注入 app.asar、注册 GUI 插件列表、解锁 Desktop language_server 与 agy CLI）
node cli.js install

# 2. 检查当前状态
node cli.js status
```

安装完成后，完全退出并重启 Antigravity 桌面端（macOS 使用 `Cmd+Q`）使 `app.asar` 与解锁后的 `language_server` 生效。

---

## 工作原理

| 模块 | 介入点 | 作用 |
| --- | --- | --- |
| 模型与 Orchestrator 恢复 | `dist/preload.js` 冷启动脚本 + `window.fetch` + `__JETSKI_LS_CLIENT_DECORATOR__` / Redux | 在首屏请求前拦截 `GetUserStatus`（`grpc-web+json` / `json`）与 `GetMendelFlags`，补回 `gemini-3.8-flash-tiered` 及其 Orchestrator 角色；独立 `agy` CLI 通过 `agy-flash-patch.py` 原位修补。 |
| 上下文窗口解锁 | `language_server` / `agy` 二进制（`.gopclntab` 符号定位） | 移除 Gate 3A（`utils.GetCheckpointConfig`）的 `256,000` 封顶截断并绕过 Gate 3B（`config.applyFeatureProviderCheckpointOverrideConfig`）；写入前自动备份原文件，macOS 保留原有 entitlements 并重新做本地 ad-hoc 签名。 |
| 原生后台静默压缩 | `lsClient.sendUserCascadeMessage` | 开启时向 `cascadeConfig.checkpointConfig` 注入 `enabled: true` 与 `maxTokenLimit = min(maxTokens - max(maxOutputTokens, 40000), floor(maxTokens * pct / 100))`；由 `language_server` 原生 `CheckpointHandler` 在回合中途或结束时后台静默压缩，不往对话插入 `/compact` 气泡，也不操作输入框 DOM。关闭时透传解锁后的全量上限。 |
| 手动立即压缩 | `lsClient.sendUserCascadeMessage` | 直接发送结构化 `SlashCommandScopeItem`（`name: "compact"`, `type: SLASH_COMMAND_TYPE_SYSTEM`），复用当前会话的 `cascadeConfig`，避免 DOM 模拟发送成纯文本。 |
| GUI 插件列表与弹窗 | `~/.gemini/config/plugins/antigravity-flash-unlock` + Electron 菜单/快捷键 | 通过官方 Sidecar Web UI 规范注册到 `⋮ -> 插件 > Flash 3.8`；同时注册 `Cmd+Shift+U`（Windows/Linux 为 `Ctrl+Shift+U`）与顶部菜单 `Flash 3.8 & 自动压缩设置…` 唤起居中配置弹窗。 |

---

## CLI 参考

```sh
node cli.js <command> [options]
```

| 命令 | 说明 |
| --- | --- |
| `install [--path <app.asar>] [--mode dynamic\|fixed] [--limit <N>] [--no-cli]` | 注入 `app.asar`、注册 `~/.gemini/config/plugins` 插件条目，并解锁 Desktop `language_server`（默认同时处理 `agy` CLI）的上下文上限。 |
| `uninstall [--path <app.asar>] [--all]` | 从 `app.asar` 与 `~/.gemini/config/plugins` 卸载插件；加 `--all` 时同步从备份还原 `language_server` 与 `agy` 二进制。 |
| `status [--path <app.asar>] [--json]` | 输出 `app.asar` 挂载状态、GUI 插件注册状态、自动压缩配置及 Desktop / CLI 二进制解锁状态。 |
| `unlock [--cli] [--mode dynamic\|fixed\|default] [--limit <N>]` | 单独调整上下文解锁模式（`dynamic` 动态透传，`fixed` 写入固定 token 上限，`default` 恢复默认）。 |
| `restore-unlock [--cli]` | 从本地备份还原 `language_server` 或 `agy` 二进制。 |
| `compact [--threshold <20-99>] [--enable \| --disable]` | 查看或修改自动压缩开关与百分比阈值（默认启用，`60%`）。 |
| `flash-cli` | 单独对本地 `agy` CLI 运行 `agy-flash-patch.py --in-place`。 |

常用示例：

```sh
# 修改自动压缩阈值为 70%
node cli.js compact --threshold 70 --enable

# 关闭自动压缩（使用解锁后的全量窗口）
node cli.js compact --disable

# 查看 JSON 格式完整诊断信息
node cli.js status --json

# 彻底卸载并还原所有修改过的二进制
node cli.js uninstall --all
```

---

## 配置与交互入口

配置持久化在 `~/.config/antigravity-flash-unlock/settings.json`（可通过环境变量 `AGY_FLASH_UNLOCK_DIR` 指定状态目录）：

```json
{
  "autoCompactEnabled": true,
  "autoCompactThreshold": 60
}
```

三种配置方式读写同一份文件并实时同步：

- **Antigravity 插件列表**：点击窗口右上角 `⋮ -> 插件 > Flash 3.8` 打开配置面板。
- **居中弹窗**：按 `Cmd+Shift+U`（macOS）或 `Ctrl+Shift+U`（Windows/Linux），或点击顶部菜单 `Flash 3.8 & 自动压缩设置…`。
- **命令行**：执行 `node cli.js compact --threshold <20-99> --enable|--disable`。

---

## 目录结构

```text
.
├── cli.js                       # 命令行入口（安装、卸载、状态、解锁、阈值配置）
├── installer.js                 # app.asar 注入/无损还原 + ~/.gemini/config/plugins 注册
├── core.js                      # 模型注入、CheckpointConfig 计算与 /compact RPC 构造（UMD）
├── main.js                      # Electron 主进程 IPC、窗口注入、菜单/快捷键与配置监听
├── renderer.js                  # 渲染进程 Hook、按需上下文查询、纯 RPC 压缩与居中弹窗
├── unlock.js                    # Mach-O arm64 / PE x64 上下文上限解锁与备份还原引擎
├── asar-engine.js               # 内置无依赖 ASAR 读写与重打包引擎
├── macos-binary-utils.js        # macOS entitlements 提取与本地重签名工具
├── agy-flash-patch.py           # 独立 agy CLI 的 Gemini 3.8 + Orchestrator 二进制补丁
├── plugin.json                  # Antigravity 插件清单
├── assets/logo.svg              # 插件列表图标
├── sidecars/settings/
│   ├── sidecar.json             # SIDECAR_UI_ENTRYPOINT_AUX_PANE 视图声明
│   └── main.js                  # 回环 HTTP 配置面板（timingSafeEqual Token 鉴权）
└── plugin.test.js               # 单元与集成测试（node --test）
```

运行时状态与备份默认存放在仓库外部：

- 配置与日志：`~/.config/antigravity-flash-unlock/{settings.json,runtime.log}`
- 原版二进制备份：`~/.config/antigravity-flash-unlock/backups/{desktop,cli}/`
- 插件注册目录：`~/.gemini/config/plugins/antigravity-flash-unlock/`

---

## 测试

```sh
npm test
```

测试使用临时目录隔离配置、ASAR 归档与 `~/.gemini` 目录，不会改动本机宿主安装。

---

## 已知限制与说明

- **宿主升级覆盖**：Antigravity 客户端或 `agy` CLI 升级后会覆盖 `app.asar` 与 `language_server` 二进制，升级后重新执行 `node cli.js install` 即可。
- **macOS 二进制签名**：修改 `language_server` 会替换官方 Hardened Runtime 签名（工具会保留原 entitlements 并重新做本地 ad-hoc 签名）；如需恢复官方签名，请运行 `node cli.js uninstall --all` 或重装客户端。
- **端到端长上下文实测**：单元测试与本机进程注入、RPC 拦截均已验证，但原生后端在真实 1M 会话中达到 `60%` 自动压缩的实际触发效果依赖服务端与宿主运行时行为。
- **致谢**：`language_server` 256K 上限解锁方案参考 Linux.do `@23375` 的公开分析（`https://linux.do/t/topic/3117832`）。
