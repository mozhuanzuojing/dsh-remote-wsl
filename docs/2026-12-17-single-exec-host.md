# 2026-12-17 · remote-wsl 收敛到官方 exec-host 单一架构（v0.15.0，已打 tag，尚未发布 npm）

> 决策：用户明确要求「不要两条线并存，旧路线消退，基于最新架构研发」。
> 结论：WSL 执行只保留官方 `exec-host-wsl`；旧 WSL preset / 自研 fs/shell/search provider / UNC 写桥 / world-route 删除。
> 基线：DSH 0.3.0-rc.3；Windows Desktop Electron Node 24.22.3（V8 15.2-electron）+ WSL 标准 Node 26.13.1（V8 14.6）。
> 状态：代码与构建产物已改；见文末「验证」。

## 1. 之前为什么有两套

0.14.0 之前，插件为了在 WSL 里跑 DSH 工具自己造了一个「WSL 执行世界」：

```
会话 preset = wsl / wsl-<mode>
  └─ isolate realm: fs = fs-provider ── RPC ──> 常驻守护 fs-rpc（WSL node:fs）
                    shell = shell-provider ── wsl.exe ──> bash
                    grep/glob = search-tool ── RPC ──> 守护 search
标准 preset（没有选 wsl）
  └─ host fs + fs-unc-bridge 补丁 ── RPC ──> 常驻守护 fs-rpc
```

入口主要靠 preset、cwd 和路径形态来判定；这带来三套问题：
- 路由/兼容面大（presets、variants、parity、UNC 桥、两个 provider）；
- 0.14.0 接入官方 exec-host 后，同一台 WSL 同时存在「自研执行世界」和「官方执行主机」两条线；
- 官方工具语义/围栏/搜索/bash 回收本应由 DSH 统一，插件重复实现会持续漂移。

## 2. 现在的架构：一台主机、一条路径

```
新建会话（主机选择器或 autoHost）
  └─ 官方 toolExecHosts 记录：host = wsl-<distro>, cwd = 发行版内绝对路径
       └─ 官方 read/write/edit/apply_patch/grep/glob/bash
            └─ exec-host-wsl transport（wsl.exe stdio）
                 └─ relay（带类型标签 JSON + 两端各自 node:v8）
                      └─ 官方 dsh-exec-host/daemon.js serve --stdio
                           └─ WSL 内 node:fs / rg / fd / bash（官方实现）
```

插件剩下的 WSL 特有控制面（与执行主机正交）：
- 常驻守护 + SDK 运行时：`wsl_agent`（关客户端不丢会话）、`wsl_daemon`、`wsl_sync_version`、`wsl_open_ui`、`wsl_path`、`wsl_status`、`wsl_doctor`、`wsl_exec`；
- WSL 内搜索的显式工具 `wsl_grep` / `wsl_glob`（守护 `{op:'search'}`；不是官方 grep/glob 的第二实现）；
- 客户端 Terminal / workspace-changes git 的 host subprocess 桥（官方 exec-host 只覆盖工具调用，不覆盖客户端终端/diff/git）；
- 面板 `explorer.*`（目录浏览、新建会话、诊断等）。

**不变量**：模型的文件/搜索/bash 执行只能由官方 exec-host 决定；插件不再向会话注册第二套 `ctx.fs` / `ctx.shell` / grep / glob；`exec-host-wsl` 是唯一 WSL 执行主机。

## 3. 删除与替代清单

