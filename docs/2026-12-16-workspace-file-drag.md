# 从 DSH 右侧栏把 WSL 工作区文件拖进对话框（2026-12-16，0.13.0）

状态：**已实现并在隔离的 DSH Web 宿主 + 真实 WSL 工作区上实测**。尚未在用户正在运行的 Desktop 窗口里热加载验证（改用隔离宿主验证同一份 `lib/client.js`）。

![拖拽进入对话框时，composer 上出现 DSH 原生 DropZone](../assets/screenshot-workspace-file-drag.webp)

## 结论与用法

- 打开 DSH 右侧栏的「文件 / 工作区文件」页（Web 默认 `Ctrl+Alt+P`，桌面默认 `Ctrl+P`），文件树以 DSH 内置的 `sidebar.files.tree` 绘制。
- 把 **WSL UNC 工作区**中的文件行拖到主对话框，松手后草稿里插入一个文件引用 chip，例如：
  - `README.md` → `@\\wsl.localhost\debian-u8-1\home\g\dsh-wsl-drag-test\README.md`
  - `hello world.md` → `@"\\wsl.localhost\debian-u8-1\home\g\dsh-wsl-drag-test\hello world.md"`
- 拖拽过程中，可接收的 composer 上出现 DSH 原生 DropZone：「放入对话框，引用这个文件」。
- 只生成 `@path` 文件引用对象；不读取、不上传、不附加文件内容。发送后模型仍需调用文件工具读取（与 DSH 的 `@file` 语义一致）。
- **不接管**主对话框原有的文件拖拽：`Files`（系统文件）与 `application/x-dsh-file`（应用内原图）两个通道的 DSH 处理器保持不变。本功能只认自己的 `application/x-dsh-remote-wsl-file`。

## 为什么需要这样做

在 DSH **0.3.0-rc.2** 安装包里核实（`node_modules/@deepseek-ai/...` 源码）：

1. `dsh-client-ui-sidebar-files/README.zh.md` 的「已知限制」明确写着内置文件树「没有…拖拽」。`FileTree.tsx` 的文件行是一个 `<button>`，没有 `draggable`，也没有 `onDragStart`。
2. `FileTree.tsx` 的 `accessory` 是 Factory **局部槽**：`useFactorySlot('accessory', EmptyAccessory)` 只使用 `occurrence.selected[name] ?? fallback`；`FileNavigator.tsx` 调用 `renderFactorySlot('sidebar.files.tree', …)` 时没有传 `slots.accessory`，因此外部插件注册不到一个全局 accessory。`SlotCore.registerFactory` 也拒绝第二个 `sidebar.files.tree` 定义。
3. 对话框的投放：`dsh-client-ui-attachment/src/client/drop-events.ts` 只接受 `Files` 或 `FILE_DRAG_TOKEN_TYPE`（`application/x-dsh-file`）；桌面端再经 `__DSH_HOST_PATHS__` 把有宿主路径的非图片文件转成 `@path` 引用（`dsh-client-ui-conversation/src/client/apply.ts` 的 `addFiles`）。
4. 会话内有官方的引用插入路径：`conversation.input.for(binding.ctx).canInsertReferences()` / `addReferences([...])`；DSH 自己的 Session 行拖拽（`dsh-client-ui-reference/src/client/session-drop.ts`）正是用 `conversation.input.overlay` 探测 composer、`shell.overlay` + `DropZone` 承接投放。

因此没有「给内置文件树挂拖拽」的官方扩展点；插件采用 **文档层增强文件行 + 官方 slot/DropZone/会话输入 API 投放** 的组合。代价是依赖一小份 DSH DOM 契约，用 `scripts/check-workspace-drag-contract.ts` 守住（见下）。

## 实现（分区与职责）

