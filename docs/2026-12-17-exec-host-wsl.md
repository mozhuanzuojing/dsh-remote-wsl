# WSL 作为 DSH 官方执行主机（exec-host-wsl）

> 2026-12-17 · v0.14.0（已发布到 npm，tag v0.14.0）· 基线 DSH 0.3.0-rc.3
>
> 相关：`src/exec-host-wsl.ts`、`src/exec-host-wsl-relay.ts`、`src/config.ts`、`src/index.ts`、
> `test/exec-host-wsl*.test.ts`、`README.md`「WSL 执行主机」/「配置」
>
> **2026-12-17 晚更新（0.15.0 开发中）**：旧 WSL preset / fs-provider / shell-provider / fs-unc-bridge / world-route 已整体删除，
> `execHost-wsl` 是唯一 WSL 执行路径；`execHost:false` 不再回退旧路线。见 [single-exec-host.md](2026-12-17-single-exec-host.md)。
>
> **2026-12-18 实测补充**：Windows standard preset 只有 pwsh（不支持 exec-host），已由 `src/official-bash.ts` 动态挂载官方 `dsh-tool-bash` 补齐；`~/.local/bin/bwrap` 无需 sudo 安装成功，官方 harness 的 sandbox runner 已变为 `bwrap`。

## 1. 做了什么

根插件 `apply()` 新增 `installExecHostWsl(ctx, config)`：当宿主有 `ctx.execHosts`（官方执行主机
注册表）与 `ctx.subprocess` 时，把本发行版注册为一台可选的执行主机：

| 字段 | 默认 | 说明 |
|---|---|---|
| handle | `wsl-<distro>` | 主机标识；配置 `execHostHandle` 可改（冲突时日志说明，不冒泡） |
| displayName | `WSL · <distro>` | 主机选择器里的名字；配置 `execHostDisplayName` 可改 |
| 底层 | `wsl.exe -d <distro> --cd <home> --exec bash -c '…exec node relay.js daemon.js serve --stdio…'` | Node 默认由 `~/.local/bin` + mise shims 的 PATH 解析；`execHostNode` 可写绝对路径 |
| ripgrep | 自动探测 `~/.local/bin/rg`，否则 PATH 上的 POSIX rg | `execHostRipgrep` 可覆盖；没有时 grep/glob 在主机上明确失败 |

新配置键（`src/config.ts` DEFAULTS，`normalizeConfig` 原样透传）：

```yaml
- id: remote-wsl
  config:
    execHost: true             # 默认 true；false 完全不注册（0.15 起无旧路线可回退）
    execHostHandle: ''         # 空 = wsl-<distro>
    execHostDisplayName: ''    # 空 = WSL · <distro>
    execHostNode: ''           # WSL 侧 node 命令/绝对路径
    execHostRipgrep: ''        # WSL 侧 ripgrep 绝对路径
```

没有 `execHosts` 服务（未启用 `@deepseek-ai/dsh-client-ui-exec-host` bundle 等）时
`ctx.inject(['execHosts','subprocess'], …)` 不会触发；不会报错，也不改变任何现有行为。
启用后：新建会话的主机选择器里会出现 `wsl-<distro>`；选中它后，官方 `read` / `write` / `edit` /
`apply_patch` / `grep` / `glob` / `bash` 等**支持 exec-host 的工具**在 WSL 内执行，其余工具由官方
`HOST_UNSUPPORTED` 拒绝。`wsl_status` / `wsl_doctor` / `wsl_agent` / 面板 / `wsl_exec` 等本插件
工具保留在宿主（Windows）侧——这正是「插件退居 WSL 特有层」的意思。

## 2. 为什么不是直接 `wsl.exe node daemon.js serve --stdio`

直接接会撞上一个**实测的硬阻塞**：DSH 0.3.0-rc.3 的执行协议帧是
`4 字节大端长度 + node:v8 的 serialize/deserialize`（`dsh-exec-host/lib/index.js:17,904-1006`）。
V8 的序列化格式**不是跨引擎版本稳定的**。本机 2026-12-17 实测：

| 发送方 V8 | 接收方 V8 | 结果 |
|---|---|---|
| DSH Desktop 宿主：Electron 的 Node 24.22.3，**V8 15.2.124.45-electron.0** | WSL Node 26.13.1（V8 14.6） | ✗ `Unable to deserialize cloned data due to invalid or unsupported version` |
| Electron V8 15.2 | WSL 标准 Node 24.22.3（V8 13.6，现装） | ✗ 同上 |
| WSL 标准 Node 24.22.3 / 26.13.1 | Electron V8 15.2 | ✓ |
| 标准 Node 24.22.3 ↔ 标准 Node 26.13.1 | 互相 | ✓（两边都行） |