| 删除 | 替代 |
|---|---|
| `src/preset.ts`、`variants.ts`、`variant-register.ts`、`preset-parity.ts`、`scripts/check-preset-parity.ts` | 无执行世界；官方标准 preset + `toolExecHosts`。新增 `src/preset-alias.ts`：仅为旧 `wsl` / `wsl-*` 会话 id 注册与基础 preset 同构的兼容别名（不替换 fs/shell），恢复时 host-route 自动选 WSL 主机 |
| `src/fs-provider.ts` | 模型 fs：官方 `dsh-fs-exec-host`；面板/搜索的守护 RPC 客户端拆到 `src/wsl-rpc.ts` |
| `src/fs-unc-bridge.ts` | 无；访问 WSL 文件需会话选 WSL 执行主机 |
| `src/shell-provider.ts` | 官方 `bash`（exec-host） |
| `src/world-route.ts` | `src/host-route.ts`：只对启动空白 UNC 会话调用官方 `toolExecHosts.set` |
| `search-tool.ts` 的 `apply()`（注册 `grep`/`glob`/`wsl_tools`） | 官方 grep/glob；`search-tool.ts` 只保留 `wsl_grep`/`wsl_glob` 后端。`wsl_tools` 从旧 preset 搬到 `register-tools.ts`，作为 `host: independent` 的根工具保留 |
| 旧 preset/fs/shell/world-route 测试与旧测试中对应的断言 | 新 `explorer-new-session` / `host-route` 回归；保留与执行无关的守护/搜索/配置测试 |
| `package.json` 的 `./fs-provider` / `./shell-provider` / `./search-tool` / `./command-policy` exports、`check:preset*` 脚本 | 只导出根/client/icon/package.json；`verify` 去掉 preset 门禁 |
| `worldRoute`、shell 超时/上限、`readTextMaxBytes` 配置 | 新 `autoHost`（默认 true）；官方 bash 的 sandbox/timeout 由官方工具策略管 |
| 0.14.0 里 Windows 侧旧 SSH `wsl-debian` 执行主机（用户 profile） | 已于 2026-12-17 19:59 在用户 profile 停用：`exec-host-ssh-config` 读无 `Host` 的 `~/.ssh/config.dsh`、`hosts: []`；源码无涉 |

## 3.1 Windows 官方 bash 缺口与补齐（2026-12-18 实测）

DSH 0.3.0-rc.3 的 standard preset 在 `win32` 上禁用 `tool-bash`、只挂 `tool-pwsh`；`tool-pwsh` 不支持 exec-host。于是 `session-536f` 自动选 WSL 主机后，模型调用 `pwsh` 收到 `HOST_UNSUPPORTED`，只能用插件 `wsl_exec`——官方 bash 路线其实没通。

修复：`src/official-bash.ts` 从当前 DSH 安装动态解析官方 `@deepseek-ai/dsh-tool-bash` 并挂到 Windows 根工具层（不复制实现；POSIX 不执行）。WSL 主机会话中官方 bash 正常走官方 exec-host + 官方 sandbox（需 bwrap）；本机 Windows 调用由 `tools.guard` 明确拒绝并提示用 `pwsh`；同时注入 system prompt 上下文提示 WSL 主机会话用 `bash`、别用 `pwsh`。官方 bash 不计入插件 11 个工具。

## 4. 兼容性/行为变化（必须显式说明）

1. **DSH 下限抬到 `>=0.3.0-rc.3`**：强依赖官方 `ctx.execHosts` / `toolExecHosts` / `dsh-exec-host` daemon。`execHost: false` 现在等于关闭 WSL 执行（没有旧路线可回退）；要回退到 0.14.0 只能降级插件包。
2. **危险命令门禁收窄到 `wsl_exec`**：旧 WSL preset 里挂的 `wsl-command-policy` 已随 preset 删除；官方 `bash` 的权限由官方 sandbox/宿主审批策略管，插件的启发式 deny-list 不再作用于它。`wsl_exec` 仍受门禁保护。
3. **没有按路径自动路由的 fs**：Windows 本机会话访问 `\\wsl.localhost\…` 重新变成宿主原生 fs（9P），可能慢/有 DACL 写入问题；访问 WSL 数据请选择 WSL 执行主机。WSL 主机会话访问 `/mnt/d` 仍是 9P 慢路径。
4. **无 `bwrap` 时受限 bash 不可用**：官方 exec-host 在 workspace-write/read-only 下需 bubblewrap；没有则 `SANDBOX_UNAVAILABLE`。文件读写/围栏不受影响。`wsl_doctor` 只读检查（含 `~/.local/bin/bwrap`）并给安装命令；本机已在 `~/.local/bin/bwrap` 无 sudo 安装 0.12.0 并实测官方 sandbox runner=`bwrap`、workspace-write bash 可执行。
5. **插件工具全部 `host: 'independent'`**，在 WSL 主机会话仍可调用；但它们走 Windows 侧 `wsl.exe`/常驻守护，不经过 exec-host。官方不支持 exec-host 的其它工具仍由官方 `HOST_UNSUPPORTED` 拒绝。
6. **面板新建会话**不再有 preset 降级/`presetApplied`；返回 `hostApplied/host/hostCwd`，host 选择失败带已建 sessionId 并报 `host-select-failed`。
7. **自动选主机**：新会话（startup，任意 preset）、重启恢复的空白会话（无 turn）、旧 `wsl`/`wsl-*` 会话（任意 source）都会在尚无 selection 且 cwd 为本发行版 UNC 时选 WSL 主机；非空白普通恢复会话不覆盖。失败只记 stderr，可手动选主机。
8. **旧会话兼容**：`preset-alias.ts` 为旧 `wsl` 与每个健康基础 preset 的 `wsl-<base>` 注册与 base 完全相同的 plugins（标准工具，不再替换 provider；不使用 `!!js` 执行）；`host-route` 在旧会话恢复时自动选 WSL 执行主机。别名注册会等基础 roster（standard）就绪最多 15s（消除启动竞态）；失败记 startup.log/stderr，旧会话可能无法恢复。

