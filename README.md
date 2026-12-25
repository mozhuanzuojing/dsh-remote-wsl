# dsh-remote-wsl

<img width="2172" height="724" alt="dsh-remote-wsl：把 WSL 2 当作 DeepSeek Harness 的远端执行宿主" src="assets/banner.webp">

把 **WSL 2 发行版**变成 DeepSeek Harness（DSH）的**远端执行宿主**：官方文件 / 搜索 / bash 在 WSL 里跑，常驻守护让「关掉客户端 ≠ 会话结束」。

[![npm](https://img.shields.io/npm/v/dsh-remote-wsl?color=6f42c1&label=npm)](https://www.npmjs.com/package/dsh-remote-wsl)
[![node](https://img.shields.io/badge/node-%E2%89%A524.22.3-339933)](https://nodejs.org)
[![license](https://img.shields.io/badge/license-MIT-blue)](https://github.com/mozhuanzuojing/dsh-remote-wsl/blob/main/LICENSE)
[![DSH](https://img.shields.io/badge/DSH-%5E0.4.0--alpha.1-6f42c1)](https://github.com/mozhuanzuojing/dsh-remote-wsl)
[![WSL](https://img.shields.io/badge/WSL-2%20only-0db7ed)](https://github.com/mozhuanzuojing/dsh-remote-wsl)

当前版本 **0.19.5** · 兼容 DSH **`^0.4.0-alpha.1`** · Windows 10/11 + WSL2 · 面板中英双语 · 只支持 WSL2

**一句话理解**：DSH 官方 `exec-host` 负责「在 WSL 里执行官方工具」（`read/write/edit/grep/glob/bash`），本插件把每台 WSL2 发行版注册成一个可选的执行主机 `WSL · <distro>`，并补上 WSL 特有的控制面——**常驻运行时**（`wsl_agent`，关客户端不丢上下文）、守护生命周期、远程 UI、版本对齐、诊断与侧栏工作台。旧版自研 fs/shell provider 与 WSL preset 已移除，**执行只走官方一条路**。

## 30 秒上手

1. **装**：按[安装](#安装与升级)把 `dsh-remote-wsl` 加进 profile 的 `dependencies` 与 `dsh.profile.bundles`，并确认 bundles 里有 `@deepseek-ai/dsh-client-ui-exec-host`。
2. **重启验证**：重启 DSH Desktop 后调一次 `wsl_status`（或 `wsl_doctor` 体检），应看到 `plugin: dsh-remote-wsl@0.19.5` 与目标发行版。
3. **选主机**：新建会话，在输入框右侧主机选择器选 **`WSL · <distro>`**（或在侧栏 `Remote-WSL` 工作台浏览目录后点「在此目录新建会话」）。此后官方文件/搜索/bash 全部在 WSL 内执行。
4. **跑常驻任务**：让模型调 `wsl_agent`；显式结束用 `wsl_daemon action=stop`。

跨进程续会话实测（记住的数字跨宿主重启仍在）：

```text
# 宿主进程 1（在 DSH 里说）
调 wsl_agent，key=rc1，task="记住数字 77，只回 ACK"
# 完全退出 DSH Desktop 再打开（宿主进程 2）
调 wsl_agent，key=rc1，task="刚才让你记的数字？只回数字"
# ⇒ 77 · 同一 sessionId / runtimePid
```

## 架构与数据流

<img src="assets/architecture.png" width="1200" alt="dsh-remote-wsl 架构图：Windows 宿主经两条独立通道连接 WSL2 内的官方 exec-host 与常驻守护">

矢量源文件：[assets/architecture.svg](https://github.com/mozhuanzuojing/dsh-remote-wsl/blob/main/assets/architecture.svg) · 设计与迁移记录：[官方 exec-host 迁移说明](https://github.com/mozhuanzuojing/dsh-remote-wsl/blob/main/docs/2026-12-17-single-exec-host.md)、[exec-host 与 relay 设计](https://github.com/mozhuanzuojing/dsh-remote-wsl/blob/main/docs/2026-12-17-exec-host-wsl.md)。

- **通道 A（官方 exec-host）**：`exec-host-wsl.ts` 把发行版注册进 `ctx.execHosts`。会话选中 `WSL · <distro>` 后，官方工具经 `wsl.exe` 连接 WSL 内的官方 `daemon.js serve --stdio` 执行，权限与围栏都走官方实现。
  - **V8 relay**：桌面 Electron Node 24 与 WSL Node 26 的 `node:v8` 序列化帧互读失败，中间加一层把值转 JSON 的 relay（两端各自用本机 V8 重新序列化），官方 daemon 与协议语义不变。
  - **官方 bash 补齐**：Windows 版 DSH 默认只挂 `pwsh`（不支持 exec-host），插件会从当前 DSH 安装动态挂载官方 `dsh-tool-bash`：WSL 主机会话用官方 `bash`，本机 Windows 调用 `bash` 会被明确拒绝并提示改用 `pwsh`。
- **通道 B（常驻守护 RPC）**：`wsl_agent`、面板快照与 `wsl_grep`/`wsl_glob` 通过常驻守护工作。守护的元数据、token、日志都在 WSL 侧，宿主进程退出不会带走运行时。
- **多发行版**：每台 WSL2 发行版对应独立执行主机 `wsl-<distro>`（默认发行版的 handle/显示名可用 `execHostHandle`/`execHostDisplayName` 覆盖）。启动时用默认发行版立即注册，其余发行版后台异步发现补注册；非默认发行版家目录首次连接时才解析。
  - 会话内切换：用官方 `change_host`（允许列表已包含全部已注册 WSL 主机），或在 `wsl_*` 工具上传 `distro: "<名字>"`（传错名字明确报错，不回落）。
- **客户端跟随 WSL 主机**：WSL 主机会话下，官方文件树/预览/搜索/刷新、用户终端 cwd/shell、`workspaceChanges` 的 git 快照与文件 before/after 记录都走 WSL 侧。会话切到另一发行版后，旧 workspace 根作为 `aliasRoot` 继续映射到新发行版根目录。
- **本地工具屏蔽与继承**：WSL 主机会话自动隐藏不支持跟随主机的本地工具（如 `pwsh`、Windows 侧 MCP 工具）；子 Agent / workflow 子会话默认继承父会话的 WSL 主机选择。

## 功能与工具

侧栏 `Remote-WSL` 工作台分「主机总览 / 文件与工作区」两页；会话头 chip 与顶部唯一 `WSL` 标签打开同一个工作台。目录选择优先复用官方 `directory.browser.dialog` 组件；文件行可用 VS Code Remote-WSL 打开；界面跟随宿主中英文与深浅色主题。

### 十一个工具

所有工具均可传可选 `distro` 参数指定发行版（缺省用默认目标），且都是 `host: 'independent'`（在 WSL 主机会话里也能调用）。

| 工具 | 做什么 |
|---|---|
| `wsl_status` | 只读状态总览：发行版列表、桌面 dsh 版本、WSL pin 与漂移、dlx 缓存、守护 pid/端口/keys、identity 与 `wsl exec` 通道健康；传 `redetect: true` 会清缓存重探一次目标配置 |
| `wsl_exec` | 在 WSL 跑一次性 bash（`command`/`cwd`/`timeoutSec`，默认 120s，`set -uo pipefail`），回 exit/stdout/stderr；危险命令需宿主审批，无审批通道拒绝 |
| `wsl_agent` | 把任务交给 WSL 里的常驻 dsh（`task`/`followUps`/`key`/`cwd`，默认超时 600s）；守护持有运行时，**其内部生成的命令不经过 `wsl_exec` 危险命令门禁** |
| `wsl_daemon` | 守护生命周期：`status` / `start`（幂等）/ `stop`（结束会话，`all=true` 清孤儿）/ `restart`（换版本或重载配置用） |
| `wsl_open_ui` | 在 WSL 里起 `dsh web` 并在 Windows 开应用窗口（带 token URL；`open=false` 只起服务，`stop=true` 停止） |
| `wsl_sync_version` | 对齐桌面 dsh 版本与 WSL 侧 pin（`~/.dsh/.desktop-version-pin`）；`warm=true` 预热物化该版本 |
| `wsl_path` | 包装发行版 `wslpath`：`D:\...` ⇄ `/mnt/d/...` 纯字符串互转（`direction`: `to-wsl`/`to-windows`/`both`），不碰文件 |
| `wsl_grep` | 经守护在发行版内部整树 grep（走 WSL 原生 node:fs / 搜索后端，不走 `\\wsl.localhost` 9P 慢路径） |
| `wsl_glob` | 经守护在发行版内部按 glob 列文件（一次 RPC，同样不走 9P） |
| `wsl_tools` | 列出/安装 WSL 侧 CLI 工具到 `~/.local/bin`：Rust 工具（rg/fd/sd/bat 等）与 `bwrap`（`tool:"bwrap"` 无 sudo 从 apt 包解出） |
| `wsl_doctor` | 只读体检：平台/发行版/目标/版本漂移/守护/内存 swap/配置聚合成 `ready/degraded/blocked` + 逐项 check + 修复命令；不拉起发行版、不启停守护、不写盘 |

## 使用与生命周期

<img src="assets/lifecycle.png" width="1200" alt="wsl_agent 常驻会话生命周期：关客户端不结束，三条路径真正结束会话，以及多发行版工具选择对照">

矢量源文件：[assets/lifecycle.svg](https://github.com/mozhuanzuojing/dsh-remote-wsl/blob/main/assets/lifecycle.svg)。

| 想做什么 | 怎么做 |
|---|---|
| 官方文件 / 搜索 / bash 在 WSL 跑 | 会话选 `WSL · <distro>` 主机；面板「在此目录新建会话」会自动选好主机和 cwd |
| 跨客户端续多轮任务 | `wsl_agent` 保持同一个 `key` 和 `cwd`；换 `cwd` 或换 `key` 会开新会话 |
| 后台跑长命令 | `wsl_exec` 里用 `nohup ... > /tmp/x.log 2>&1 < /dev/null &` 或 `systemd-run --user --collect`（裸 `&` 可能随包装层退出被回收） |
| 打开 WSL 内的 Web UI | `wsl_open_ui`（默认端口 3082）——它开独立的 `dsh web` 窗口，不会把桌面壳改成远端连接 |
| 桌面升级后对齐版本 | `wsl_sync_version`（可加 `warm: true`）→ 需要时 `wsl_daemon action=restart` |
| 无 sudo 装 bwrap 沙箱 | `wsl_tools({ action: "install", tool: "bwrap" })`（Debian/Ubuntu 系，解包到 `~/.local/bin/bwrap`） |

## 界面预览

<img src="assets/screenshot-panel.webp" width="960" alt="Remote-WSL 面板与工作台：目标发行版、目录浏览、守护与代理状态">

<details>
<summary>更多截图（面板头部 / 深色主题 / 360px 窄态）</summary>

<img src="assets/screenshot-header.webp" width="960" alt="面板头部：WSL 目标、守护与代理状态">

<img src="assets/screenshot-dark.webp" width="720" alt="深色主题面板">

<img src="assets/screenshot-narrow.webp" width="360" alt="360px 窄态面板">

</details>

## 安装与升级

### 前置条件

- **Windows 10/11 + WSL2**（WSL1 不支持：面板标灰拒绝，不作目标）；推荐在 `/etc/wsl.conf` 开启 `[boot] systemd=true`（无 systemd 时走兼容启动，可能弹出可见控制台窗口）。
- **WSL 侧工具链**：`mise` + `pnpm` + Node ≥ 26.10（实测 26.13.1）。插件用 `mise exec -- pnpm dlx @deepseek-ai/dsh@<pin> --profile sdk` 拉起对应版本，无需全局安装 `dsh`；首次拉取需要网络或代理（`proxyPort` 默认 9910，探测失败自动直连）。
- **WSL 侧凭据**：`~/.dsh/.credentials.yaml`。WSL 与 Windows 是两份独立的 `~/.dsh`，**不要跨侧复制 key**。
- 宿主需启用官方 exec-host bundle：`@deepseek-ai/dsh-client-ui-exec-host`。

### 方式一：从 npm 安装（稳定发布版）

> npm 当前最新发布版为 **0.17.1**；0.18+ 的多发行版、工作台 UI 改版与弹框对称拖宽尚未发布到 npm，想用最新改动请用下面的[源码 `link:` 安装](#安装与升级)。

编辑 `%USERPROFILE%\.dsh\profiles\<profile>\package.json`（保留已有条目），再重启 DSH Desktop：

```json
{
  "dependencies": { "dsh-remote-wsl": "^0.17.1" },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@deepseek-ai/dsh-client-ui-exec-host", "dsh-remote-wsl"]
    }
  }
}
```

`bundles` 里原有的其它条目请保留，上面只是示意片段。

### 方式二：源码 `link:` 安装（开发 / 追最新本地版）

```powershell
git clone https://github.com/mozhuanzuojing/dsh-remote-wsl.git D:\tools\dsh-remote-wsl
cd D:\tools\dsh-remote-wsl
npm install
npm run build   # 产出 lib/*.js 与 lib/client.js（Node 拒绝加载 node_modules 里的 .ts，必须指向构建产物）
```

同样把 `"dsh-remote-wsl": "link:D:/tools/dsh-remote-wsl"` 加进 profile `package.json` 的 `dependencies`，把 `"dsh-remote-wsl"` 追加到 `dsh.profile.bundles` 末尾，重启 DSH。

`link:` 需要被物化成 profile 里的 `node_modules` 链接，装完检查：

```powershell
Get-Item "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-remote-wsl"
# 若上面不存在（link 未被包管理器物化），再补 junction 兜底后重启 DSH：
New-Item -ItemType Junction -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-remote-wsl" -Target "D:\tools\dsh-remote-wsl"
```

**装不上按序排查**：① 上面的 junction 是否真指向仓库；② 宿主启动日志里 `skippedBundles` 是否有报错（包名拼错不会弹窗）；③ profile bundles 里是否有 `@deepseek-ai/dsh-client-ui-exec-host`；④ 改 host 半代码必须重启 DSH，只改 client（`npm run build` 后）硬刷新页面即可。不要用 `dsh --profile desktop --dump-config` 验证（desktop profile 由 Electron 独占，CLI 会拒绝）。

### 升级 / 回滚 / 卸载

- `link:` 方式升级：`git pull --ff-only && npm run build` 后重启 DSH；回滚：`git checkout <commit> && npm run build` 后重启。出问题时记录 `git rev-parse --short HEAD` 与 `wsl_status` 输出的 `plugin: dsh-remote-wsl@<版本>`。
- **卸载**：先 `wsl_daemon action=stop`（可加 `all=true`）停守护（可选）→ 从 profile `package.json` 删掉依赖与 bundle 行 → 删除 `node_modules\dsh-remote-wsl` 链接并重启 DSH → 可选清理 WSL 侧 `$wslHome/.dsh/remote-wsl`。

## 配置

默认**零配置自动探测**目标：`distro` 取 `wsl -l -v` 带 `*` 的默认发行版（没有 `*` 不猜），`wslHome` 取该发行版登录用户的 `$HOME`，`cwd` 跟随 `wslHome`。显式配置永远优先，配好后**一个 `wsl.exe` 探测都不会多跑**。

若启动时 WSL 未就绪导致探测失败：调 `wsl_status({ redetect: true })` 可在会话内重探一次并写回配置（显式配置项不被覆盖）；若因此换了默认发行版，执行主机 handle 在启动期固定，**需重启 DSH** 重新对齐。也可直接显式写进 `%USERPROFILE%\.dsh\profiles\<profile>\cordis.patch.yml`：

```yaml
- id: remote-wsl
  config:
    distro: Ubuntu-24.04   # wsl -l -q 里的名字
    wslHome: /home/you     # 该发行版的 $HOME
    cwd: /home/you
    dshVersion: ''         # 空 = 跟随桌面 dsh 版本
```

常用配置键：

| 键 | 默认 | 作用与生效条件 |
|---|---|---|
| `distro` / `wslHome` / `cwd` | 空（自动探测） | 默认目标发行版、WSL 家目录、默认工作目录 |
| `provider` / `model` / `profile` | `deepseek-official` / `deepseek-flash` / `sdk` | 远端 agent 的 provider、模型 id 与 profile；守护是常驻进程，**改后必须 `wsl_daemon action=restart` 才生效**（复用前会核对一致性，不一致明确提示 restart） |
| `backend` | `daemon` | `daemon` = 守护持有运行时（跨客户端续会话）；`in-host` = 旧逃生舱（关客户端即丢会话） |
| `commandPolicy` | `standard` | `standard` = `wsl_exec` 危险命令需宿主审批；`off` 只能由操作者手动关，Agent 不可改。不影响官方 `bash` |
| `daemonPort` | `8731` | 守护端口/槽位（被占自动 +1 或换端口重试） |
| `daemonIdleMs` / `daemonLingerMs` | `1800000` / `600000` | 运行时空闲回收（默认 30m，到期丢上下文）/ 无 key 且无客户端自退（默认 10m，有会话不触发） |
| `daemonQueueLimit` | `4` | 同一 `key` 并发 prompt 的 FIFO 等待位上限，超出明确拒绝（上游 SDK 无 cancel） |
| `useShellEnvironment` | `true` | 给常驻进程注入登录 shell 环境（`wsl_agent` 守护后端 / `wsl_open_ui`）；一次性 `wsl_exec` 不注入；改后需 restart 守护 |
| `backgroundWarm` / `dshVersion` / `webPort` / `proxyPort` | `true` / `''` / `3082` / `9910` | 后台预热版本 / 钉死 dsh 版本 / `wsl_open_ui` 端口 / 代理探测端口 |
| `execHost` / `autoHost` | `true` / `true` | 注册 WSL 执行主机 / UNC 新会话自动用 `execHostPolicy` 选 WSL 主机（`false` 关闭 WSL 执行或自动选择，无旧 preset 回落） |
| `execHostHandle` / `execHostDisplayName` | 空 | 默认发行版的主机 handle / 显示名覆盖；其它发行版固定 `wsl-<distro>` / `WSL · <distro>` 防撞名 |
| `execHostNode` / `execHostRipgrep` | 空 | 自定义 WSL 侧 `node` / `rg` 路径（默认在含 `~/.local/bin` 与 mise shims 的 PATH 上解析） |

## 数据位置与已知边界

### 数据存在哪里

- **Windows 侧**：配置在 `%USERPROFILE%\.dsh\profiles\<profile>\{package.json, cordis.patch.yml}`；启动与 exec-host 诊断日志在 `%USERPROFILE%\.dsh\remote-wsl\startup.log`；弹框调宽宽度等面板偏好在浏览器 `localStorage`。
- **WSL 侧**：守护元数据/token（0600）与日志（`daemon.log` 生命周期、`ops.log` 逐请求）在 `$wslHome/.dsh/remote-wsl/`；版本 pin 在 `$wslHome/.dsh/.desktop-version-pin`；exec-host 上传缓存在 `~/.cache/dsh/remote-wsl/exec-host/`（sha256 校验后原子替换）；凭据在 `~/.dsh/.credentials.yaml`。`wsl_open_ui` 的访问 token 只在工具返回值里给出，勿写进公开日志。

### 已知边界（不假装有）

- **沙箱与危险命令门禁范围**：`wsl_exec` 的删除/格式化/销毁/破坏性 Git/关机等危险命令需宿主审批，无审批通道 **fail-closed 拒绝**。但 **`wsl_agent` 与官方 `bash` 都不经过这层插件门禁**：`wsl_agent` 是完整 dsh agent，跑在你自己的 WSL 里；官方 `bash` 由官方 exec-host sandbox 与宿主审批策略管（受限模式 `workspace-write`/`read-only` 需要 `bwrap`，缺了明确报 `SANDBOX_UNAVAILABLE`，文件读写不受影响）。
- **会话结束与中断**：`wsl_agent` 上下文只在显式 `stop`/`restart`、空闲超 `daemonIdleMs`、进程死亡三种情况下丢失。上游 SDK 没有 cancel：放弃单轮 ≈ 停掉运行时并丢上下文；同 key 只能 FIFO 排队到 `daemonQueueLimit` 后拒绝。
- **超时与故障不自动重放**：`wsl_agent` 超时（默认 600s）后不会自动重发 prompt（请求可能已在守护里执行，重发会把有副作用操作跑两遍）；守护「半死」也不会自动重启——先核实远端状态，再手动重试或 `wsl_daemon action=restart`。
- **升级后旧守护继续活着**：守护独立于宿主存活，升级插件或重启 DSH 不会杀它。协议或配置（provider/model/profile 等）不一致时 `wsl_status` 会告警，必须显式 `wsl_daemon action=restart` 才能用上新能力（restart 会丢当前会话上下文）。
- **跨 OS 文件访问慢路径**：WSL 里读写 `/mnt/*`（Windows 盘）走 9P；Windows 会话直接 `write` UNC（`\\wsl.localhost\...`）也走宿主原生 9P。要稳定快速改 WSL 文件，请让会话选 `WSL · <distro>` 执行主机（在 WSL 内用 `node:fs`）。`exec-host` 不提供 `watch` 文件监听。
- **多发行版边界**：新装/改名的发行版虽支持后台发现补注册，但面板/工具的全量一致仍以重启 DSH 为准。`change_host` 切到另一发行版未给 `cwd` 时，落在已缓存的家目录或 `/`（不会为了拿家目录主动拉起发行版），建议切主机时一并给目标目录。面板里点选发行版只影响面板请求，不改全局默认 `distro`。
- **工具下载与兼容声明**：`wsl_tools` 下载后校验 sha256 并如实报 `ok` / `pinned` / `unavailable`（`unavailable` = 上游未给摘要，未校验）。宿主真正强制校验的是 `engines.dsh`（不满足会拒绝加载并记入 `skippedBundles`/启动日志），`dsh.compatibility.dshReleases` 只是声明。

## 兼容性与开发

- **兼容范围**：DSH `^0.4.0-alpha.1`（`engines.dsh`）；Windows 10/11 + WSL2（不支持 macOS/Linux 宿主，不支持 WSL1）；Windows 侧 Node ≥ 24.22.3（用 DSH 自带运行时），WSL 侧 Node ≥ 26.10（实测 26.13.1）+ `pnpm` + `mise`。
- **构建与门禁**：`npm run build` 用 esbuild 打 `src/client/*.ts → lib/client.js`，用 tsc 把宿主 `src/*.ts` 转译到 `lib/*.js`（Node 拒绝类型擦除 `node_modules` 里的 `.ts`，`main`/`exports` 必须指向 `lib/`）。**改 `src/` 后必须 `npm run build`**，否则仍加载旧产物。

```powershell
npm run build        # 重建 lib/（含客户端单包）
npm run verify       # 一次跑完：语法门禁 + 契约门禁 + banner 一致性 + 类型检查 + 全量测试
npm run check:pack   # 解开 npm tarball 真加载入口，验证发布形态可用
npm run banner       # 改工具数或 DSH 版本基线后重新生成 banner
```

主要源码位置：`src/exec-host-wsl.ts`（执行主机 transport 与注册）、`src/exec-host-wsl-relay.ts`（WSL 侧 V8 帧转码）、`src/daemon.ts`（常驻守护）、`src/register-tools.ts`（11 个工具实现，`src/tool-catalog.ts` 为清单唯一真源，与代码注册、README 工具表三方门禁互锁）、`src/host-route.ts`（自动选主机与多发行版路由）、`src/explorer.ts`（面板数据 API）、`src/client/`（面板/工作台/弹框源码）。

深入资料：[设计、契约与评审文档（docs/）](https://github.com/mozhuanzuojing/dsh-remote-wsl/tree/main/docs) · [与 VS Code Remote-WSL 差距核实（GAP-AUDIT）](https://github.com/mozhuanzuojing/dsh-remote-wsl/blob/main/GAP-AUDIT.md) · [离线 UI 预览页](https://github.com/mozhuanzuojing/dsh-remote-wsl/blob/main/docs/ui-preview.html) · [UI/UX 入口收敛说明](https://github.com/mozhuanzuojing/dsh-remote-wsl/blob/main/docs/2026-12-23-entry-consolidation.md)

## 更新日志与许可

- **0.19.x（当前系列）**：多发行版注册与切换（0.18.0）、面板与工作台 UI/UX 改版（0.19.0）、启动异步枚举与家目录缓存收口（0.19.1）、Remote-WSL 主机弹框支持鼠标拖拽调宽并迭代为 DSH 同款「两边对称、1:1 跟手、指针高度细线指示」手感与紧凑排版（0.19.2–0.19.5）。
- **0.15–0.17**：执行路径收敛到唯一官方 exec-host（0.15.0）、客户端文件/终端/git 跟随执行主机（0.15.2）、迁移 DSH 0.4 `execHostPolicy` 并统一工作台入口（0.17.0）。
- 完整逐版本记录：[CHANGELOG.md](https://github.com/mozhuanzuojing/dsh-remote-wsl/blob/main/CHANGELOG.md) · [GitHub 提交历史](https://github.com/mozhuanzuojing/dsh-remote-wsl/commits/main)

MIT © 2026 磨砖做镜 (mozhuanzuojing)