| 区域 | 位置 | 做什么 / 不做什么 |
|---|---|---|
| 纯路径 → 引用对象 | `src/client/client.workspace-drag.ref.ts` | 只接受 `\\wsl.localhost\<distro>\…` / `\\wsl$\<distro>\…` 且含文件段；把 DSH 树 key 的混合分隔符规范为反斜杠 UNC；空白加 `@"…"` 引号；含双引号或控制字符返回 undefined（fast-fail，不发坏引用）。无 DOM/React 依赖，Node 直接单测。 |
| 拖拽起点 | `src/client/client.workspace-drag.ts` 的 `pointerdown` / `dragstart` 捕获监听 | 仅当目标是 `[data-files-navigator]` 内的 `li[data-files-entry="file"][data-files-path]`、路径是 WSL UNC 文件、且主操作元素原本不可拖时，才把它临时设为 `draggable="true"`；`dragstart` 只写 `application/x-dsh-remote-wsl-file`，不写 `Files` / `text/plain`。`dragend` / 投放 / 无按键移动 / 失焦 / 卸载时还原 `draggable` 并清状态。 |
| composer 探测 | `conversation.input.overlay` 的隐藏 `ComposerProbe` | 每个会话挂载时记下 `closest('[data-composer-card]')` 与 `sessionId`；卸载即移除。 |
| 投放目标 | `shell.overlay` 的 `FileDropZones` | 拖拽开始瞬间筛选目标：卡片仍连接、在屏幕上、中心点未被遮挡、草稿 `contenteditable="true"`、`canInsertReferences()` 为 true；每个会话一个目标，按 DSH 原生 DropZone 显示。DropZone 自己 `preventDefault/stopPropagation` 并认领 drop。 |
| 写入草稿 | `FileDropZones.onDrop → dropFile` | 投放时再次检查会话与可编辑态；`conversation.input.for(binding.ctx).focus()`，然后 `addReferences([reference])`；失败通过该会话的 `notify('error', …)` 显示本地化提示。 |
| 用户文案 | `client.i18n.ts` 的 `drag.dropHere` / `drag.failed` | 中英逐键配对，沿用插件内置 locale 路径。 |

### 不变量（以及对应的反向断言）

- **不变量 1：只有 WSL UNC 文件行会被增强。**  
  反向断言：`test/workspace-file-drag-ref.test.ts` 用本机盘符、普通 SMB UNC、POSIX 路径、发行版根、空值逐项断言 `isWslUncPath === false` / `wslFileReference === undefined`；`fileRowFromTarget` 还要求位于 `[data-files-navigator]` 内。
- **不变量 2：本功能不使用对话框的两个既有拖拽 MIME。**  
  反向断言：单测直接比较 MIME 常量 ≠ `Files`、≠ `application/x-dsh-file`；实机检查 `dragstart` 的 `dataTransfer.types` 只有一个值 `application/x-dsh-remote-wsl-file`。
- **不变量 3：投放不依赖或修改系统文件拖拽的处理器。**  
  反向断言：`check:drag-contract` 断言附件 drop 的 MIME 闭集仍是 `Files` + `FILE_DRAG_TOKEN_TYPE`；实机用 `File` 的合成 `DataTransfer` 走一遍 `dragenter → dragover → drop`，两个已插入的文件 chip 保留，另出现 DSH 自己的上传附件卡 `coexist-probe.txt`。
- **不变量 4：拖拽结束后不留临时 `draggable` 或 DropZone。**  
  反向断言：实机逐次读取行内按钮的 `draggable`（拖后全为 `null`）与 `[data-drop-zone]` 数量（投放后 / dragend 后为 0）；非法投放（左侧「插件」按钮）后 chips 数不变、状态已清理。

## 兼容性边界与已知限制

- **DSH 版本耦合（0.3.0-rc.2）**：内置文件树本来没有拖拽钩子，本功能在文档层识别它的 DOM。DSH 升级改变 `data-files-entry` / `data-files-path` / `li > div > 主操作` 结构、composer 的 `data-composer-card`，或上游以后原生加了拖拽时，必须重新评估。`npm run check:drag-contract` 会逐项检查已安装包源码；本版 9/9 PASS。运行时若结构不匹配不会崩页面，表现为「没有拖拽」（需要靠门禁提前发现）。
- **只增强右侧栏的 WSL UNC 工作区文件**：
  - 不增强本机 Windows 工作区（盘符路径）、普通 SMB 共享、POSIX 单斜杠路径；
  - 不增强 WSL preset 但 cwd 为 Windows 盘符的会话（树里是盘符路径）；
  - 不增强目录行、其他面板（如变更列表）里复用 `sidebar.files.tree` 的文件行，也不增强插件自己的「WSL 工作区」浏览列表。
- **只拖进 composer**：不支持拖到 Windows 资源管理器 / 其他应用（那需要另一套原生文件物化；不做）。不是 `Files` 拖拽的替代品。
- **永远插入文件引用，不上传字节**：图片文件也生成 `@path` 文件引用，而不是图片附件；与桌面端从资源管理器拖图片（直传/作为附件）刻意不同，避免插件去读取 WSL 文件内容。文件引用对模型可见的只是文本路径，内容仍由模型调用工具读取。
- **仅指针拖拽**：触屏/键盘没有拖拽手势；键盘仍可用文件树的点击预览与 `@` 菜单。隐藏/不可编辑/正在发送的草稿不接收；草稿被锁定期间拖入不会写入。
- **需要文件真实存在**：drop 本身只插入引用；随后 chip「可打开」、发送后的路径解析依赖 DSH 的 workspaceFiles / 文件工具 + WSL 守护（与现有 WSL 工作区一致）。本次实测点击 `hello world.md` chip 成功在右侧打开预览，显示内容 `space name file`。
- **验证范围**：在隔离宿主（独立 `DSH_HOME`、独立测试 profile 与临时 WSL 目录）里验证，不触碰用户正在运行的 Desktop 窗口与真实会话。真实 Desktop 里本插件的 client bundle 需要刷新页面/重启加载（见 README「改 client 的硬规则」）。