## 5. 调用链要点（代码）

- `src/index.ts`：去掉 `applyWslPreset` / `applyWorldRoute` / `installUncWriteBridge`；保留 `installSubprocessBridgeFromContext`、`installExecHostWsl`；新增 `applyHostRoute`；`registerExplorer` 加 `toolExecHosts` 闭包。
- `src/explorer.ts` 的 `explorer.newSession`：`sessionController.create({cwd|workspaceId})`（标准会话）→ `sessionController.resolveAgent(sessionId)` 取 `agent.session` → `toolExecHosts.set(session, {host: handle, cwd: path})`。无 `toolExecHosts` / 主机未注册 / 创建失败 / `set` 失败均明确报错。
- `src/exec-host-wsl.ts`：官方 `ctx.execHosts.register` + `wsl.exe` stdio transport + 上传 daemon/relay；`execHostRegistrationOf(config)` 提供 handle/displayName。
- `src/exec-host-wsl-relay.ts`：V8 帧转码 + relay 主入口（不变）。
- `src/host-route.ts`：`decideHostRoute` 纯函数 + `apply` 监听 `agent/created`（`toolExecHosts.set`）；允许旧 `wsl*` preset 在恢复时迁移。
- `src/preset-alias.ts`：`registerLegacyAliases` 通过 `agentPresets.readDocument` + `js-yaml` 解析基础组成，注册同构别名；`apply` 在启动时异步安装，不阻塞插件。
- `src/wsl-rpc.ts`：从旧 `fs-provider.ts` 抽出的守护 RPC 客户端；`src/search-tool.ts` 只保留 `resolveSearchRoot` / `searchGrep` / `searchGlob` 后端。
- `src/register-tools.ts`：十一个工具都加 `host: 'independent'`（含从旧 preset 搬来的 `wsl_tools`）；`wsl_status` 的 preset 状态行移除，改为 `exec host:` 行。

## 6. 验证

- `npm run typecheck` PASS。
- `npm run check`（语法）PASS；`npm run check:contract` PASS。
- `npm test`：见提交时输出（旧执行世界单测随代码删除；新增 `host-route` 与 `explorer-new-session` 回归）。
- `npm run build`：重新转译 host 半并打包 `lib/client.js`；旧 `lib/fs-provider.js` / `lib/preset.js` 等陈旧产物删除。
- **2026-12-18 真实 UI 验收（已通过）**：`session-536f`（OpenAPI-Gateway UNC 工作区，默认 standard preset）首次打开后自动 `toolExecHosts.set` 到 `wsl-debian-u8-1`（`workspace-root/change` 记录 host id 与 `/home/g/project/OpenAPI-Gateway`）；首轮模型误调 `pwsh` 得 `HOST_UNSUPPORTED` 后改用 `wsl_exec` 得到正确 `uname -a`。补齐官方 `bash` 的挂载后，第二轮（turn 2）模型直接调用 `bash` -> `uname -a`，结果 `Linux ... WSL2 ... x86_64 GNU/Linux`，`meta.cwd=/home/g/project/OpenAPI-Gateway`。`startup.log` 记录 `official bash 已挂载到根工具层` 与 `exec-host-wsl 已准备`。`bwrap` 已装到 `~/.local/bin/bwrap`（无需 sudo）；harness 实测 `sandbox.runners=["bwrap"]`、`workspace-write` 下 `bash` 成功执行（用户会话当时为 danger-full-access，该路径未在 UI 内测 sandbox）。
- **仍未真实验收**：旧 `wsl`/`wsl-*` 会话恢复迁移（别名已注册，未实际打开旧会话）；WSL 主机会话中全部 11 个插件工具的可见性（只验证了 `wsl_exec` 实际可调用与设计上的 host independent）；本机 Windows 调用 `bash` 被 guard 拒绝的 UI 文案（单测覆盖）。

