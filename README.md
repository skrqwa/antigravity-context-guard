# Antigravity Context Guard

零额外模型额度消耗的 **Antigravity 上下文阶梯预警与 80% 软手刹插件**。

当长对话聊到一半容易开始忘事、改乱代码、额度掉得飞快时，这个插件只用本地 Node 脚本监听上下文占用，不发任何模型请求、不额外烧 token：

- **超过 65% 每轮持续提醒**：上下文达到 65% 后，每轮对话回复结束都会在聊天区弹出带进度条 `[███████░░░]` 的提醒，并同步触发 **Windows / macOS 原生系统桌面通知 + 提示音**（同一轮内部连续工具调用自动去重，不刷屏）。
- **80% 红线常驻桌面弹窗**：达到 80% 时升级为红线常驻提醒（不点掉不会自动消失），首次进入红线自动复制 `/compact` 到剪贴板。
- **80% 一次软手刹 + 自动复制 `/compact`**：到 80% 后你下一次发送普通消息时，0 额度瞬间拦下一次防手快，同时自动把 `/compact` 复制到剪贴板——直接 `Ctrl+V`（macOS `Cmd+V`）回车即可压缩；如果确实要继续发，再发一次自动放行，绝不死锁。
- **自动重置**：发送 `/compact` 或触发自动压缩使占用回落到 50% 以下后，自动重新上膛。
- **CLI 安全兼容**：在 `antigravity-cli` 非交互模式下自动跳过软手刹、剪贴板和桌面弹窗，不影响 `-p` 退出码。

## 快速安装

### 方法一：直接让 Antigravity 帮你装（推荐）

打开 Antigravity，直接对它说：

```text
帮我把 https://github.com/skrqwa/antigravity-context-guard 安装成 Antigravity 插件
```

或使用官方命令：

```bash
agy plugin install https://github.com/skrqwa/antigravity-context-guard
```

### 方法二：手动复制安装

将本仓库全部文件复制到本机 Antigravity 全局插件目录：

- **Windows**：`%USERPROFILE%\.gemini\config\plugins\context-guard\`
- **macOS / Linux**：`~/.gemini/config/plugins/context-guard/`

复制完成后立即生效，无需重启客户端。

## 环境变量配置（全部可选）

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CONTEXT_GUARD_THRESHOLDS` | `0.65,0.80` | 自定义预警与红线比例，逗号分隔（首项为每轮持续提醒起步线） |
| `CONTEXT_GUARD_BRAKE` | `1` | 设为 `0` 或 `false` 可关闭 80% 软手刹 |
| `CONTEXT_GUARD_BRAKE_THRESHOLD` | `0.80` | 自定义软手刹拦截比例 |
| `CONTEXT_GUARD_AUTO_COPY` | `1` | 设为 `0` 或 `false` 关闭触发手刹时自动复制 `/compact` |
| `CONTEXT_GUARD_NO_NOTIFY` | `0` | 设为 `1` 或 `true` 关闭系统桌面弹窗通知 |
| `CONTEXT_GUARD_STATE_FILE` | 自动推断 | 自定义状态文件存放路径 |

## 跨平台支持

- **Windows 10/11**：内置零依赖 PowerShell WinRT Toast 通知（带进度条与提示音）+ `clip.exe` 剪贴板写入。
- **macOS**：调用系统原生 `osascript` 通知（`Glass` 提示音）+ `pbcopy`。
- **Linux**：调用 `notify-send` + `wl-copy` / `xclip` / `xsel`。

## License

MIT