## 验证证据（2026-12-16，Asia/Shanghai）

测试夹具（隔离宿主外，只读/可删）：WSL `debian-u8-1:/home/g/dsh-wsl-drag-test`，`README.md`、`hello world.md`、`nested-note.txt`；隔离 `DSH_HOME` 为 `_tmp/dsh-web-test-home`（不入库）。独立宿主由 `dsh --profile wsl-drag-test --no-open --port 0` 启动，profile 只挂载本仓库 `link:D:/project/dsh1/dsh-remote-wsl`，由 eager Web UI + 真实 WSL 守护工作。

| 项目 | 结果 |
|---|---|
| `node --experimental-strip-types --test test/workspace-file-drag-ref.test.ts` | 9 pass / 0 fail |
| `npm run typecheck` | 通过（0 error） |
| `npm run build` | 通过；`lib/client.js` 159.4kb，含本功能 |
| `npm run check:drag-contract` | **PASS 9/9**（DSH 0.3.0-rc.2） |
| 门禁反向断言：把已安装 DSH 的 `FileTree.tsx` 复制到临时目录，只删掉 **file 行**的 `data-files-path` 属性 | **FAIL 2/9，exit 1**（两条 file 行断言变红；directory 行仍在不会让它假绿） |
| `npm run verify`（语法+契约+preset+banner+类型+全部测试） | 通过；tests 391，pass 378，skipped 13，fail 0 |
| 原生拖拽 `README.md` → composer | 成功；Lexical state 中 chip `{source:"reference", ref:"@\\\\wsl.localhost\\debian-u8-1\\home\\g\\dsh-wsl-drag-test\\README.md", label:"README.md", appearance:"file", invalid:false}` |
| 原生拖拽 `hello world.md` → composer | 成功；ref 为带引号 `@"\\\\wsl.localhost\\debian-u8-1\\home\\g\\dsh-wsl-drag-test\\hello world.md"`，与前一个 chip 并存 |
| 点击 `hello world.md` chip | 右侧预览打开该文件，显示已读到的内容与完整 canonical UNC 路径 |
| `dragstart` 数据 | `dataTransfer.types === ["application/x-dsh-remote-wsl-file"]`；不出现 `Files` / `x-dsh-file` |
| DropZone 可视 | 合成 hover 后读出 label「放入对话框，引用这个文件」与 `data-active=true`；截图即上方附件 |
| 投放失败清理 | 拖到左侧「插件」按钮后 chips 数不变（仍 2），`[data-drop-zone]` 为 0，三个行内按钮 `draggable` 均为 `null` |
| 点击文件行是否仍打开 | 是；拖拽验证后点击 README 行仍在右侧打开 Markdown 预览（内容 `Drag test` / `reference-only fixture`） |
| 路径门控（浏览器内把同一行的 `data-files-path` 临时改成 `C:\proj\README.md`） | 指针按下后按钮仍无 `draggable` 属性；改回 WSL UNC 路径后按下为 `true`，抬起还原为 `null` |
| 主对话框既有文件 drop 是否仍工作 | 合成 `Files` 的 `DataTransfer`（`coexist-probe.txt`）触发了 DSH 自己的附件卡 `TXT 13B`，既有两个 chip 完好；`dragenter` / `dragover` / `drop` 的 `defaultPrevented` 均为 true |
| **未在本轮自动化验证** | 从 Windows 资源管理器进行真 OS 鼠标拖入（只验证了同一 `Files` 代码路径与真附件卡）；应用内图片 `application/x-dsh-file` 拖出/拖回（该路径不经过本插件分支，未改动）；用户正在使用的 Desktop 窗口中的即时验收 |

实机脚本与截图在 `_tmp/ego-wsl-drag/`（不入库；截图副本已放 `assets/screenshot-workspace-file-drag.webp`）。隔离宿主与临时夹具不保留。

## 复核者检查点（下次改动先看）

1. 若 DSH 升级：先 `npm run check:drag-contract`。门禁红时不要放宽正则，先重读升级后的 `FileTree.tsx` / `FileNavigator.tsx` / drop-events / 会话输入源码。
2. 若改 `client.workspace-drag.ts`：维持「只 arm WSL UNC 文件行」「MIME 独立」「不在 `Files` / `x-dsh-file` 上 preventDefault」三条；跑 `npm run build && npm run verify && npm run check:drag-contract`。
3. 若 DSH 以后原生支持文件树拖拽：用其事件/数据，不再做 DOM 增强；当前代码遇到行内主操作已有 `draggable="true"` 时会主动让位。