所以：**官方 SSH provider 在本机 Desktop 上同样会失败**（它的 remote daemon 跑标准 Node；
profile 里 `exec-host-ssh-config` 指定的 `node: …26.13.1` 也在其中）。官方文档说的「Node 24 和
26 写相同格式」只对标准 Node 成立；Electron 的 V8 15.2 是例外。CLI/标准 Node 宿主上
exec-host 是正常的（这也是上游只在 POSIX 组合测试的原因之一）。

### 解决：`exec-host-wsl-relay.ts`（与本插件同生命周期）

协议帧里的**值**在 host 与 daemon 之间用带类型标签的 JSON 树中转（无环、无自定义原型；
支持 plain object / array / Buffer / TypedArray / ArrayBuffer / Date / RegExp / Map / Set /
Error / URL / undefined / hole 等），两端各自用**自己的 V8** 做 `serialize` / `deserialize`：

```
DSH Desktop（Electron V8 15.2）
   │ v8 帧（官方 registry 产出）
   ▼
toWsl：v8 帧 → 带标签 JSON 帧            ← 本插件，host 进程内（src/exec-host-wsl.ts open()）
   │ 4B 长度 + JSON（UTF-8）
   ▼
wsl.exe stdin ─▶ WSL relay（同一份 relay 源码作为 .js 运行）
                   │ JSON 解析 → WSL Node 的 v8.serialize
                   ▼
                daemon.js（官方，WSL Node 26.13.1）── host.fs / host.exec / host.ripgrep
                   ▲
                   │ WSL V8 serialize 的帧
                 relay：v8 帧 → JSON 帧 → stdout
                   ▼
wsl.exe stdout ─▶ fromWsl：JSON 帧 → Electron V8 的 v8.serialize 帧
                   ▼
官方 registry / 官方 {v8.deserialize} 正常解析
```

- 官方 `daemon.js` 原样运行，未修改；协议语义、长度前缀、沙箱策略、错误码都不动。
- relay 与 daemon 都是每次连接启动的新进程（与官方 SSH provider 一致）；daemon 的退出码/信号
  经 relay 传回，`wsl.exe` 的退出与 stderr 进 `ended` 的错误信息。
- 大文件注意：JSON 转义会放大内存/CPU；协议自身的 `maxMessageBytes`（默认 64MiB）与
  `FS_TOO_LARGE` 不变。`streamText` 仍是单块（上游行为）。
- 若上游改为跨版本安全的线格式，或两端 V8 对齐：整个 relay 转码可以删掉，直接 `wsl.exe node daemon.js`。
- 风险：这是对**未公开协议帧格式**的兼容层（长度大端 + `node:v8`）。DSH 升级若改协议，先跑
  `test/exec-host-wsl*.test.ts` 与真机 harness，失败会立即暴露；不静默回退直连。

## 3. 启动与缓存

1. 首次 `open()`：找当前 DSH 安装的 `@deepseek-ai/dsh-exec-host/daemon.js`
   （锚点同 `preset.ts` 的 bundledSkillDirs：本模块 → app.asar → app.asar → cwd；用
   `createRequire(anchor).resolve('@deepseek-ai/dsh-exec-host/daemon.js')`，Electron 的 fs 能读 asar）。
2. 上传到 WSL：`$HOME/.cache/dsh/remote-wsl/exec-host/`
   - `daemon-<协议主版本>-<sha256 前 16 位>.js`
   - `relay-<sha256 前 16 位>.js`（即本插件的 `exec-host-wsl-relay` 构建/源码；两种安装形态都可）
   - 上传用 `wsl.exe --exec bash -c '… cat > tmp; sha256sum 校验; mv 原子替换 …'`，stdin 传源码；
     校验不符/非 0 退出 → 明确失败（`EXEC_HOST_WSL_BOOTSTRAP_FAILED`）。
3. 探测 ripgrep（可配）；启动 `node relay.js daemon.js serve --stdio [--ripgrep …]`；
   设置 `--cd <wslHome>`（守护初始 cwd 在家目录，不落在 `/mnt` 的 9P 上）。
4. 准备结果在 transport 实例内缓存；上传/启动失败会清空缓存，下一次 `open()` 重试（如 WSL 刚启动）。
5. 每次 `open()` 对应一个新 daemon；registry 复用活跃连接。`close()` → 终止 `wsl.exe`（daemon 看到
   stdio EOF 自行退出；以官方 daemon 自身的行为为准）。

