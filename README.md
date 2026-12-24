# dsh-remote-wsl

<img width="2172" height="724" alt="dsh-remote-wsl：把 WSL 2 当作 DeepSeek Harness 的远端执行宿主" src="assets/banner.webp">

> 把 WSL 2 发行版当作 DeepSeek Harness 的**远端执行宿主**。
>
> 常驻守护让「关掉客户端 ≠ 会话结束」；换一个宿主进程，用同一个 `key` 还能接上之前的上下文。

[![npm](https://img.shields.io/npm/v/dsh-remote-wsl?color=6f42c1&label=npm)](https://www.npmjs.com/package/dsh-remote-wsl)
[![downloads](https://img.shields.io/npm/dm/dsh-remote-wsl)](https://www.npmjs.com/package/dsh-remote-wsl)
[![node](https://img.shields.io/badge/node-%E2%89%A524.22.3-339933)](https://nodejs.org)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-0.4.0--alpha.1-6f42c1)](https://github.com/mozhuanzuojing/dsh-remote-wsl)
[![WSL](https://img.shields.io/badge/WSL-2-0db7ed)](https://github.com/mozhuanzuojing/dsh-remote-wsl)
[![platform](https://img.shields.io/badge/platform-Windows%2011-0078D6)](https://github.com/mozhuanzuojing/dsh-remote-wsl)

当前版本 **0.17.1**（已打 tag `v0.17.1` 并推送 GitHub；尚未发布到 npm；只保留官方 exec-host 一条 WSL 执行路径） · 开发依据 DSH **0.4.0-alpha.1** · Windows 11 + WSL2 实测 | 面板中英双语 | 只支持 WSL2 | 支持 npm 安装（0.12.0+）或 `link:` 装进 profile

<img width="1280" height="900" alt="WSL 工作区面板：WSL 目标、目录浏览、守护与代理状态" src="assets/screenshot-panel.webp">

**它是什么**：DSH 的官方 exec-host 机制让一个会话选择在 WSL 里执行官方工具（`read/write/edit/apply_patch/grep/glob/bash`）。本插件提供 **WSL 执行主机**（`wsl-<distro>`），并保留 WSL 特有的控制面：常驻 dsh 运行时（`wsl_agent`，关客户端不丢会话）、远程 UI、守护生命周期、版本对齐、一次性命令、诊断与「WSL 工作区」面板。旧的 WSL preset / 自研 fs provider / UNC 写桥 / shell provider 路线已在 0.15 移除，不再有两条执行世界。

## 30 秒上手

1. **装**：profile 的 `package.json` 用 `link:` 加依赖，再把 `dsh-remote-wsl` 加进 `dsh.profile.bundles`（完整步骤见[安装](#安装)）；确认 bundle 里有 `@deepseek-ai/dsh-client-ui-exec-host`。
2. **验**：重启 DSH 后新建会话，在输入框右侧主机选择器里选 `WSL · <distro>`（或由面板「在此目录新建会话」自动选好）；官方文件/搜索/bash 随即在 WSL 内执行。只读体检用 `wsl_doctor`。
3. **常驻任务**：`wsl_agent` 把任务交给 WSL 里常驻的 dsh（**关客户端 ≠ 会话结束**）；一次性命令用 `wsl_exec`。
4. **收**：`wsl_daemon action=stop` 显式结束常驻守护；不显式停则由 `daemonIdleMs`（默认 30 分钟）回收 ⇒ 上下文丢失。

```text
# 第一个宿主进程（在 DSH 里说）
调 wsl_agent，key=rc1，task="记住数字 77，只回 ACK"

# 完全退出 DSH Desktop，再重新打开（新的宿主进程）
调 wsl_agent，key=rc1，task="刚才让你记的数字？只回数字"
# ⇒ 77 · 同一 sessionId / runtimePid · turns=2
```

前置（简版）：WSL2 发行版，WSL 侧有 `mise` + `pnpm` + Node ≥ 26.10；凭据用 WSL 自己的 `~/.dsh/.credentials.yaml`，**不要复制 Windows 的 key**。完整清单见[前置条件](#前置条件)。

## 它怎么工作

```mermaid
flowchart LR
  S["会话执行主机<br/>本机 / WSL · distro"] --> H["DSH 宿主进程<br/>Windows · 面板 / 十个控制面工具"]
  H -- "官方 exec-host：wsl.exe + relay(stdio)" --> E["官方 exec-host daemon<br/>WSL2 · 文件/搜索/bash"]
  H -- "wsl.exe + TCP 127.0.0.1" --> D["常驻守护<br/>WSL2 · 状态目录"]
  D --> R["SDK 运行时<br/>每个 key+cwd 一个"]
  H -. "面板 / wsl_grep / wsl_glob（显式工具）" .-> D
```

- **唯一的 WSL 工具执行面是官方 exec-host**：宿主侧 `src/exec-host-wsl.ts` 把发行版注册进 `ctx.execHosts`；选中 WSL 主机的会话里，官方 `read/write/edit/apply_patch/grep/glob/bash` 经 `wsl.exe` → relay → 官方 `daemon.js serve --stdio` 在 WSL 内执行。插件的 fs/shell/search provider、WSL preset、UNC 写桥已删除。
- **常驻运行时是另一件事**：默认 `daemon` 后端下，常驻守护的元数据、token 与运行日志都在 WSL 侧；Windows 侧只发短命命令、按 token 握手，或为 `wsl_open_ui` 挂一个 web host。`wsl_agent`、`wsl_grep`、`wsl_glob`、面板仍通过这条守护 RPC 工作，但它们**不是**第二条文件工具执行世界。
- 运行时由守护持有，所以宿主进程退出不会带走会话。
- 版本 pin 在 WSL 侧；桌面升级后用 `wsl_sync_version` 显式对齐。

## 功能

- **常驻会话**：`wsl_agent` 的运行时由 WSL 侧守护持有。关掉 DSH 客户端，会话不会结束；再开一个宿主进程，用同一个 `key` 和同一个 `cwd` 还能接上之前的上下文。回复会带 `sessionId` / `runtimePid` / `turns`。
- **会话结束只有三种方式**：显式 `wsl_daemon action=stop`（`restart` 也会先结束）；空闲 `daemonIdleMs`（默认 30 分钟）回收；守护或运行时死亡。守护在无 key 且无客户端持续 `daemonLingerMs`（默认 10 分钟）后自退，有会话时不会触发。
- **同 key 串行**：并发 prompt 在守护里 FIFO；超过 `daemonQueueLimit`（默认 4）明确拒绝，不静默排队——上游 SDK 没有 cancel。
- **十一个工具**：诊断、一次性命令、常驻 agent、守护生命周期、远程 UI、版本对齐、路径互转、WSL 内 grep/glob 与 Rust 工具安装，详见下方表格。
- **主机工作台（2026-12-22 本地落地，2026-12-23 入口收敛）**：入口各司其职——会话头主机 chip 负责「这一轮跑在哪」；侧栏 `Remote-WSL` 是整台主机与工作区的全局主入口；会话顶部只保留**一个**统一的 `WSL` 标签，直达同一个工作台（页内再分「主机总览 / 文件与工作区」），不再有并列的第二个「WSL 资源管理器」标签。
  - **会话头主机 chip**：`conversation.session.header.actions` 里的 `本机` / `WSL · <distro>` chip 只读官方 `workingDirectory` / `workingDirectoryHost` projection；点击打开 portal 弹层，Esc / 遮罩 / 关闭按钮可关，焦点交还 chip。非 WSL 的远程主机不冒充 WSL。
  - **唯一主入口**：侧栏 `Remote-WSL`（`sidebar.panellist` id `remote-wsl` + `main` key `remote-wsl` 这一对）。整页工作台内分两个分页：**主机总览**读取真实 `explorer.snapshot`，分层展示执行主机、常驻守护、环境对齐与只读诊断（停止/重启常驻守护先弹确认层并写明将影响多少活跃常驻会话；未知数量显示未知，不写成 0）；**文件与工作区**承载原资源管理器的文件表、目录浏览、注册工作区与新建会话链路，能力不丢。会话头部 chip 打开的是同一工作台的弹层（只有主机总览）；会话内顶部的唯一 `WSL` 标签（`conversation.view` id `remote-wsl`，order 50）也渲染同一个工作台。
  - **数据边界**：新 UI 只用既有 `explorer.snapshot / daemon / diagnose / addWorkspace / newSession / redetect`，并新增只读 `explorer.listHostDir`（宿主经 `wsl.exe -d <distro> --exec bash -c …` 的独立 argv 在目标 WSL 内运行只读 Node 扫描并返回 `DirectoryBrowserListing`；不写临时脚本，不依赖 `wsl_agent` 常驻守护，也不依赖 `execHosts` 服务；符号链接目录按 `stat` 识别，超过 1000 项截断并如实标记 `truncated`；客户端超时 25s > 宿主 20s，并用 AbortSignal 取消子进程）；`host-model.ts` 是纯口径，`test/host-center.test.ts` 锁住 local/WSL/other、缺字段不伪造在线、未知会话数≠0，以及守护动作 `ok:false` 不当成功。`wsl-session.ts` 统一主机总览与文件与工作区分页的新建会话编排，`test/wsl-session.test.ts` 覆盖登记→建会话→打开（含重试、hostApplied=false 与 API 抛错）；`test/entry-consolidation.test.ts` 锁住「只有一个侧栏主入口 + chip」与「旧资源管理器能力仍在工作台分页里」。
  - **组件选择原则**：目录选择优先用官方 `directory.browser.dialog` Component Factory（`renderFactorySlot('directory.browser.dialog', …)`），不自造目录弹层，不重做官方已有的 Miller 分栏/路径编辑/隐藏项/加载态；其他交互同样先查并复用官方 DSH 组件，官方能力确实缺失才做最小补充。宿主服务通过 `ctx.inject` 子注入持有引用，不在未声明时直接 `ctx.get`。
- **文件与工作区（原 WSL 资源管理器）**：左侧栏「插件」下的 `Remote-WSL` 入口进入主机工作台后，切到页内「文件与工作区」分页。原文件表、目录浏览、注册工作区与新建会话能力全部保留。
  - **入口位置（2026-11-18，2026-12-23 更新）**：已移除左下角 footer 的 `WSL` 按钮（及其「添加 WSL 工作区」弹窗）；插件注册面为 `sidebar.panellist`（id `remote-wsl`）+ `main`（key `remote-wsl`）一对、会话头主机 chip（`conversation.session.header.actions`），以及 `conversation.view` 的唯一一个统一 `WSL` 标签（id `remote-wsl`，order 50；原来并列的 `WSL 主机` 与 `WSL 资源管理器` 两个标签合并成一个，避免会话顶栏出现多个 WSL 入口）。旧资源管理器作为工作台内「文件与工作区」分页由 `createHostSurfaces(..., { Explorer })` 注入。添加工作区仍用该分页的「添加为 WSL 工作区」把当前浏览目录登记为工作区。
  - **紧凑文件表（2026-10-30）**：文件行显示名称、大小、修改时间（目录不显示大小）；窄态隐藏时间列；单发行版时隐藏重复的 WSL 目标大卡，减少顶部噪声。
  - **WSL 目标**：发行版列表（状态点 + 默认/当前徽标 + WSL 版本），点行内「切换」换目标；切换只影响本面板的请求，不改插件配置。WSL1 行标「仅支持 WSL2」，面板的 host 方法会拒绝。
  - **目录浏览**：路径框 / 面包屑 / Home / 最近目录，支持隐藏文件与筛选。
  - **守护状态**：头部药丸显示运行态，悬停提示里带 pid/版本/槽位；未运行时可直接点起。底栏显示会话数、更新时间和漂移。
  - **代理三态徽标**：可达 / 不可达（带 `host:port`）/ 未探测。数据取自既有 `snapshot.proxy`，不新增请求。
  - **在此目录新建会话**：浏览到配置 `cwd` 以外的目录时，主按钮是它——建一个真 DSH 会话（会话出现在左侧列表）；在配置 `cwd` 内主按钮是「添加为 WSL 工作区」。**0.15 起改走官方 exec-host**：主流程 `addWorkspace → host explorer.newSession（建标准会话）→ execHostPolicy.setAllowedHosts(session,[host]) → execHostPolicy.setCurrentHost(agent,host) → uiWorkspace.openSession`，返回 `hostApplied` / `host` / `hostCwd` 事实；没有 `execHostPolicy` 或主机未注册时明确报错，不再回落旧 WSL preset。
  - **打开文件/目录**：文件行新增「打开」，通过 `explorer.openExternal` 在 VS Code 中打开；目录用 `--folder-uri`、文件用 `--file-uri`，URI 是 `vscode-remote://wsl+<distro><linuxPath>`（无 VS Code CLI 时给可操作错误；资源管理器候选 `\\wsl.localhost\...` / `\\wsl$\...` 由 host 侧 helper 生成）。
  - **添加为 WSL 工作区**：把目录登记成 UNC 工作区；打开该工作区的新会话时 `autoHost` 会自动选 WSL 执行主机（`execHostPolicy.setAllowedHosts` + `setCurrentHost`），官方文件/搜索/bash 在 WSL 内执行。
  - **远端会话卡**：列出 `cwd + sessionId 前 8 位`、轮次与空闲时间，可复制完整 sessionId。
  - **窄态与双语**：320 / 360 / 376 / 416 / 420 / 480 / 1280 七档实测无横向溢出；窄态下快捷目录 chips 保持完整并横向滚动（不压字）；中文 / English 跟随宿主语言。
- **WSL 执行主机（唯一执行路径，0.15 起）**：
  - 根插件把本发行版注册进 DSH 官方 `ctx.execHosts`（`execHost: true` 默认；需要宿主启用 `@deepseek-ai/dsh-client-ui-exec-host` bundle，DSH ≥ 0.4.0-alpha.1）。handle 默认 `wsl-<distro>`，显示名默认 `WSL · <distro>`。
  - 新建会话选 `WSL · <distro>` 后，官方 `read` / `write` / `edit` / `apply_patch` / `grep` / `glob` / `bash` 全部在 WSL 内执行：文件规则、围栏、搜索、bash 回收复用官方实现。**旧 WSL preset、自研 fs/shell/search provider、fs-unc-bridge 与 world-route 已删除**，不再有第二个执行世界。
  - **自动选主机**：`execHostPolicy` 可用时，启动空白 UNC 会话（`agent/created` source=startup、尚未选主机/预设）由 `src/host-route.ts` 调用官方 `execHostPolicy.setAllowedHosts` + `setCurrentHost`；面板「在此目录新建会话」在创建标准会话后同样调用它们。`autoHost: false` 可关；失败只记日志，可手动选主机。
  - **插件工具仍可用**：十个根工具全部带 `host: 'independent'`，在 WSL 主机会话中仍可调用（它们走 Windows 侧 wsl.exe / 常驻守护，不是第二套文件工具）。
  - **V8 relay**：Desktop 宿主是 Electron Node 24.22.3（V8 15.2-electron），WSL 标准 Node 26.13.1 是 V8 14.6，官方 `node:v8` 协议帧互相读不了（标准 Node 24↔26 没事；官方 SSH provider 在 Desktop 同理会撞上）。`src/exec-host-wsl-relay.ts` 把每帧的值转成带类型标签 JSON，两端各自用本机 V8 重新序列化；官方 `daemon.js` 与 registry 原样使用。细节见 [docs/2026-12-17-exec-host-wsl.md](docs/2026-12-17-exec-host-wsl.md)。
- **边界**：大结果仍受 exec-host 的 `FS_TOO_LARGE` / 单块 `streamText` 限制；WSL 无 `bwrap` 时受限 `bash` 会 `SANDBOX_UNAVAILABLE`（文件读写/围栏不受影响）；`wsl_doctor` 有只读的 bubblewrap 检查与安装命令。`wsl_exec` 仍受插件危险命令门禁保护；**官方 `bash` 的权限由官方 sandbox / 宿主审批策略管，旧 `wsl-command-policy` 不再挂到它**。客户端文件树/预览/搜索/刷新、终端、workspaceChanges 的 git 快照/比较与文件工具 whole-file capture 已跟随 WSL 主机（见下）；拖拽/附件/原生打开仍按宿主/插件既有桥；`wsl_open_ui` 不是把桌面壳改成远端连接。
- **版本对齐**：桌面版本从 `primary-runtime/runtime.json` 读；WSL pin 落 `~/.dsh/.desktop-version-pin`。`wsl_status` 报漂移，`wsl_sync_version` 修复，`backgroundWarm` 负责后台预热。守护不会因版本不一致被自动杀掉——要换版本走显式 `wsl_daemon action=restart`。
- **路径互转**：`wsl_path` 只做字符串转换，不创建目录、不改文件；路径走 argv 位置参数，含空格/引号/`$(...)` 也保持字面量。
- **主题**：跟随 DSH 的浅色 / 深色（面板只读宿主 CSS 变量，不写死颜色）。

### 界面

<img width="1000" height="260" alt="面板头部：WSL 目标、守护与代理状态，以及「在此目录新建会话」" src="assets/screenshot-header.webp">

深色（跟随 DSH 主题）：

<img width="1280" height="900" alt="深色主题下的WSL 工作区" src="assets/screenshot-dark.webp">

窄态（窗口 360；快捷目录 chips 横向滚动，完整显示、不再压字）：

<img width="360" height="900" alt="360px 窄态面板：完整快捷目录 chips 与折行布局" src="assets/screenshot-narrow.webp">

### 十一个工具

| 工具 | 做什么 |
|---|---|
| `wsl_status` | 只读诊断（传 `redetect: true` 时会**重探一次**并可能更新目标）：发行版、桌面 dsh 版本、WSL pin、漂移、dlx 已装版本、shell 环境开关、`localhostForwarding`、守护 pid/端口/版本/keys、实际 `identity`（distro/user/home/platform/arch）与 `wsl exec` 命令通道健康度（timeout 时会明确提示 WSL VM 可能卡住、建议 `wsl --shutdown`，且插件不会自动杀守护） |
| `wsl_exec` | 在 WSL 里跑一次性 bash（cwd 是 Linux 路径），回 exit/stdout/stderr；默认 120s，脚本带 `set -uo pipefail`（管道读端早退时 SIGPIPE 会如实表现为 `exit 141`）；危险命令（删除/格式化/容器销毁/Git 破坏性清理/重启等）执行前需宿主审批，无审批通道时拒绝 |
| `wsl_agent` | 把任务交给 WSL 里的 dsh（`--profile sdk`，stdio JSON-RPC）；守护持有运行时，支持 `followUps`、`key`、`cwd`；**其内部生成的命令不经过 `wsl_exec` 的危险命令门禁** |
| `wsl_daemon` | `status` / `start`（幂等）/ `stop`（显式结束会话，`all=true` 清孤儿）/ `restart`（对齐新版本） |
| `wsl_open_ui` | 在 WSL 里起 `dsh web`，在 Windows 开应用窗口；`stop=true` 停掉 |
| `wsl_sync_version` | 读桌面版本 → 比对 WSL pin → 可选预热 → 修复 pin；`warm=true` 物化该版本 |
| `wsl_path` | 包一层发行版的 `wslpath`：`D:\...` ⇄ `/mnt/d/...`；`direction` 可选 `to-wsl` / `to-windows` / `both` |
| `wsl_grep` | **在发行版里** grep：一帧 `{op:'search'}` 由守护扫完整棵树（不走 `\\wsl.localhost` 的 9P、不 spawn Windows ripgrep）。插件自有显式搜索工具（本地会话或需要它时用）；WSL 主机会话的官方 `grep` 已由 exec-host 在 WSL 内执行 |
| `wsl_glob` | 同上，列出发行版内匹配 glob 的文件（`fd`/`find`，一次 RPC）；WSL 主机会话的官方 `glob` 走 exec-host |
| `wsl_tools` | 列出/安装 WSL 侧 CLI 工具：Rust CLI（ripgrep、fd、ast-grep、sd、bat 等，装到 `~/.local/bin`；GitHub Releases）与 `bwrap`（`tool: "bwrap"`：无 sudo 从发行版 apt 包解出到 `~/.local/bin/bwrap`，exec-host 受限 bash 的沙箱 runner）；`host: independent` |
| `wsl_doctor` | 只读体检：把本插件自带探针（平台/发行版/目标/DSH 版本/漂移/守护/内存·swap/配置告警）聚合成 verdict（ready / degraded / blocked）+ 逐项 check + 修复命令；不启动发行版、不启停守护、不写盘 |

## 安装

### 前置条件

- **Windows 10/11 + WSL2**。WSL1 不支持：目标行会标灰，面板的 host 方法会拒绝（7 个工具本身不做 WSL1 检查）。
- **WSL 侧 `mise` + `pnpm` + Node ≥ 26.10**。插件用 `mise exec -- pnpm dlx @deepseek-ai/dsh@<pin> --profile sdk` 拉取对应版本（实际还带 `--allow-build=...`），不要求全局装 `dsh`；首次需要网络/代理。
- **推荐启用 systemd**：`/etc/wsl.conf` 里 `[boot] systemd=true`。systemd 主路径无窗口、且守护独立于 Windows 侧；不可用时走兼容回退，可能弹出可见控制台窗口（插件会在返回值/`notes` 里告警）。
- **WSL 侧凭据**：`~/.dsh/.credentials.yaml`。WSL 与 Windows 是两份独立的 `~/.dsh`，**不要复制任何 key**。
- 代理：`proxyPort` 默认 `9910`。插件先探测再使用；不用代理也可以，探测失败只会显示「不可达 / 未探测」，不阻断直连。

### 从 npm 安装（0.12.1+）

```powershell
# 1) 让 profile 依赖到 npm 版本（不要再用 link:）
#    %USERPROFILE%\.dsh\profiles\<profile>\package.json
"dependencies": { "dsh-remote-wsl": "^0.12.1" }

# 2) 把包名追加到 dsh.profile.bundles 末尾（同上文件），再重启 DSH
```

> 为什么包要自带 `lib/*.js`：Node 的类型擦除**拒绝 `node_modules` 里的 `.ts`**
> （`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`）。`link:` 装的是工作树路径，所以 `src/*.ts` 能跑；
> 从 npm 装文件落进 `node_modules/`，宿主半与 WSL 侧守护半都会拒绝加载 —— 因此 `main`/`exports`/
> 守护脚本一律指向构建产物 `lib/*.js`（`npm run build` 产出，`npm run check:pack` 逐条真加载验证）。

### 装进 profile（源码方式 / 开发用）

仓库必须放在 **Windows 能访问的路径**（host 半在 Windows 跑，WSL 侧会经 `/mnt/<盘符>` 读同一份源码）：

```powershell
git clone https://github.com/mozhuanzuojing/dsh-remote-wsl.git D:\tools\dsh-remote-wsl
```

在 `%USERPROFILE%\.dsh\profiles\<profile>\package.json` 里改两处（**保留原有条目**）：

```json
"dsh-remote-wsl": "link:D:/tools/dsh-remote-wsl"
```

```json
"dsh-remote-wsl"
```

第一处加进 `dependencies`；第二处追加到 `dsh.profile.bundles` 末尾。以本机 `desktop` profile 为例，形如：

```json
{
  "dependencies": {
    "dsh-remote-wsl": "link:D:/tools/dsh-remote-wsl"
  },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-remote-wsl"]
    }
  }
}
```

> 实际使用时应保留你 profile 里已有的 base / web-app 等 bundle，不要只留这三项。

`link:` 依赖需要由 package manager **物化**成 profile 里的 `node_modules` 链接（profile 的 `node_modules/.pnpm/lock.yaml` 会记下这条 link）。所以正确顺序是：

1. 重启 DSH Desktop，让宿主在启动时把 profile 依赖装好；
2. 确认链接真的建出来了：`Get-Item "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-remote-wsl"` 应指向你 clone 的目录；
3. 只有第 2 步仍不存在时，才手工补一个等价的 junction 兜底：

```powershell
$repo = 'D:\tools\dsh-remote-wsl'
$link = "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-remote-wsl"
if (-not (Test-Path $link)) {
  New-Item -ItemType Junction -Path $link -Target $repo | Out-Null
}
```

重启后新开会话，让 agent 调一次 `wsl_status`：返回里应有 `plugin: dsh-remote-wsl@<version>`、发行版、版本与守护状态；左侧栏「插件」下应出现「WSL 工作区」。

**装不上时按这个顺序查**（桌面 GUI 看不到 stderr，插件加载失败不会弹窗）：

- `<profile>/node_modules/dsh-remote-wsl` 是否存在并指向仓库 —— `link:` 没被物化是第一位原因；
- 宿主启动日志里的 `skippedBundles` / 插件加载错误 —— bundle 行包名写错时插件**根本不会加载**；
- 再重启一次 DSH（host 半改动必须重启；只有 client 改动：`npm run build` 后刷新页面）；
- 不要用 `dsh --profile desktop --dump-config` 验证：`desktop` profile 由 Electron 独占，CLI 会直接拒绝（`profile "desktop" is managed exclusively by the Electron application`）。

### 升级 / 回滚 / 卸载

**版本 = 提交**：`git -C D:\tools\dsh-remote-wsl rev-parse --short HEAD`；运行时 `wsl_status` 会打印
`plugin: dsh-remote-wsl@<package.json 版本>`（自 0.1.1 起）。出问题时先记下这两个值，否则无法定位到改动。

升级：

```powershell
git -C D:\tools\dsh-remote-wsl pull --ff-only
# 重启 DSH Desktop（host 半代码在启动时加载；client 改动：`npm run build` 后刷新页面）
```

回滚到任意提交（`link:` 安装意味着工作树就是运行中的代码）：

```powershell
git -C D:\tools\dsh-remote-wsl checkout <commit>
# 重启 DSH Desktop
```

卸载：

1. 先结束远端会话（可选，避免留下运行中的守护）：`wsl_daemon action=stop all=true`；
2. 从 profile 的 `package.json` 里删掉 `dsh-remote-wsl` 依赖与 `dsh.profile.bundles` 中的那一行；
3. 删掉 `node_modules\dsh-remote-wsl` 链接/junction，重启 DSH；
4. 可选清理 WSL 侧状态目录 `<wslHome>/.dsh/remote-wsl`（元数据/日志）与 `/tmp/dsh-rwsl-*` 残留。


### 配置

**默认就是零配置**：`distro` / `wslHome` / `cwd` 的默认值都是空 = **自动探测**（0.3.3 起；旧版本默认写死作者机器的 `debian-u8-1` / `/home/g`，换机器就报「未知发行版」）：

1. `distro` ← `wsl -l -v` 里 NAME 列带 `*` 的**默认发行版**（没有 `*` 行就留空，**不会**拿"唯一那个"猜）；
2. `wslHome` ← 该发行版登录用户的 `$HOME`（`wsl -d <distro> --exec sh -c 'printf %s "$HOME"'`，`sh` 不行再试 `bash`）；
3. `cwd` ← 跟随 `wslHome`。

探测只在**没有显式配置**时发生（一次 `wsl -l -v` + 一次 `$HOME`，实测本机 ~156ms；两次各有 8s / 10s 上限 —— WSL 卡死时启动最多多等 18s，不会无限挂）。结论（**成功与失败都**）按进程缓存：改 `wsl --set-default`、或修好 WSL 之后，默认要**重启 DSH** 才会重新探测（也可以直接显式配置跳过探测）。

> **0.3.5：探测失败可以在会话内救回来（A-P2-E）**：如果 DSH 启动那一刻 WSL 冷启动/卡住导致首次探测失败，不必重启 DSH —— 调用
> `wsl_status({ redetect: true })` 会清掉进程内缓存、按**显式配置原值**重探一次，并**原地**写回配置（`wsl_exec` / `wsl_agent` / 面板立即生效）。
> 显式配置的 `distro` / `wslHome` / `cwd` 永远不被覆盖。**边界（如实说）**：执行主机在启动注册时固定 handle / 显示名，exec-host 传输与 `wsl_exec`/`wsl_agent` 读取同一份 config；重探后若换了发行版，面板/新会话使用的 handle 会按新发行版计算，需**重启 DSH** 让注册重新对齐。普通 `wsl_status` 调用**不会**触发重探（保持只读/廉价），只在失败时输出提示。
> 注意第 2 步在发行版**未运行**时会被 WSL 拉起（WSL 自身行为：任何 `wsl -d` 都会）—— 想连这一步都避免，就显式配置。

显式配置**永远优先**（此时一个 `wsl.exe` 都不会起）。要显式指定，先查本机的值：

```powershell
wsl -l -q
$distro = 'Ubuntu-24.04'   # 换成 wsl -l -q 里的名字
wsl -d $distro --exec bash -lc 'echo $HOME'
```

然后写进 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`（保留该文件已有内容）：
```yaml
- id: remote-wsl
  config:
    distro: Ubuntu-24.04   # wsl -l -q 里的名字
    wslHome: /home/you     # 发行版里的 $HOME
    cwd: /home/you
    dshVersion: ''         # 空 = 跟随桌面版本
```

探测失败时**不猜、不回落到作者机器的值**：工具会直接返回可操作报错，`wsl_status` 也会把它标成 `target ⚠️: remote-wsl: 未能自动探测到 WSL 默认发行版…请在 cordis.patch.yml 里显式配置 distro`。

> **0.3.3 升级提示（`cwd`）**：显式配了 `wslHome`、但没配 `cwd` 的用户，有效 cwd 现在**跟随 `wslHome`**（旧版固定 `/home/g`）。若旧守护报告的 cwd 与新的不同，会被判为结构性不兼容 ⇒ 需要 `wsl_daemon action=restart` 一次（该动作会丢当前会话上下文）。显式写上 `cwd` 可保持原样。

> **0.3.4 升级提示（`provider` / `model`）**：守护现在会在 `meta` / `hello` / `status` 三处上报**实际生效的** `provider` / `model`，宿主复用守护前会核对：不一致 ⇒ 结构性不兼容、明确要求 `wsl_daemon action=restart`（不再静默沿用旧 provider —— 那正是上一轮"配置改了像没改 / 401"的根因）。**旧守护（0.3.4 之前）不上报这两个字段** ⇒ 宿主只能给 soft 提示（`daemon route: ⚠️ 守护没有上报实际 provider/model`），restart 一次后即可核对。`wsl_daemon status` / `wsl_status` 里的 `provider=` / `model=` 是"实际在跑的那一个"，不要凭配置文件推断。协议版本随之到 **v3**。

常用配置键：

| 键 | 默认 | 作用 |
|---|---|---|
| `distro` / `wslHome` / `cwd` | 空 = **自动探测** | 目标发行版、WSL 家目录、远端 agent 的默认工作目录 |
| `provider` / `model` | `deepseek-official` / `deepseek-flash` | 远端 agent 用的 provider 与模型 id（以 WSL 侧 dsh 的 provider catalog 为准，例如 `commandcode` + `deepseek/deepseek-v4.1-flash-fast`）。**守护是常驻进程：改完必须 `wsl_daemon action=restart` 才生效**；0.3.4 起复用前会核对，不一致直接报错并提示 restart |
| `profile` | `sdk` | WSL 侧 dsh 的 profile（守护据此装载插件集）。变更同样需要 `wsl_daemon action=restart` |
| `backend` | `daemon` | `daemon` = 运行时由 WSL 常驻守护持有；`in-host` = 旧形态逃生舱（关客户端即丢会话） |
| `commandPolicy` | `standard` | `standard` = `wsl_exec` 的危险命令需宿主审批；`off` 只能由操作者显式关闭，Agent 不可改。官方 `bash` 的权限由官方 sandbox/审批策略管 |
| `daemonPort` | `8731` | 守护槽位/端口；WSL 侧被占则 +1，Windows 侧被占则换端口重试 |
| `daemonIdleMs` | `1800000` | 空闲回收，到期即丢上下文 |
| `daemonLingerMs` | `600000` | 无 key 且无客户端时的自退闸门；有会话不触发 |
| `daemonQueueLimit` | `4` | 同 key 并发 prompt 的等待位上限，超出明确拒绝 |
| `useShellEnvironment` | `true` | 把 WSL 登录 shell 环境注入**常驻进程**（`wsl_agent` 的守护后端 / `wsl_open_ui` / in-host）；一次性 `wsl_exec` 不注入。改了它需要 `wsl_daemon action=restart` 才对已运行的守护生效 |
| `backgroundWarm` | `true` | 版本漂移时后台预热，不阻塞当前调用 |
| `webPort` | `3082` | `wsl_open_ui` 在 WSL 里起的 web 端口 |
| `proxyPort` | `9910` | 宿主代理探测端口 |
| `dshVersion` | `''` | 空 = 跟随桌面；也可钉死某个版本 |
| `execHost` | `true` | 是否把本发行版注册为 DSH 官方执行主机（需要宿主启用 exec-host bundle + `ctx.execHosts`；DSH ≥ 0.4.0-alpha.1 实测）。这是唯一 WSL 执行路径；`false` = 明确关闭 WSL 执行（没有旧路线可回退） |
| `autoHost` | `true` | 启动空白 UNC 会话自动用 `execHostPolicy` 选 WSL 主机（`false` 只保留手动选择或面板建会话） |
| `execHostHandle` / `execHostDisplayName` | 空 | 主机标识 / 选择器显示名；空 = `wsl-<distro>` / `WSL · <distro>`。handle 与其他提供方冲突时只记 startup.log，不冒泡 |
| `execHostNode` | 空 | WSL 侧 node 命令或绝对路径；空 = 在补了 `~/.local/bin` 与 mise shims 的 PATH 上解析 `node` |
| `execHostRipgrep` | 空 | WSL 侧 ripgrep 绝对路径；空 = 先 `~/.local/bin/rg`，再 PATH 上的 POSIX `rg`。找不到时 grep/glob 在主机上明确失败 |

## 使用

| 想做什么 | 怎么做 |
|---|---|
| 让官方文件/搜索/bash 在 WSL 里跑 | 新建会话选 `WSL · <distro>` 主机；或面板「在此目录新建会话」自动选好 |
| 看发行版 / 版本 / 漂移 / 守护 | `wsl_status` |
| 启动时目标探测失败（WSL 没就绪） | `wsl_status({ redetect: true })` 会话内重探一次；若换了发行版，exec-host 注册需重启 DSH 才对齐 |
| 跑一条一次性命令 | `wsl_exec`（`command`、`cwd`、`timeoutSec`） |
| 跑长任务 / 后台任务 | 用 `wsl_exec` 时不要依赖普通 `&` 或裸 `setsid`；用 `nohup ... > /tmp/x.log 2>&1 < /dev/null &`、`setsid -f ...` 或 `systemd-run --user --collect ...` 并把日志写文件（2026-10-30 实测普通 `&` 会在包装层退出后被回收） |
| 让 WSL 里的 agent 做多轮 | `wsl_agent`（`task`、`followUps`、`key`、`cwd`） |
| 关掉客户端后继续 | 同上；重新打开后保持 `key` 与 `cwd` |
| 结束远端会话 | `wsl_daemon action=stop`（或 `restart` 换版本） |
| 打开 WSL 里的 Web UI | `wsl_open_ui`（`port` 默认 3082，`open=false` 只起服务） |
| 桌面升级后对齐版本 | `wsl_sync_version`（可 `warm=true`）→ `wsl_daemon action=restart` |
| Windows / WSL 路径互转 | `wsl_path`（`direction=both` 默认） |
| 浏览 / 打开 WSL 目录 | 左侧栏「WSL 工作区」 |

这些工具是给模型用的：你直接在会话里描述任务，或显式点名工具；下面的例子是显式写法。

### 持久任务

```text
调 wsl_agent，key=release，task="检查 /home/you/project 的构建，失败就修到通过"
```

关闭客户端不会结束它。下次在同一个 profile / 同一份 daemon 配置下（同一个 `daemonPort`），用同一个 `key=release` 和同一个 `cwd` 继续；换了 `cwd` 会开新会话（守护按 `key+cwd` 分运行时）。要立刻结束用 `wsl_daemon action=stop`。

### 一次性命令

```text
调 wsl_exec，command="git -C /home/you/project status --porcelain"
```

超时默认 120 秒；脚本按 `set -uo pipefail` 执行。管道读端早退（如 `yes | head -1`）得到 `exit 141` 是 bash 语义，不是插件失败。

### 远程 UI

```text
调 wsl_open_ui，port=3082
```

它在 WSL 里起 `dsh web`，并用带 token 的 URL 开一个 Windows 应用窗口。桌面壳本身仍然不能连远端 host，这是补位而不是等价替换。

### WSL 执行主机（唯一执行路径）

新建会话后，在输入框右侧的主机选择器选 **`WSL · <distro>`**（handle `wsl-<distro>`），再选一个发行版内目录（如 `/home/you/project`）。此后该会话的官方 `read` / `write` / `edit` / `apply_patch` / `grep` / `glob` / `bash` 都在 WSL 内执行；不选 WSL 的会话照本机执行。只有官方支持 exec-host 的工具能跟随主机；终端、diff、文件树等客户端能力的边界见下。

- **面板「在此目录新建会话」**：先登记工作区，再创建标准会话，随后调用官方 `execHostPolicy.setAllowedHosts(session,[host])` 记录允许主机，再 `await execHostPolicy.setCurrentHost(agent,host)` 选中 WSL 主机和发行版目录；只有切换成功才返回 `hostApplied: true`（失败时回滚允许列表为本机）。旧 WSL preset 已删除，不再有降级重试。
- **自动选主机（autoHost）**：cwd 是本发行版 UNC 路径、尚未记录执行主机选择的会话由 `src/host-route.ts` 调用 `execHostPolicy.setAllowedHosts` + `setCurrentHost`：新会话（source=startup）一律可自动选（**preset 不阻止**；DSH 默认会给 header 写 `agentPreset:"standard"`，不再把它误当用户显式选择）；重启恢复的空白会话（无 turn）也会补选；旧 `wsl`/`wsl-*` 会话任意 source 都迁移。已选执行主机、别的发行版、非 UNC 路径、已有 turn 的普通恢复会话不覆盖。 **子 Agent / workflow 子会话**：官方 exec-host 默认不继承父会话主机选择；本插件对 `header.origin="subagent"` 且带 `parentSession` 的子会话，读取父会话的 `execHostPolicy.currentHost(parent)`，只要父会话选的是本插件的 WSL 主机，就把同一 `host/cwd` 设置到子会话（不要求子会话 cwd 是 UNC，也不依赖它是 startup/resume）。父会话未选主机或选了别的 host 时，继续走原有 UNC/空白规则。
- **客户端 UI 跟随执行主机（0.15.2，2026-12-18 三审修复）**：
  - **文件面**：`src/client-host-aware.ts` 包装官方 `workspaceFiles` 的 `read/readBytes/stat/list/search/changes`。对 `workingDirectory.host` 是本插件 WSL handle 的会话（live 走 `sessions.get`；冷/历史会话走 `sessionPersistence.stat` 的 header + `sessionProjections` 缓存里的 `workingDirectoryHost`），通过 Cordis `symbols.original` 取 raw service，用带 `this.ctx.fs`/`get("subprocess")` 覆盖的 raw `this` 调官方 WorkspaceFiles；`read/stat/list/readBytes/search` 的嵌套 helper 都走官方 `ExecHostFiles` 与 WSL `rg`，不会因 traceable shadow 掉回本地 fs。可见路径空间保持客户端从会话投影拿到的 UNC/本地 cwd；`changes` 约 1s 轮询目标自身和目录直接子项的版本（目录里已有文件内容变化也能刷新），只把明确的 `FS_NOT_FOUND`/`ENOENT`/`ENOTDIR` 当 absent。二进制 range 只经官方 `ExecHostFiles.readBytes` 后切片，超过官方消息上限时原样报 `FS_TOO_LARGE`，不再回退 daemon。
  - **终端**：`src/terminal-host-aware.ts` 包装 `environment/shells/userLaunch/agentLaunch`。用户终端的 cwd、`/bin/bash` 与 `/bin/sh` 列表/标题跟随 WSL 主机，并通过 env 上的进程内 Symbol 上下文传给 `subprocess-bridge`；bridge 只改写带该上下文（或旧 UNC 兜底且非 Agent 标记）的调用，`/bin/sh` 实际启动 `sh`。官方 Agent 终端（`DSH_SHELL=1`/`DSH_PTY_SESSION_ID`）不再被改成 unsandboxed WSL bash：`danger-full-access` 跟随 WSL，`workspace-write`/`read-only` 明确报错让模型改用官方 bash。宿主查询抛错会写 startup.log 并回落宿主实现（不静默）；restore 删除包装恢复原型方法。
  - **git/diff**：`subprocess-bridge` 对 live WSL host 会话的本地 visible cwd 做 git discovery/snapshot 改写：整条 git 命令进 WSL 主机；discovery 输出按参数分流——`--show-toplevel` 映射回 visible 坐标（决定 changedFile 显示与相对路径），`--absolute-git-dir` / `--git-path` 映射成 `\\wsl.localhost\<distro>\…` UNC（官方 recorder 用宿主 `node:fs` 读 `gitDir/index`，UNC 才是真实可达路径）。`GIT_*` 环境值在 visibleRoot 下的路径回 hostRoot、UNC→Linux、盘符→/mnt；`/mnt` 工作区仍优先宿主 git。同一 cwd 同时被本地会话使用时保守不改写。
  - **文件工具 whole-file capture（0.15.2 新增）**：`src/remote-changes.ts` 让官方 `workspaceChanges` 的 file-capture 也覆盖 WSL `exec.host` 的 write/edit/delete 工具：根部 `tools/pre-execute` 以 `prepend` 抢在官方监听器前，仅对 `exec.host.id` 是本插件 handle 的调用临时把 `exec.host` 置空、`next()` 返回后立即恢复（让官方 recorder 登记这次调用；工具执行时 host 已恢复）；根部 `fs.processPath` 对 `ExecHostFiles` 的 `targetKey`（`handle\0/home/...`）返回 UNC 路径，官方 `captureFile` 据此在 before/after 读取真实文件，summary/diff/hunks 仍由官方 recorder 生成。**边界**：bash 里做的改动仍只由 git 快照覆盖（与官方本机行为一致）；本地 Windows cwd 但手工切 WSL 主机的会话里，capture 记录的绝对路径是 UNC（`changedFile` 会显示为绝对 UNC；git 已列出的同名文件可能另有一条相对路径记录）；拖拽/附件/原生打开仍按宿主既有桥；文件树显示的根路径仍是会话投影的本地 cwd，内容/操作来自 WSL。
- **实现**：`src/exec-host-wsl.ts`（transport / 注册 / 上传 / 配置）+ `src/exec-host-wsl-relay.ts`（WSL 内侧 relay 与 V8 帧转码）。首次连接把当前安装的官方 `dsh-exec-host/daemon.js` 与 relay 上传到 `~/.cache/dsh/remote-wsl/exec-host/`（sha256 校验后原子 mv）；连接命令是 `wsl.exe -d <distro> --cd <home> --exec bash -c '… node relay-….js daemon-….js serve --stdio …'`，不经过 sshd / 密钥 / 主机指纹。
- **为什么有 relay**：DSH 0.3.0-rc.3 的 exec-host 帧是 `4 字节大端长度 + node:v8`。实测本机 Desktop 宿主 Electron Node 24.22.3（V8 15.2-electron）序列化的字节，WSL 标准 Node 26.13.1（V8 14.6）读不了；relay 把每帧的值换成带类型标签 JSON，两端各自用本机 V8 重新序列化，**官方 daemon 与协议语义不变**。上游线格式如果统一后可删除 relay。
- **Windows 上的官方 bash**：DSH 官方 standard preset 在 win32 把 `tool-bash` 禁用、只挂 `tool-pwsh`，而 `tool-pwsh` 不支持执行主机 ⇒ 选中 WSL 主机后原本没有官方 shell 工具（真实会话 `session-536f` 调用 `pwsh` 得到 `HOST_UNSUPPORTED`）。本插件现在从当前 DSH 安装动态解析并挂载**官方 `@deepseek-ai/dsh-tool-bash`** 到根工具层（不复制实现）：WSL 主机会话里它就是官方 bash（沙箱/bwrap、后台任务、升权策略都是官方的）；本机 Windows（`exec.host` 未设置）由 `tools.guard` 明确拒绝，提示改用 `pwsh`；同时注入 system prompt 上下文告诉模型 WSL 会话用 `bash` 而不是 `pwsh`。这是官方工具，不计入下面 11 个插件工具。
- **本地限定工具屏蔽**：WSL 主机会话隐藏不会跟随执行主机的工具（`host === undefined`，如官方 `pwsh`、Windows 侧 MCP 的 `u8kit_encrypt`）。`src/host-tool-mask.ts` 监听 `agent/created`、`agent/disposed`、`session/event` 的 `workspace-root/change` 与 `tools/change`，用官方 per-Agent `agent.ctx.tools.restrict({ deny })` 在会话当前主机是本插件 WSL handle 时隐藏；切回本地或 Agent 销毁即撤销，运行期新注册的本地限定工具并入已 deny 集合（只增不减，避免被自家 restriction 过滤后的可见列表抖动）。只隐藏、不跨主机调用：Windows 侧 MCP 工具拿不到 WSL 路径，仍需在本地会话使用。**边界**：PTC preset 的根只暴露 `run_code`，`tools.getAll(agent)` 枚举不到程序内绑定，因此 PTC 会话不做 deny（只靠系统提示词约束）；标准等 native 工具根会话覆盖。另：official bash guard 现在读取会话当前主机，在“仍选 WSL 但本次没有 `exec.host`（执行主机重载/尚未就绪）”时如实说明是路由未就绪、不再断言“会话在 Windows”，并写 `startup.log`。
- **插件工具**：`wsl_status` / `wsl_doctor` / `wsl_exec` / `wsl_agent` / `wsl_daemon` / `wsl_open_ui` / `wsl_sync_version` / `wsl_path` / `wsl_grep` / `wsl_glob` / `wsl_tools` 全部带 `host: 'independent'`，在 WSL 主机会话中仍可调用；它们走 Windows 侧 wsl.exe 或常驻守护，不经过 exec-host。`wsl_grep` / `wsl_glob` 是插件自有的显式搜索入口（本地会话或特殊需要时用），不是官方 `grep`/`glob` 的第二实现。旧 preset 专属的 `grep` / `glob` 不再注册；`wsl_tools` 已搬到根插件作为 `host: independent` 工具。
- **bwrap**：WSL 里没有 `bwrap` 时，exec-host 的受限 `bash`（workspace-write/read-only）会明确返回 `SANDBOX_UNAVAILABLE`；文件读写/编辑/围栏不受影响。**一键无 sudo 准备**：`wsl_tools({ action: "install", tool: "bwrap" })`（别名 `bubblewrap`）在 WSL 里先查 `/usr/bin`、`/bin`、`/usr/local/bin`、`~/.local/bin`；已有则直接报告，没有则 `apt-get download bubblewrap` → `dpkg-deb -x` → 安装到 `~/.local/bin/bwrap`（固定脚本、不调用 sudo、不执行 `apt-get update`；仅 Debian/Ubuntu 系有 apt-get/dpkg-deb）。失败会回显退出码/stderr 与手动命令。`wsl_tools({ action: "list" })` 也会显示 bubblewrap 状态。`wsl_doctor` 的 `exec-host 沙箱（bubblewrap）` 检查只读查 `/usr/bin`、`/bin`、`/usr/local/bin` 与 **`~/.local/bin/bwrap`**。安装：有 sudo 用 `sudo apt-get update && sudo apt-get install -y bubblewrap`；无法 sudo 时（Debian 13 / WSL2 实测，需 unprivileged userns）：`cd /tmp && apt-get download bubblewrap && mkdir -p /tmp/bw && dpkg-deb -x bubblewrap_*.deb /tmp/bw && install -D -m755 /tmp/bw/usr/bin/bwrap ~/.local/bin/bwrap`。exec-host 启动时 PATH 已前置 `~/.local/bin`；插件不自动跑 sudo。
- **已删除的旧路线（0.15）**：WSL 执行世界的 preset 隔离语义、自研 `ctx.fs` provider（`fs-provider`）、自研 `ctx.shell` provider（`shell-provider`）、标准 preset 的 UNC 写桥（`fs-unc-bridge`）、`world-route` preset 选择、`preset-parity` 门禁。`wsl` / `wsl-*` preset id 只保留**兼容别名**（`src/preset-alias.ts`：与对应基础 preset 完全相同的标准工具，不替换任何 provider；`host-route` 在旧会话恢复时自动 `toolExecHosts.set` 选 WSL 主机）。迁移设计见 [docs/2026-12-17-single-exec-host.md](docs/2026-12-17-single-exec-host.md)。
- **还能跨侧访问**：WSL 主机会话可通过 `/mnt/d` 访问 Windows 卷（9P 慢路径，推荐 Windows 数据用本机会话）；Windows 本机会话仍可用 `wsl_exec` / `wsl_agent` / `wsl_grep` / `wsl_glob`。**不再有按路径自动切换的 fs provider**：数据在哪侧，先选对应的执行主机。

## 数据存在哪里

- **Windows 侧配置**：`%USERPROFILE%\.dsh\profiles\<profile>\package.json` 与 `cordis.patch.yml`。
- **Windows 侧诊断**：`%USERPROFILE%\.dsh\remote-wsl\startup.log`（exec-host 注册 / 启动诊断，宿主侧写入）。
- **WSL 侧状态目录**：`$wslHome/.dsh/remote-wsl/`
  - `daemon.<slot>.json` / `daemon.<slot>.token`（0600，按槽位分文件）
  - `daemon.log`（**生命周期**：启动/自退/拒绝，256KB 回卷）、`ops.log`（**逐请求** `recv op=…`，1MB 回卷；数 RPC 看这个）、`launch-stderr.log`、`launch.<slot>.sh`（一次性启动脚本，正常启动后清理）
- **面板最近目录**：浏览器 `localStorage['dsh-remote-wsl.recent']`（按发行版分组，最多 8 条）。
- **WSL 版本 pin**：`$wslHome/.dsh/.desktop-version-pin`。
- **凭据**：WSL 的 `~/.dsh/.credentials.yaml`。Windows 的 `%USERPROFILE%\.dsh` 与它是两份独立副本，**不要跨侧复制**。
- **插件版本**：`wsl_status` 打印 `plugin: dsh-remote-wsl@<version>`；准确版本以提交为准（`git rev-parse --short HEAD`）。
- `wsl_open_ui` 的 access token 由工具回复返回；不要把它写进仓库或公开日志。
- **验证产物不入库**（0.1.1 起）：历史上的 `spike/`（探针原始输出、pid/log/token、截图）已从版本库移出，
  只保留在作者本机；可重跑的回归用例改放在 `test/`（见「开发」）。

## 兼容性

- **DSH**：最低要求 **`^0.4.0-alpha.1`**（下限 = 本机实测通过的版本）。唯一执行路径依赖 DSH 的官方 exec-host（`ctx.execHosts` / `ctx.execHostPolicy`，0.4.0-alpha.1 实测）；低于该版本不再声明支持。
  宿主真正执行的兼容门是 **`engines.dsh`**（rc/alpha 语义按 semver 实算，过期不会导致静默禁用）；
  `dsh.compatibility.dshReleases` 只是**声明**、宿主不校验。
- **平台**：Windows + WSL2；macOS / Linux 不适用，WSL1 不支持。
- **Node**：Windows 侧 ≥ 24.22.3（DSH 0.3.0-alpha.1 的硬要求）；**WSL 侧 ≥ 26.13.1**（实测 26.13.1），外加 pnpm（实测 12.6.0）、mise（实测 2026.9.7）。Windows 侧使用 DSH 自带运行时。
- **systemd**：推荐启用；不启用时走兼容回退，可能弹出可见控制台窗口。
- **面板**：中文 / English 跟随宿主语言；320–1280 七档无横向溢出。
- **分发**：npm 包（`main` / `exports` 指向 `lib/*.js` 构建产物）；也可按 `link:` 装进 profile。**发布前必须先 `npm run build`**，否则 `lib/` 缺失会让安装形态加载失败（`npm run check:pack` 就是拦这个的）。

## 已知边界（不假装有）

- **`wsl_exec` / `wsl_agent` 没有统一沙箱**：它们跑在**你自己的 WSL** 里，不受 Windows 侧 DSH 文件策略约束；要隔离请用 WSL 侧手段。官方 `bash` 在 WSL 主机会话里由官方 exec-host sandbox 约束（需要 bwrap）。
- **危险命令门禁（0.15 收窄到 `wsl_exec`）**：`wsl_exec` 会在执行前识别删除、磁盘格式化、容器销毁、部署销毁、Git 破坏性清理、重启/关机等命令，并通过 DSH 宿主审批通道请求操作者确认；无审批通道时**拒绝执行**（fail-closed）。**官方 `bash` 不再经过这层插件门禁**，由官方 sandbox / 宿主审批策略管；`wsl_agent` 是 WSL 内的完整 dsh agent，其生成的命令也不经过这层门禁。不要把 `wsl_agent` 当成受沙箱保护的执行通道。
- **桌面壳不能连远端 host**：`wsl_open_ui` 是补位，不是把桌面壳改成远端连接。
- **SDK 没有 cancel、没有 per-prompt 结果**：放弃一轮 = 结束运行时 = 丢上下文；同 key 并发只能 FIFO + 上限拒绝。
- **内置守护 RPC 的重启恢复**：面板、`wsl_grep`、`wsl_glob` 用的 `wsl-rpc` 在守护元数据缺失或连接被拒/提前关闭时，会清掉 `daemonReady`、重新 `ensureDaemon` 并只重试一次；`timeout` / `error`（含 ECONNRESET）不重发，避免有副作用操作重放。官方 exec-host 的连接由官方 daemon/工具自己管理。
- **超时不会自动重试**：`wsl_agent` 超时（默认 600s）后**不会**自动重发同一个 prompt —— 请求可能已送达并在守护里继续执行，重发会让有副作用的操作跑两遍。先确认远端是否已产生效果，再决定是否重试。守护"半死"（端口可连但不应答）也不会自动重启，用 `wsl_daemon action=restart`。
- **升级后旧守护会继续活着**：守护是 detached 的，宿主升级/重启都不会杀它。`wsl_status` 会显示守护的插件/协议版本；版本不一致时新功能（流式读取、`listDir` 的符号链接语义、**0.2.2 的 `patchText`/`deleteFile`/`moveFile`**、安装校验结论等）在 `wsl_daemon action=restart` 前不可用（状态里会明确告警）。本版协议为 **v4**（在 v3 的守护身份字段之上新增 `fs.patchText` / `fs.deleteFile` / `fs.moveFile` 三个 op），属加法：新宿主仍可复用旧守护，只是新 op 在 restart 前不可用。
- **旧 UNC 写桥已删除**：0.15 起不再给 standard preset 的宿主 `ctx.fs` 打补丁，本机会话里对 `\\wsl.localhost\…` 的 `write`/`edit` 走宿主原生 fs（9P），慢且可能有 DACL/原子写问题；**要稳定访问 WSL 文件，请让会话选择 `WSL · <distro>` 执行主机**（官方 exec-host 在 WSL 内用 node:fs）。Windows 的 `git`/`pnpm` 等写型工具改 ext4 文件仍可能写坏属主/权限；请用 WSL 主机会话或 `wsl_exec`/`wsl_agent`。
- **执行主机只服务配置的一个发行版**（`wsl-<distro>`）；面板可以浏览多个发行版，但切换目标只影响面板请求与守护配置，执行主机不会跟着切（改动发行版后重启 DSH 对齐注册）。
- **`watch` 没有消费方**：官方 exec-host 的文件面没有 watch 消费入口；插件不再提供自研 fs provider；跨 OS 文件事件本就不可靠，别依赖它。
- **自动装工具依赖网络**：从 GitHub Releases 选包，限流时走固定地址兜底；下载后校验 sha256 并**把结论说出来**（`ok`/`pinned`/`unavailable`，不匹配直接拒绝安装）。`unavailable` 表示"上游没给摘要、本次没校验"，不要当成已验证。失败会把原因和手动安装命令附在结果里，不静默降级。
- **版本兼容有两条线**：宿主只看 `engines.dsh`（不满足会拒绝加载，并在 `skippedBundles` / 启动日志里留痕）；
  `dsh.compatibility.dshReleases` 只是给人看的声明，宿主不读。

## 和同类 WSL 插件怎么选

- 要**一次性命令 / 发行版体检 / 侧栏终端**，`dsh-wsl-tool` 一类更直接；要**关客户端不丢的持久会话 + 跨宿主重连**，用本插件。两套名字不冲突（本插件是 `snake_case`），可以并存。
- `dsh-wsl-workspace` / `dsh-plugin-wsl-env` 把 WSL 当**工作区 / 执行环境**；本插件把 WSL 当**远端运行时宿主**。路线互补，不是替代。
- 路径转换两边都有：本插件是 `wsl_path`，`dsh-wsl-tool` 是 `wsl-path`。

## 开发

**构建**：`npm run build` 做两件事 —— ① 把 `src/client/*.ts` 用 `esbuild` 打成单文件 `lib/client.js`；② 把 host 半（`src/` 除 client）用 `tsc -p tsconfig.build.json`（`--noCheck` + `rewriteRelativeImportExtensions`，只转译并把 `./x.ts` 改写成 `./x.js`）转译成 `lib/*.js`。产物**随包入库**，也是 npm 安装形态的唯一入口（`main`/`exports` 全指向 `lib/`）。改 `src/` 后要么 `npm run build`、要么另开一个 `npm run dev`（`tsc --watch`）——**因为 `main`/`exports` 已经指向 `lib/`，宿主不会再直接读 `src/*.ts`**；发布前必须 build：Node 拒绝 `node_modules` 里的 `.ts`，`npm run check:pack` 会把 tarball 解开、逐个 entry 真加载来拦这件事。`src/client/*.ts` 有 tsc 类型检查（`npm run typecheck`），`npm run check` 做零依赖语法校验；无 `@deepseek-ai/*` 运行时依赖。Windows 侧用 DSH 自带 Node 跑 `.ts`（实测 24.21.0）；WSL 侧守护按 `engines.node` 需要 ≥ 26.10。

| 路径 | 作用 |
|---|---|
| `src/index.ts` | 插件入口：注册十一个工具 / 面板数据面 / exec-host WSL provider / 主机自动路由 |
| `src/config.ts` | **唯一一份**默认配置 + `normalizeConfig()` + 目标可用性判据（`targetProblem()`） |
| `src/target-detect.ts` | 零配置目标探测：`wsl -l -v` 的默认发行版 + 它的 `$HOME`（纯函数 + 注入式 probe） |
| `src/distro-table.ts` | `wsl -l -v` 表解析（面板与探测共用一份） |
| `src/register-tools.ts` | 十一个工具的实现（全部 host: independent） |
| `src/tool-catalog.ts` | **工具清单唯一真相源**：banner / README 的"N 个工具"与工具表都由它推导（门禁双向校验） |
| `scripts/banner.ts` | banner 生成器：按事实产出 `assets/banner.svg`；`--render` 光栅化成 `assets/banner.webp`；`--check` 是漂移门禁 |
| `assets/banner.svg` | banner 母版（**脚本生成，别手改位图**） |
| `src/daemon.ts`、`src/daemon-*.ts` | WSL 侧常驻守护、协议、launcher 与生命周期 |
| `src/explorer.ts` | 面板数据面 `POST /remote-wsl/api`（同源 + 硬白名单） |
| `src/open-editor.ts` | VS Code Remote-WSL URI 与资源管理器 UNC 候选纯函数 |
| `src/exec-host-wsl.ts`、`src/exec-host-wsl-relay.ts` | **唯一 WSL 执行路径**：把发行版注册为 DSH 官方执行主机（`ctx.execHosts`）；relay + V8 帧兼容转码在 WSL 侧运行 |
| `src/host-route.ts` | 启动空白 UNC 会话自动用官方 `execHostPolicy.setAllowedHosts` + `setCurrentHost` 选 WSL 主机（`autoHost`） |
| `src/official-bash.ts` | Windows standard preset 只有 pwsh（不支持 exec-host）⇒ 动态挂载官方 `dsh-tool-bash` 到根工具层；本机 Windows 调用由 `tools.guard` 拒绝；注入 WSL 主机会话的 shell 使用提示 |
| `src/wsl-rpc.ts`、`src/fs-rpc.ts` | `wsl-rpc`：宿主到常驻守护的 RPC 客户端（面板 / `wsl_grep` / `wsl_glob`）；`fs-rpc`：守护内原生 fs 执行，仅服务该 RPC，不是 `ctx.fs` provider |
| `src/search-tool.ts`、`src/native-search.ts`、`src/native-mount.ts` | 插件自有 `wsl_grep` / `wsl_glob` 的搜索后端与 `/mnt/<drive>` 原生搜索 |
| `src/command-policy.ts` | `wsl_exec` 的危险命令门禁（官方 `bash` 不再挂它） |
| `src/client/` | client 半源码（TS；含 i18n 与全部 CSS） |
| `lib/client.js` | client 构建产物（esbuild，`npm run build`，随包入库） |
| `lib/*.js` | host 半构建产物（`tsc -p tsconfig.build.json`，随包入库；npm 安装形态的入口） |
| `test/` | 可重跑的回归用例（Node 内置 test runner，直接跑 `.ts`） |
| `scripts/check-syntax.ts` | 零依赖语法门禁（`src` 用 Node type stripping 解析、`client` 用 `node --check`） |
| `assets/` | README 配图：banner、宽态 / 深色 / 窄态 / 头部截图 |
| `docs/` | 契约、设计、评审与先例调研 |
| `spike/verify/` | 作者本机的历史探针与原始输出（**0.1.1 起不入库**，别在别处引用） |

常用命令（Node ≥ 22.6；本机用 DSH 自带 Node 或 WSL 里的 node 均可）：

```powershell
# 语法门禁 + 回归测试（零依赖，不需要 npm install）
node --experimental-strip-types scripts/check-syntax.ts
node --experimental-strip-types --test test/*.test.ts

# 重新生成 banner（改工具数 / DSH 版本后必跑；需要 ego-browser + Pillow）
npm run banner

# 契约门禁（方法表 host≡client、bundle 同步、i18n 中英逐键相等/无重复、静态 t() 键可达、工具清单≡注册≡README 表）
node --experimental-strip-types scripts/check-contract.ts

# 一次性跑完全部门禁（语法 + 契约 + banner + 类型 + 测试）
npm run verify

# 装上 pre-push 钩子（可选：有配置 GitHub 代理时，推送前会探测代理可达性）
npm run hooks
```

`test/` 里除纯函数回归外还有**守护生命周期集成测试**（`test/daemon-integration.test.ts`）：
它用 `process.execPath` 把 `src/daemon.ts` 当子进程拉起（**不能 import** —— 那是可执行脚本），
配 `bind(0)` 的空闲端口与 `os.tmpdir()` 下隔离的 `--state-dir`，真验 hello/token、错误 token 拒绝、
首帧非 hello 拒绝、超大帧拒绝后仍存活、`status`、SIGTERM 清理、二次 SIGTERM、非法参数 fail-fast、
`shutdown` op。用 `--no-provision` 保证**零网络**确定性；跑完不留状态目录、不留守护进程。
Windows 上没有可捕获的 POSIX 信号，所以两条信号用例会**显式 skip**（原因写在输出里），
回收路径由 `shutdown` 那条跨平台覆盖。

守护链路自检（status 不会启动守护；未运行时以非 0 退出是正常的）：

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"

& $node src/selftest.ts status

# 跨进程重连：每次 prompt 都是新进程，同一个 key 仍复用同一运行时
& $node src/selftest.ts prompt rc1 "记住数字 77，只回 ACK"
& $node src/selftest.ts prompt rc1 "刚才的数字？只回数字"
& $node src/selftest.ts stop
```

 > **改 client 的硬规则**：改 `src/client/*.ts` 后必须 `npm run build` 重建 `lib/client.js`（平台按 `lib/client.js` 的 rev 决定浏览器缓存；不重建则仍吃旧产物）节）。

设计取舍：

- **运行时放守护**：宿主可来可走，跨进程/跨宿主复用上下文；代价是空闲回收与显式生命周期。
- **不引 `@deepseek-ai/*` 依赖**：`link:` 安装拿不到依赖，所有服务经 `ctx.get` / `ctx.inject` 读取。
- **脚本落文件再执行**：`pwsh → wsl.exe → bash` 多层会吃引号，base64 内联又会占 stdin；写成 WSL 侧文件两者都躲开。
- **版本 pin 显式**：桌面版本与 WSL 侧不一致时只报警、不自动杀守护，换版本必须显式重启。
- **执行只走官方 exec-host**：WSL 内的文件/搜索/bash 由官方 daemon 用 WSL 侧 node:fs 与本地进程执行；插件不再自建第二套 fs/shell/search provider。常驻守护 RPC 仍服务面板、`wsl_grep`/`wsl_glob` 等 WSL 特有控制面。

验证与设计记录：[docs/](docs/)（契约、面板规格、评审）、[GAP-AUDIT.md](GAP-AUDIT.md)（与 VS Code Remote-WSL 的差距核实）、[docs/2026-10-27-fix-round-3.md](docs/2026-10-27-fix-round-3.md)（v0.3.0：供应链校验接线、F-50/F-32/F-33、listDir 符号链接、守护 EPIPE/死代码、集成测试）、[spike/verify/](spike/verify/)（每轮探针与 REPORT）。

## 更新日志与许可

- **0.17.1（tag `v0.17.1`，2026-12-24，未发布到 npm）WSL 会话隐藏本地限定工具 + bash guard 文案修正**：① 新增 `src/host-tool-mask.ts`：WSL 主机会话用官方 per-Agent `agent.ctx.tools.restrict({ deny })` 隐藏本地限定工具（`host === undefined`，如 `pwsh`、Windows 侧 MCP 的 `u8kit_encrypt`）；监听 `agent/created` / `agent/disposed` / `session/event`（`workspace-root/change`） / `tools/change`，已 deny 集合并集只增不减防抖动，切回本地或 Agent 销毁即撤销；PTC 根只暴露 `run_code` 枚举不到程序内绑定，该边界写日志并只在 README 标注；② `official-bash` guard 拒绝时读取 `execHostPolicy.currentHost`，区分本机 / 其它 host / “仍选 WSL 但 `exec.host` 缺失（重载或未就绪）”，不再误报会话在 Windows，并写 `startup.log`；③ 测试覆盖三态文案、policy 缺失读取失败、限制安装/扩充/撤销/重建、PTC 边界与防重入；④ 全量 409 通过、check / contract / typecheck / build / check:pack 通过。
- **0.17.0（本地 tag `v0.17.0`，2026-12-24，未发布到 npm）DSH 0.4 迁移、入口收敛与目录选择 helper**：① 兼容下限抬到 `^0.4.0-alpha.1`（`engines.dsh` / `dsh.devBaseline` / `dsh.compatibility.dshReleases` 同步，README 与 banner 重建）；② 把 0.3 的 `toolExecHosts` 迁移为官方 `execHostPolicy` + `execHosts`（`setAllowedHosts` → `setCurrentHost`，失败回滚本机允许列表；`host-route` 子会话继承与 `explorer.newSession` 同步）；③ `installExecHostWsl` 拆成 `execHosts` → `subprocess` 两段注入；`official-bash` / `client-host-aware` 在依赖未就绪或官方模块未导出时写 startup.log，不再静默；④ UI 入口收敛：侧栏 `Remote-WSL` + 会话头主机 chip + 会话内唯一 `WSL` 标签，工作台内分「主机总览 / 文件与工作区」；新增只读 `explorer.listHostDir`（WSL 内只读 Node 扫描、1000 项截断标记、AbortSignal 取消）加速目录选择；⑤ 删除 DSH 0.4 已移除的 `Workspace.path` 读取（只保留 `workspaceId` 存在性校验）并加 0.4 Workspace 形态回归测试。验证：`npm run verify` 全绿（406 tests / 398 pass / 8 skipped / 0 fail）；重启 DSH 后实机确认 `exec-host-wsl 已注册`、`official bash 已挂载`、`官方 workspaceFiles 已包装`。
- **0.16.0（本地 tag `v0.16.0`，2026-12-22，未发布到 npm）Remote-WSL 主机工作台与共享新建会话编排**：新增 `WSL 主机` 视图与会话头主机 chip（portal 弹层、焦点/Esc 处理），真实读取 `explorer.snapshot` 分层展示目标 WSL、常驻守护、环境对齐与只读诊断；停止/重启守护走确认层并按活跃会话数说明影响；`stop` 返回 `ok:false` 不再误报成功；刷新失败保留旧快照但显示 stale 提示与重试；daemon/drift/verdict 改为显式三态，缺字段显示未知并隐藏依赖确定状态的动作；诊断逐项补读屏状态、中性字形与 12px 字号；旧资源管理器保留为独立视图 `remote-wsl-explorer`；`wsl-session.ts` 统一新旧入口的新建 WSL 会话编排（重试成功清空旧 `openError`，失败按 `opened:false/openError` 如实回传）。验证：`npm run verify` 全绿（390 tests / 382 pass / 8 skipped / 0 fail）；隔离 DSH Web 实例上的最终真实页面回归覆盖主机页、诊断、刷新失败、停止确认、`ok:false`、未知字段及新建会话三种 mock 结果，输出 `ALL_FINAL_UI_CHECKS_PASSED` 与 `NEW_SESSION_UI_CHECKS_PASSED`。
- **0.15.2（已发布到 npm、tag `v0.15.2`，2026-12-18）三审修复**：① 官方 `workspaceChanges` 对 `exec.host` 工具的 whole-file file-capture 通过 `src/remote-changes.ts` 补齐（pre-execute 临时隐藏 exec.host + 根 fs.processPath 把远端 targetKey 映射 UNC，summary/diff 仍由官方 recorder 产出）；② git session-host 路由 discovery 输出按参数分流（toplevel→visible，gitDir/objects→UNC），GIT_* env 在 visibleRoot 下回 hostRoot，修复 host 侧 `copyFile(gitDir/index)` 与 alternate objects 指向本地旧目录的问题；③ 文件面支持冷会话（sessionPersistence + sessionProjections 的 workingDirectoryHost）；④ host-route 支持注入 logger，测试不再污染真实 `~/.dsh/remote-wsl/startup.log`；⑤ subprocess-bridge / terminal-host-aware 查询抛错写 startup.log 不静默；terminal 包装 restore 删除自有包装恢复原型方法；⑥ 陈旧模块注释更新，新增单测与真实 Electron/WSL harness（真实官方 workspaceChanges 对 WSL 非 git 目录的 before/after capture→summary→diff 通过）。
- **0.15.1（已打 tag `v0.15.1` 于 `4177ea3`，尚未发布到 npm）补齐两个 P1**：无 sudo 准备 bubblewrap：`wsl_tools({action:"install",tool:"bwrap"})` 查已有路径后从发行版 apt 包解出二进制到 `~/.local/bin/bwrap`（固定脚本、不自动 `apt-get update`、有手动回退），`wsl_tools(action:"list")` 与 `wsl_doctor` 提示同步。多代理主机继承：`host-route` 对 `header.origin="subagent"` 子会话读取父会话的 `toolExecHosts` 选择并设置同一 WSL host/cwd，覆盖父会话手工选 WSL 而子会话 cwd 仍是 Windows 路径的情况；新增单测（真机 subagent 验收待做）。 **客户端 UI host-aware（开发中）**：`workspaceFiles` 文件树/预览/搜索/自动刷新改为官方 `ExecHostFiles` + 官方 WorkspaceFiles 方法（通过代理 this 换 fs/subprocess），`terminalController` 的 cwd/shell 列表跟随 WSL 主机，`subprocess-bridge` 按 `DSH_SESSION_ID` 路由终端；真实 WSL harness 验证了远端 `ExecHostFiles` 的 resolve/listDir/stat/readByteRange/streamText 与 WSL rg。 **评审修复（2026-12-18）**：workspaceFiles 改用 Cordis raw service 的 this，修复 traceable shadow 使嵌套 helper 回退本地 fs；stat/read 错误不再伪装成 absent，readByteRange 删除 daemon 回退；终端用户/Agent 终端分流、`/bin/sh` 生效，Agent 终端全权限跟随 WSL、受限模式明确拒绝；git discovery/snapshot 对本地 cwd 的 WSL 主机会话进 WSL 并映射输出；host-route 支持冷父会话投影缓存、set 失败回退 UNC、日志写 startup.log；changes 轮询目录直接子项并复用 parseWslUncPath；补真实 Cordis traceable、错误路径和 git 路由单测。
- **0.15.0（已打 tag `v0.15.0`，尚未发布到 npm，2026-12-17～18）只保留官方 exec-host 一条 WSL 执行路径**：自动选主机修正：DSH 默认 `header.agentPreset:"standard"` 不再阻止 `autoHost`（真实新会话 `session-536f` 未选主机暴露）；恢复的空白 UNC 会话也补选；旧 preset 别名注册等待基础 roster 就绪（消除启动竞态）。用户本地 `bwrap`（`~/.local/bin/bwrap`）纳入 `wsl_doctor` 检查与安装建议。Windows 官方 bash 补齐：standard preset 在 win32 只有 `tool-pwsh`（不支持 exec-host），真实会话 `session-536f` 自动选主机成功后调用 `pwsh` 报 `HOST_UNSUPPORTED`。新增 `src/official-bash.ts`：从当前 DSH 安装动态加载并挂载官方 `@deepseek-ai/dsh-tool-bash`（不复制实现），本机 Windows 调用由 `tools.guard` 拒绝、WSL 主机会话走官方 exec-host/bwrap；并注入 system prompt 提示模型在 WSL 会话用 `bash`。**2026-12-18 真实 UI 验收**：`session-536f` 自动选中 `wsl-debian-u8-1`（`workspace-root/change` host/cwd 正确）；第二轮模型直接调用官方 `bash` 执行 `uname -a` 成功（`meta.cwd=/home/g/project/OpenAPI-Gateway`），不再先撞 `pwsh`/`HOST_UNSUPPORTED`，也不退回 `wsl_exec`。`bwrap` 已装用户目录，harness 实测 `sandbox.runners=["bwrap"]`、`workspace-write` bash 成功。旧 WSL 执行世界整体移除——删除 `src/preset.ts` / `variants.ts` / `variant-register.ts` / `preset-parity.ts` / `world-route.ts` / `fs-provider.ts` / `fs-unc-bridge.ts` / `shell-provider.ts`，以及对应的旧测试与 preset 对读门禁；旧 `wsl` / `wsl-*` preset、自研 `ctx.fs` / `ctx.shell` / 搜索工具、UNC 写桥不再存在。新架构：`exec-host-wsl` 注册进官方 `ctx.execHosts` 是唯一 WSL 执行面（官方 `read/write/edit/apply_patch/grep/glob/bash` 经 relay 在 WSL 内执行）；`src/host-route.ts` 对启动空白 UNC 会话自动调用官方 `toolExecHosts.set`；面板新建会话改走「标准会话 + `toolExecHosts.set`」，返回 `hostApplied/host/hostCwd` 事实字段（无 toolExecHosts / 主机未注册明确报错，不再降级到 preset）。十个插件工具全部标记 `host: 'independent'`，在 WSL 主机会话仍可调用；`wsl-rpc.ts` 接管原 `fs-provider` 里的守护 RPC 客户端，服务面板与 `wsl_grep`/`wsl_glob`；`wsl_tools` 从旧 preset 搬到根插件（`host: independent`），旧 preset 专属的 `grep`/`glob` 注册移除。配置移除 `worldRoute` / `shellTimeoutMs` / `shellMaxTimeoutMs` / `shellMaxOutputBytes` / `shellGraceMs` / `readTextMaxBytes`，新增 `autoHost`（默认 true）；新增 `src/preset-alias.ts`：为旧 `wsl` / `wsl-*` 会话 id 注册与基础 preset 同构的无隔离兼容别名（不是第二套执行世界），恢复时由 host-route 自动选 WSL 主机；DSH 兼容下限抬到 **`>=0.3.0-rc.3`**（官方 exec-host API）。`wsl_exec` 危险命令门禁保留；官方 `bash` 的权限改由官方 sandbox/宿主策略管（旧 `wsl-command-policy` 不再挂到它，迁移前已明确）。设计、删除清单与验证证据：[docs/2026-12-17-single-exec-host.md](docs/2026-12-17-single-exec-host.md)。
- **0.14.0（已发布到 npm，tag `v0.14.0`，2026-12-17）WSL 成为 DSH 官方执行主机**：根插件新增可选 `execHost`（默认 true）——在宿主启用 `@deepseek-ai/dsh-client-ui-exec-host`（`ctx.execHosts`）时注册 `wsl-<distro>` 执行主机；`wsl.exe -d <distro> --exec node relay.js daemon.js serve --stdio` 启动官方 `@deepseek-ai/dsh-exec-host/daemon.js`，官方 `read/write/edit/apply_patch/grep/glob/bash` 在 WSL 内执行（文件规则、围栏、搜索、bash 回收复用官方实现）。新增 `src/exec-host-wsl.ts`（transport/注册/上传/配置）与 `src/exec-host-wsl-relay.ts`（WSL 侧 relay + 帧转码）：本机实测 DSH Desktop 的 Electron Node 24.22.3（V8 15.2-electron）与 WSL 标准 Node 26.13.1（V8 14.6）之间的 `node:v8` 协议帧互相读不了（标准 Node 24↔26 可互通；官方 SSH provider 在 Desktop 同理会失败），relay 把每帧的值以带类型标签 JSON 中转、两端各自 V8 重新序列化，不改官方 daemon/协议语义。配置 `execHostHandle/execHostDisplayName/execHostNode/execHostRipgrep`；`execHost: false` 完全回退。`wsl_doctor` 新增只读的 `exec-host 沙箱（bubblewrap）` 检查（缺时 warn + `sudo apt-get update && sudo apt-get install -y bubblewrap`；不影响文件工具）。验证：新增 18 条单测（exec-host transport/relay + doctor bwrap），全量 `npm test` 400 / 387 pass / 13 skip / 0 fail；Electron Node + 官方 `ExecHostRegistry` + `ExecHostFiles` + 真实 WSL daemon 的 harness 通过（capabilities、stat/read/write/listDir/delete、host.exec bash、host.ripgrep、连接复用；无 bwrap 时 `SANDBOX_UNAVAILABLE` 明确拒绝）；重启后 startup.log 确认注册 `handle=wsl-debian-u8-1`，但真实会话在 UI 中选中该主机并首次连接的最后一跳仍待人工验收。设计与边界：[docs/2026-12-17-exec-host-wsl.md](docs/2026-12-17-exec-host-wsl.md)。
- **0.13.2（已发布，2026-12-16）删除右侧栏 WSL 工作区文件拖入对话框**：真实 Desktop 中该拖拽按用户反馈未能稳定工作，用户决定整体删除。恢复到 0.13.0 之前的基线行为：移除 `src/client/client.workspace-drag.*`、React/槽位接线与入口安装、i18n 的 `drag.*` 词条、三组拖拽单测、拖拽契约脚本、截图与拖拽设计与验证文档；`lib/client.js` 重新构建。`0.13.1` 曾发布该功能并做 WSL UNC 路径写法归一化，`0.13.2` 不再包含任何右侧栏文件拖入代码或测试。
- **0.13.1（已发布到 npm，2026-12-16；0.13.2 已移除其拖拽功能）WSL 路径写法归一化**：为右侧栏 WSL 工作区文件拖入对话框补充 `wsl$`、正/混合斜杠、`\\?\UNC\` 等写法的规范化（该功能在 0.13.2 中整体移除。）
- **0.13.0（未单独发布，2026-12-16；0.13.2 已移除其拖拽功能）WSL 工作区文件可拖入主对话框**：右侧栏 WSL UNC 文件行拖到 composer 时插入文件引用对象；0.13.1 发布后用户反馈真实 Desktop 无法稳定拖动，该功能已在 0.13.2 删除。
- **0.12.8（未发布，2026-12-15）rg exit 2：有输出才算部分成功 + 原生回退原因可见**：`grep`/`glob`（Windows 原生 rg；WSL 内 grep 走 rg/ugrep/GNU grep，glob 走 fd/fdfind/find）的退出码 2 只有在 **stdout 非空**时才当部分成功——收下匹配、stderr（截 300 字）进 warnings 回给模型；stdout 为空（非法正则、不认 `--null` 的老后端、路径不存在）仍按失败抛错，保住 `isUnsupportedFlag` 候选回退与错误提示。判据只一处：`SEARCH_ACCEPT_CODES` + `isFatalExit2`（search-rpc.ts），grepOp/globOp 可用注入的 `run`/`hasCommand` 单测。**本机 2026-12-15 一次实测**（`/mnt/d/U8/server-console`，pattern「火焰图」，`maxMatches`=10）：修前 33,658ms 才报错；修后约 0.3s 返回 10 条匹配（同一查询不加 `maxMatches` 时命中 346 条、约 0.5s——10 条是截断后的结果）+ 1 条 warning；非法正则仍约 20ms 抛错。另：原生搜索失败会带出原因——回退成功时附在结果里，回退本身也失败时附在抛出的错误里（并保留原 error 的 name/code/cause）；非 `/mnt/<盘符>` 目标不尝试原生、不提示。
- **0.12.7（未发布，2026-12-15）兼容下限抬到 DSH `>=0.3.0-rc.2`**：`engines.dsh` / `dsh.devBaseline` / `dsh.compatibility.dshReleases` 同步到 rc.2，README 与 banner 随之重建。按 0.3.0-rc.1、rc.2 两份升级指南逐条对读：**两条都只动 Computer use**（`cua-bundle-retired`：`@deepseek-ai/dsh-cua-bundle` 包与其导出配置被移除，开关改为 profile 的 `ui-cua.enabled`；`cua-native-cleanup`：CUA 相关包从 `packages/experimental/` 移到 `packages/computer-use/`，老目录里的原生构建产物会让 `make clean` 中止）——**与本插件零接触**（插件只做 WSL 执行世界/fs/shell/subprocess/agentPresets/client slot，不依赖任何 CUA 包；两处 `cua` 字样都只是注释）。验证证据：[docs/2026-12-15-dsh-0.3.0-rc.2-adaptation.md](docs/2026-12-15-dsh-0.3.0-rc.2-adaptation.md)
- **0.12.6（未发布）兼容下限抬到 DSH `>=0.3.0-rc.1`**：宿主已升级；`engines.dsh` 同步，低于该版本会被判 `incompatible-version`。
- **0.12.5（已发布）修正 0.12.4 里一处错误归因**：`wsl_exec` 的 exit 127 提示原写"最常见原因：`vmIdleTimeout` 空闲停机"，被事主一句"是 wslc 升级重建"当场证伪 ⇒ 改为**列举**停机来源（wslc 升级/重建、`wsl --shutdown`、idle 超时）且**不排名**，并加一条断言禁止再写排名。只有诊断文案变化，无行为变化。

- **0.12.4（2026-12-12）在 0.3.0-alpha.1 上把"兼容"做到"能力对等"**：`wsl` preset 的静态拷贝补齐 0.3.0-alpha.1 标准的漂移——不再写死 `tool-fs.applyPatch: false`（**`apply_patch` 回来了**）、补 `tool-cordis`（`cordis_inspect`）与 `tool-document`（`document_*`）、`skill-filesystem.customSkillDirs` 注册期解析（`dsh-doc` / `dsh-upgrade-plugin` 回来了）、`tool-subagent-control.interrupt: false`（不再比标准模式多一个 `interrupt_agent`）、`tool-plugin-manager` 用与上游相同的 `!!js "!ctx.get('profileContext')"`（preset 19 → 21 行）。新增**反向断言**：`npm run check:preset` 读宿主真实的 `standard.patch.yml` 逐行/逐 config 键对读（负例可抓回 `applyPatch:false` 这类漂移；缺 yml 时明确 SKIP、不静默当绿；已进 `verify`）+ 注册期 `readDocument('standard')` 自检把漂移写进 `startup.log` / `wsl_status`。同时把逐请求日志拆到 `ops.log`（原来 13MB 的 `launch-stderr.log`，且把 256KB `daemon.log` 里的启动/自退历史冲掉）。验证证据：[docs/2026-12-12-dsh-0.3.0-alpha.1-strengthening.md](docs/2026-12-12-dsh-0.3.0-alpha.1-strengthening.md)
- **0.12.3（2026-12-12）适配 DSH 0.3.0-alpha.1**：`engines.dsh` 抬到 **`>=0.3.0-alpha.1`**（下限 = 实测通过版本），`dsh.devBaseline` / `dsh.compatibility.dshReleases` 同步；Node 下限跟随 0.3.0-alpha.1 的硬要求（Windows ≥24.22.3、WSL 侧 ≥26.13.1）。按 0.2.2-rc.5→0.3.0-alpha.1 的升级指南逐条对读（exec-host 改名、tool-call-parent、cordis emit 错误隔离、client 包动态化、React 19、slot 标准 props、session-panel activities）：宿主面无可执行断裂，改动只有元数据与文档。验证证据：[docs/2026-12-12-dsh-0.3.0-alpha.1-adaptation.md](docs/2026-12-12-dsh-0.3.0-alpha.1-adaptation.md)
- **0.12.2（2026-11-25）兼容口径对齐**：`engines.dsh` 由 `>=0.2.2-rc.2` 抬到 **`>=0.2.2-rc.5`**（下限取实测版本；`engines.dsh` 是宿主唯一真正校验的字段，`dsh.compatibility.dshReleases` 宿主不读）；README 兼容性一节同步。此前 0.4.0–0.12.1 各版未在此表逐条记录，逐版历史以 [tag](https://github.com/mozhuanzuojing/dsh-remote-wsl/tags) 为准，本表自 0.12.2 起恢复维护。
- **0.3.20（2026-11-05）适配 DSH 0.2.2-rc.1**：`list_agents` 已并入 `dsh-tool-subagent-control` 主包（原 `/list-agents` 子路径被上游删除，保留会让整份 WSL preset 判为 broken）；`dsh-tool-subagent` 的 `modelSelectionSettings` 改名 `modelSelection` + `modelDiscovery`；补齐 0.2.2 的 `fs.patchText` / `fs.deleteFile` / `fs.moveFile`（WSL fs provider + UNC 桥，守护协议 v4），编辑/补丁改为 CRLF 规范化后匹配并按原行尾写回；`tool-fs` 仍按上游标准默认 `applyPatch: false`；内置 preset 的 plan-mode 提示与 0.2.2 标准 preset 对齐。根因、对照与验证证据：[docs/2026-11-05-dsh-0.2.2-adaptation.md](docs/2026-11-05-dsh-0.2.2-adaptation.md)
- [提交历史](https://github.com/mozhuanzuojing/dsh-remote-wsl/commits/main)
- [设计 / 验证记录](docs/)
- MIT © 2026 磨砖做镜 (mozhuanzuojing)

## WSL git 路由范围（v0.5.0+）

- 仅把 `workspace-changes` 的 git **快照**调用（`add` / `write-tree` / `ls-files` / `diff-tree` / `cat-file` 等）在 WSL 工作区里重写进发行版（`wsl.exe --exec git …`）；**discovery** 调用（`--show-toplevel` / `--absolute-git-dir` / `--git-path`）仍用宿主 git（WSL 共享需要 `safe.directory`）。
- 因此"变更审查更快、不再受 9P 拖慢"成立；但 **Windows 侧没有 git 时 discovery 仍会失败**（本版未覆盖 sentinel + stdout 回译）。
- host `subprocess.spawn` 不可用时 git 路由不生效（启动日志会出现 `[diag] git-route: skipped …`）。
- 面板 `explorer.listDir` 与 `wsl_grep`/`wsl_glob` 仍用常驻守护的 RPC（ext4 走 WSL 原生 node:fs，免宿主 9P）；面板的 ext4 列目录要求守护已在跑（不主动拉起；未起时错误块给「启动守护」入口）。模型在 WSL 主机会话里的文件/搜索改由官方 exec-host daemon 执行，不再依赖这条 RPC。

## 诊断：`wsl_doctor`（只读，v0.6.0+；面板入口 v0.9.0+）

一次调用聚合本插件自带探针（平台 / 发行版 / 目标 / DSH 版本 / 版本漂移 / 守护 / **WSL 内存·swap** / 配置告警）为
**verdict（就绪 / 可用有警告 / 被阻塞）+ 逐项 check + 修复命令**。排障先跑它，别猜。

- **模型侧**：调用工具 `wsl_doctor`（或直接说「诊断一下 WSL」）。
- **面板侧**：`⋯` →「诊断」→「运行只读诊断」（`explorer.diagnose`）：一句话结论（verdict + 阻塞/警告计数），
  完整报告进折叠区。

**只读承诺（结构保证，不是口头约定）**：诊断路径**不启动发行版、不启动/停止守护、不写盘**——
WSL 内事实走 UNC 读 `/proc/meminfo`（**没有 `wsl -d`**，所以停着的发行版不会被拉起），
守护事实只读元数据文件；探针失败一律落成 `skip`/`fail`（`skip ≠ ok`，UI 单独列「未探测」）。
工具与面板共用 `src/doctor-facts.ts` 的同一份事实，保证两侧 verdict 一致。