## 7. 取舍记录

- 不再保留双路径/旧 preset 回退：用户明确要求单一路线；回退只能回退插件版本。
- 不把 `wsl_grep`/`wsl_glob` 删除：它们是 WSL 特有的显式搜索能力（本地会话也能用）且共用现有守护；与官方 grep/glob 名字不同，不构成第二个执行世界。`wsl_tools` 从旧 preset 搬到根插件作为 `host: independent` 工具，仍在 WSL 主机会话可用。
- `fs-rpc.ts`/`native-mount.ts`/`native-search.ts` 保留：面板 ext4 列目录、`wsl_grep`/`wsl_glob` 的 `/mnt` 原生搜索仍依赖它们；它们不再是模型 `ctx.fs` 的一部分。

## 8. 0.15.1 补充（已打 tag `v0.15.1`）：bwrap 准备与子会话主机继承

- **P1 可交付性 — bubblewrap 无 sudo 准备**：新增 `src/bwrap-provision.ts`；`wsl_tools({ action: "install", tool: "bwrap" })`（别名 `bubblewrap`）在 WSL 里先查 `/usr/bin/bwrap`、`/bin/bwrap`、`/usr/local/bin/bwrap`、`$HOME/.local/bin/bwrap`，已存在直接报告版本；否则用固定脚本 `apt-get download bubblewrap` → `dpkg-deb -x` → `install -m 0755` 到 `$HOME/.local/bin/bwrap`（不调用 sudo、不执行 `apt-get update`、临时目录 mktemp 并清理；仅 Debian/Ubuntu 系有 apt-get/dpkg-deb）。`wsl_tools({ action: "list" })` 追加 bubblewrap 状态；`wsl_doctor` 的 bwrap remedy 首选这条无 sudo 路径。原有 README 手动安装步骤保留为回退。
- **P1 多代理 — 子会话继承父会话主机**：官方 `dsh-tool-exec-host` 明说子 Agent 从本机开始，因为它的选择不随父子会话继承。我们的 `agent/created` 监听在 `header.origin === "subagent"` 且有 `parentSession` 时，通过 `agents.get(parentSession)` 取父会话，再用 `toolExecHosts.selectionOf(parentSession)` 读取父选择；若父选择的是本插件 handle，就把同一 `{host, cwd}` `set` 到子会话。该路径不依赖子会话 cwd 是 UNC，也不依赖 `source` 是 startup/resume；覆盖父会话手工选 WSL、而 header.cwd 仍是 Windows 路径的情况。父会话本机或选了别的 host 时不接管，继续走原有 UNC/空白规则。workflow 子会话使用同一 subagent 工厂与 `origin="subagent"` meta，因此走同一分支。
- **验证**：`test/bwrap-provision.test.ts` 与 `test/host-route.test.ts` 新增单测；真实 WSL 中用临时 `HOME=/tmp/dsh-bwrap-test-home` 跑了同一安装脚本，`apt-get download` 成功、装到临时 `~/.local/bin/bwrap` 并打印 `bubblewrap 0.12.0`；真实 HOME 跑脚本得到 `BWRAP_ALREADY=/home/g/.local/bin/bwrap`。**尚未完成**：重启宿主后通过 UI 调 `wsl_tools({action:"install",tool:"bwrap"})`/`list` 的实际工具结果，以及 WSL 会话里真实 `subagent`/workflow 子会话的 host selection 记录。
- **未做**：P0 的官方 bash 危险命令 pre-execute 门禁（用户明确选择先不做）；多发行版主机。

