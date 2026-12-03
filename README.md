# antigravity-flash-unlock

Antigravity 桌面端与 `agy` CLI 的独立插件，提供三项功能：

- **恢复 Gemini 3.8 Flash**：恢复隐藏的 `gemini-3.8-flash-tiered` 模型及 Orchestrator 角色支持。
- **解锁 256K 上下文上限**：放开桌面端和 `agy` CLI 的上下文窗口限制，默认跟随模型上限（1M 模型可用约 `983,040` tokens）。
- **后台静默自动压缩**：达到阈值后在后台自动压缩上下文（默认 `60%`，范围 `20% ~ 99%`），不占用输入框、不插入 `/compact` 气泡；同时支持一键手动压缩。

## 环境要求

- Node.js `>= 22.4.0`（无需 `npm install`）
- Python 3（可选，仅单独修补 `agy` CLI 时需要）
- macOS Apple Silicon（已在 Antigravity `2.37.0` 实测）或 Windows 64 位（暂不支持 Intel Mac）

## 安装与使用

```sh
node cli.js install   # 安装插件并解锁上下文上限
node cli.js status    # 查看状态
```

安装后完全退出并重启 Antigravity（macOS 用 `Cmd+Q`）生效。

## 调整设置

三种入口实时同步（配置保存在 `~/.config/antigravity-flash-unlock/settings.json`）：

- 插件列表：`⋮ -> 插件 > Flash 3.8`
- 快捷弹窗：`Cmd+Shift+U`（Windows/Linux 为 `Ctrl+Shift+U`）或顶部菜单 `Flash 3.8 & 自动压缩设置…`（支持手动立即压缩）
- 命令行：`node cli.js compact --threshold 70 --enable` / `node cli.js compact --disable`

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `node cli.js install [--no-cli]` | 安装并解锁（`--no-cli` 跳过 `agy` CLI） |
| `node cli.js uninstall [--all]` | 卸载插件（`--all` 同时从备份还原原文件） |
| `node cli.js status [--json]` | 查看当前状态 |
| `node cli.js unlock [--cli] [--mode dynamic\|fixed\|default] [--limit <N>]` | 调整上下文解锁模式 |
| `node cli.js restore-unlock [--cli]` | 从备份还原原文件 |
| `node cli.js compact [--threshold <20-99>] [--enable \| --disable]` | 调整自动压缩开关与阈值 |
| `node cli.js flash-cli` | 单独为 `agy` CLI 恢复 Gemini 3.8 |

## 说明

- 客户端或 `agy` CLI 升级后会覆盖本地改动，重新执行 `node cli.js install` 即可。
- 安装时会自动备份原文件至 `~/.config/antigravity-flash-unlock/backups/`；执行 `node cli.js uninstall --all` 或重装客户端可还原原文件与签名。
- 256K 上限解锁思路参考 Linux.do `@23375` 的公开分析（`https://linux.do/t/topic/3117832`）。