## 4. 验证（可复核）

单测（离线）：

```powershell
cd D:\project\dsh1\dsh-remote-wsl
node --experimental-strip-types --test test/exec-host-wsl.test.ts test/exec-host-wsl-relay.test.ts
# 14/14 pass：元数据解析、缓存路径、argv、pickPosixRipgrep、注册/冲突/卸载、
#             transport 上传→探测→启动→重试、带标签 JSON 编解码往返、帧转码分片/合并
```

真机 harness（**实际用官方 registry + 官方 ExecHostFiles + 真实 WSL daemon**，经 Electron Node 24.22.3，
即 Desktop 宿主同款 V8；transport 是 `lib/exec-host-wsl.js`）：

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
& 'C:\Users\l\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe' D:\project\dsh1\_tmp\exec-host-wsl-harness.mjs
```

2026-12-17 实测输出（节选）：

```
[transport] exec-host-wsl 已准备：daemon=/home/g/.cache/dsh/remote-wsl/exec-host/daemon-1-42cd0816b11d0c61.js ripgrep=/usr/bin/rg
CAPS {"platform":"linux","cwd":"/home/g","home":"/home/g","sandbox":{"runners":[],"enforcement":"none"}}
targetKey(hostname) = "wsl-harness\u0000/etc/hostname"
PASS capabilities.platform == linux
PASS fs.stat /etc/hostname is file
PASS fs.readText /etc/hostname :: LAPTOP-E4C1RDSB
PASS fs.writeText createIfAbsent
PASS fs.readText after write
PASS fs.listDir sees written file
PASS fs.deleteFile
PROBE {"platform":"linux","cwd":"/home/g","ripgrep":"/usr/bin/rg"}
PASS host.ripgrep == /usr/bin/rg
BASH {"exitCode":0,"stdout":"uname=Linux\npwd=/home/g\n","stderr":"STDERR-MARK\n",...}
PASS host.exec bash works
SANDBOX threw (expected without bwrap): SANDBOX_UNAVAILABLE … Install bubblewrap on that host …
PASS second capability call reuses connection
HARNESS RESULT: PASS
```

**已验证**：Electron V8 ↔ WSL Node 26.13.1 的握手、`capabilities`（platform/home/cwd/sandbox）、
官方 `ExecHostFiles` 的 stat/read/write(createIfAbsent)/listDir/delete、`host.exec` 的 bash
（stdout/stderr/退出码/默认 cwd）、`host.ripgrep`、二次调用复用连接、无 bwrap 时受限命令明确拒绝。

**未验证 / 边界**：
- 没有重启当前 DSH Desktop（会中断本会话），所以「插件 `installExecHostWsl` → 宿主进程 → UI 主机
  选择器 → 真实会话选中它」的最后一跳尚未由重启后的宿主实测；已用假 ctx 单测注册/卸载/冲突。
  重启后应能在新建会话的主机选项看到 `wsl-debian-u8-1`（默认 handle）。
- 大结果（> 消息上限一半）与 `streamText` 单块是官方限制；未做 >64MiB 实测。
- 当前 WSL 没有 `bwrap`：`workspace-write` 下经 exec-host 的 `bash` 会 `SANDBOX_UNAVAILABLE`
  （README 已知限制）；文件围栏本身不受影响。`sudo apt-get install -y bubblewrap` 后可解。
- 本次为定位 V8 版本在 WSL 里 `mise install node@24.22.3`（`~/.local/share/mise/installs/node/24.22.3`）；
  最终方案（relay）不依赖它，仍用 WSL 原有 Node 26.13.1。
- `wsl-debian`（profile 里现有 SSH exec-host，指向 WSL 的 sshd + Node 26.13.1）在本 Desktop 上
  会因同样的 V8 帧版本差失败——要么改回 CLI 宿主，要么用本 provider 的 relay 思路（SSH 侧未改）。

## 5. 使用时的三个问题（2026-12-17 追加）

### 5.1 bubblewrap 能否让插件提示安装？

能："wsl_doctor" 现在多一项 **`exec-host 沙箱（bubblewrap）`**（warn，不是 fail）：
- 只读探测：先确认发行版在跑（UNC 能读 `/proc/meminfo`），再 `existsSync` 常见路径
  `/usr/bin/bwrap`、`/bin/bwrap`、`/usr/local/bin/bwrap`、`<wslHome>/.local/bin/bwrap`；**不执行命令、不启动发行版**
  （沿用 doctor-facts 的只读纪律）。装在别处且 PATH 可见的会漏报，所以状态是 warn 且文案说明
  "若已装在其它路径可忽略，以 `wsl_exec command="command -v bwrap"` 为准"。
- 缺失时给出的补救：`sudo apt-get update && sudo apt-get install -y bubblewrap`；说明只影响
  **受 workspace-write/read-only 约束的 exec-host bash**（会 `SANDBOX_UNAVAILABLE`），
  文件读写/edit/patch 与围栏不受影响；`execHost: false` 时该项不探测（skip）。
- 不自动 `sudo apt-get`：需要 root/可能交互输入密码，属于用户侧操作；插件只诊断+给命令。
  真实 `readBwrapViaUnc('debian-u8-1')` 已在本机跑出 `{present:false}`（见测试/记录）。

### 5.2 这版能在 WSL 与 Windows 两边路由吗？

- 执行主机是**每个会话一台**（默认 switch 风格；DSH 0.3.0-rc.3 的 `client-ui-exec-host` 明确
  "每个会话一台执行主机"）。**不选就是本机（Windows）执行**；选了 WSL 主机则该会话后续的
  `read/write/edit/apply_patch/grep/glob/bash` 都在 WSL 内执行。
- "执行主机"决定的是**进程在哪边跑**，不是"能看见哪些文件"：
  - 本机（Windows）会话：仍可用旧插件的 UNC 桥访问 `\\wsl.localhost\<distro>\…`（文件工具）、
    `wsl_exec`/`wsl_agent`/`wsl_grep`/`wsl_glob`/面板；bash 是 Windows shell。
  - WSL 主机会话：仍可通过 `/mnt/<盘>` 访问 Windows 卷（小文件/偶尔读可以，批量构建/git/遍历
    是 9P 慢路径）；原生推荐把这边的数据留在 Windows 侧、用本机会话处理。
- 想在**同一会话**里换边：该会话的 UI 再选另一台主机（替换已记录的选择；`change_host` 默认关闭），
  或在 profile patch 给 `tool-exec-host` 开 `allowHostSwitch: true` 让模型调用
  `list_host`/`change_host`；要"每次工具调用自带 host 参数"则把 `tool-exec-host` 配成
  `style: parameter`（DSH 官方能力，不是本插件改的）。默认不启用模型切换。
- 因此"不选择 WSL"不是"用不了"：只是官方工具在该会话走本机；插件的 WSL 控制面工具仍可用（`host: independent`）。
  0.15 起旧 WSL preset / fs-provider / fs-unc-bridge 已删除；不再有按路径自动归属两边的文件路由。

### 5.3 需不需要重启 DSH？

本轮改了 host 半代码（`src/index.ts` → `lib/index.js` 已 build），DSH Desktop 的 host 半在启动时加载，
需完全退出并重开 DSH。`wsl_doctor` 的新检查、`wsl-<distro>` 主机的注册都在重启后生效。

## 6. 本轮改动文件

| 文件 | 变更 |
|---|---|
| `src/exec-host-wsl.ts` | 新增：帮助函数、daemon 定位/解析、上传脚本/argv、transport、`installExecHostWsl` |
| `src/exec-host-wsl-relay.ts` | 新增：带标签 JSON 编解码 + 帧转码 Transform + WSL relay 主循环 |
| `src/config.ts` | 新增 `execHost` / `execHostHandle` / `execHostDisplayName` / `execHostNode` / `execHostRipgrep` 默认值 |
| `src/index.ts` | 根 apply 在既有 bridge 之后调用 `installExecHostWsl(ctx, config)` |
| `test/exec-host-wsl.test.ts`、`test/exec-host-wsl-relay.test.ts` | 新增 14 条离线断言 |
| `src/doctor.ts`、`src/doctor-facts.ts`、`test/doctor*.test.ts` | 2026-12-17 追加：bubblewrap 只读探测 + doctor warn/补救 |
| `lib/exec-host-wsl.js`、`lib/exec-host-wsl-relay.js`、`lib/config.js`、`lib/index.js` 等 | `npm run build` 重新生成的发布产物 |
| `README.md` | 配置表与「WSL 执行世界」补 exec-host 小节、已知边界指到本文 |
| `_reports/remote-wsl-file-routing-review-20261217.html` | 原审计报告追加「补记：实测 v8 帧阻塞与 relay」 |
| `_tmp/exec-host-wsl-harness.mjs` | 真机 harness（本机证据，不入库/不在 npm files） |

0.14.0 当时未做：版本号提升、发布、删除旧自研 fs/shell 路由；这些已在后续 0.15.0 开发中完成（见 [single-exec-host.md](2026-12-17-single-exec-host.md)）。