## 9. 客户端 UI host-aware（0.15.2 开发中，2026-12-18 三审修复后）

- **文件面（右侧栏工作区文件）**：新增 `src/client-host-aware.ts`。官方 `workspaceFiles` 服务只读本地 `ctx.fs`，不读 host 选择。本模块在 Host 侧包装它的 `read/readBytes/stat/list/search/changes`：
  - 对 `workspaceFileScope.sessionId`：live 走 `sessions.get` + `workingDirectory.host(session)`；不在活表的冷会话按官方 `workspaceFileScopeOf` 的做法从 `sessionPersistence.stat(sessionId)` 的 header + `sessionProjections.getProjectionsFromCache(header, ["workingDirectoryHost","workingDirectory"])` 读取 `workingDirectoryHost`。仅当 host id 是本插件 handle 且为 Linux 绝对路径时启用。`resolveRemoteWorkspace` 是可单测的纯查询函数。
  - 通过 Cordis `symbols.original` 取 raw service，把带覆盖的 raw `this` 传给官方 WorkspaceFiles 方法。不能只包 traceable proxy 的最外层 ctx：Cordis 每次取方法都会重新创建 shadow 并重绑 `this.ctx`，官方方法内部的 `this.locateFile/inspect/confine/cutPage` 会掉回本地 fs；真实 Cordis traceable 回归已写入 Electron-WSL harness。
  - 远端文件操作复用官方 `@deepseek-ai/dsh-fs-exec-host` 的 `ExecHostFiles.files(handle)`；保留可见路径空间（UNC/本地 cwd）并按 {visibleRoot↔host.cwd} 映射；官方 WorkspaceFiles 的原有方法负责分页、截断、错误码、围栏。
  - `changes` 约 1s 轮询：目标自身 version + 目录的直接子项 {name,type,version}（目录内已有文件内容变化也能刷新；对齐官方 fs.watch 观察直接子项的契约，不递归）。只把明确的 `FS_NOT_FOUND`/`ENOENT`/`ENOTDIR` 当 absent，其它 stat 错误原样抛出；watch 轮询错误交给 change feed。
  - 二进制 range 用官方 `ExecHostFiles.readBytes` 后切片；超过官方消息上限时保留 `FS_TOO_LARGE`，不再回退插件 daemon 的 `fs.readRange`（面板读取也只有官方 exec-host 文件面）。
- **终端**：新增 `src/terminal-host-aware.ts`，包装 `environment/shells/userLaunch/agentLaunch` 四个方法。用户终端的 cwd、`/bin/bash` 与 `/bin/sh` 列表/标题跟随主机；`userLaunch` 与全权限 Agent launch 在 env 上放进程内 Symbol 上下文（不传给子进程）。`subprocess-bridge` 只改写带该上下文的调用（或旧 UNC 兜底且没有 Agent 标记的调用），并按上下文选择 bash/sh。官方 Agent 终端（`DSH_SHELL=1`/`DSH_PTY_SESSION_ID`）不会被按 `DSH_SESSION_ID` 偷换成 unsandboxed bash：`danger-full-access` 走 WSL bash，`workspace-write`/`read-only` 在 `agentLaunch` 明确报错，让模型改用官方 bash（exec-host/bwrap）。`hostOfAgent` 抛错、`hostForSession`/`gitHostForPath` 抛错都写 startup.log 后回落宿主实现；restore 用删除自身包装恢复原型方法（不再把安装时抓到的 shadow 写回）。
- **git**：`subprocess-bridge` 对 live WSL 主机会话的本地 Windows cwd 重写 `git` spawn 为 `wsl.exe -d <distro> --cd <host cwd> --exec git …`；discovery 输出按参数分流：`--show-toplevel` → visible 坐标（`D:\work`），`--absolute-git-dir` / `--git-path` → `\\wsl.localhost\<distro>\…` UNC（宿主可达，官方 `workspaceChanges` 的 `copyFile(join(gitDir,"index"))` 用）。`GIT_*` 值翻译：visibleRoot 下的 Windows 路径 → hostRoot、同发行版 UNC → Linux、盘符 → /mnt；`GIT_ALTERNATE_OBJECT_DIRECTORIES` 因此回到 WSL 仓库的 objects。只重写 git program；同一可见 cwd 被本地会话共用时保守不改写；UNC/`/mnt` 的原路由不变。
- **文件工具 whole-file capture（新增 `src/remote-changes.ts`）**：官方 `dsh-workspace-changes` 在 `tools/pre-execute` 里对 `exec.host !== undefined` 的调用不登记 mutation recorder，且它 capture 时用根 `ctx.fs.processPath(target)` 当宿主 node:fs 路径。本模块：
  - 在根 `tools/pre-execute` 上 `prepend: true`：如果 `exec.host.id` 是本插件 handle，临时把 `exec.host` 置为 `undefined` 再 `await next()`，`finally` 恢复。官方监听器因此把这次调用登记进 recorder；`next()` 只跑 pre-execute 链，工具执行/guard/approval 看到的是已恢复的 `exec.host`。`exec.host` 不可写时记录日志并跳过。
  - 包装根 `fs.processPath`：`target.targetKey` 为 `handle\0/home/...` 时返回 `\\wsl.localhost\<distro>\home\...` UNC，其它 target 原样。官方 `captureFile` 用宿主 node:fs 读 UNC 得到 before/after；summary/diff/hunks 完全由官方 recorder 产出（不复制比较逻辑）。`installed` 需要 `workspaceChanges` 服务存在，否则只写日志不启用。
  - **验证（真实官方模块）**：Electron Node harness 加载安装的官方 `dsh-workspace-changes` 插件 + 本插件 `lib/remote-changes.js`，在真实 WSL 非 git 目录用假 session 驱动 turn/start → tools/pre-execute → fs/write-intent → 修改文件 → tool/result → agent/turn-stopping；官方 `workspaceChanges.summary` 返回 `{files:[{path:"a.txt",display:"a.txt",added:2,deleted:1}]}`，`diff` 返回 `kind:"text", before:true, after:true, hunks:[{lines:[" one","-two","+TWO","+three"]}]`。真实 Cordis harness 另验证 prepend 顺序（官方正常监听器在 next() 内看到 `exec.host === undefined`）、`fs.processPath` 跨 traceable 上下文生效、dispose 后恢复原值。
  - **剩余边界**：bash 里的改动仍只由 git 快照覆盖（与官方本机行为一致）；本地 Windows cwd 手工切 WSL 主机时 capture 记录是 UNC 绝对路径（`changedFile` 显示绝对 UNC；若 git 同时列出同名文件可能多一条相对路径记录）；拖拽/附件/原生打开/directory picker 仍用宿主既有实现；文件树根路径仍是会话投影本地 cwd。
- **日志隔离**：`host-route.apply(ctx, cfg, { log })` 可注入 logger（默认仍写 `~/.dsh/remote-wsl/startup.log`）；单测全部传 no-op，不再把假会话写进真实日志。`subprocess-bridge`/`terminal-host-aware` 的查询 catch 记录原因后再回落宿主实现（`hostForSession` / `gitHostForPath` / `hostOfAgent`），不再静默吞。
- **验证**：`npm run verify` 通过：375 tests / 367 pass / 8 skip / 0 fail；`npm run build`、`npm run check:pack`、`git diff --check` 通过。Electron-Node 真 WSL harness（`_tmp/client-host-aware-harness.mjs`）通过官方 `ExecHostFiles(registry).files(handle)` 实测 `resolve/listDir/stat/readByteRange/streamText`、visible↔host 映射、`fileUrl`、WSL `rg --version`，并用真实 Cordis traceable Service 验证打包后的 `wrapWorkspaceFilesService` 嵌套 helper 仍拿到远端 fs。**尚未真实验收**：重启宿主后在 UI 打开 WSL 主机会话的右侧栏文件树/预览/搜索/终端，以及真实手动切 WSL 的 workspaceChanges diff 卡片与真实文件工具编辑触发的 UI diff 卡片；单测和 harness 不等于 UI 端到端。
