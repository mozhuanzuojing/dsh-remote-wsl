# 从 DSH 右侧栏把 WSL 工作区文件拖进对话框（2026-12-16，0.13.1）

状态：**已实现，并在隔离的 DSH Web 宿主 + 真实 WSL 工作区上实测**。尚未在用户正在运行的 Desktop 窗口里热加载验证（改用隔离宿主验证同一份 `lib/client.js`）。本版包含 2026-12-16 两轴 review 后的修复（拒绝含反斜杠的 Linux 文件名、i18n 独立回落、失败 Toast/日志、可执行控制器测试、契约门禁接入 verify），以及 **0.13.1 的路径写法归一化**（自动识别 `wsl$`、正/混合斜杠、`\\?\UNC\` 扩展前缀、缺前导 `\\` 等写法并规范成反斜杠 UNC；均须带 DSH 的 `/` 子路径边界，纯反斜杠无 `/` 仍 fail-closed）。

![拖拽进入对话框时，composer 上出现 DSH 原生 DropZone](../assets/screenshot-workspace-file-drag.webp)

## 结论与用法

- 打开 DSH 右侧栏的「文件 / 工作区文件」页（Web 默认 `Ctrl+Alt+P`，桌面默认 `Ctrl+P`），文件树以 DSH 内置的 `sidebar.files.tree` 绘制。
- 把 **WSL UNC 工作区**中的文件行拖到主对话框，松手后草稿里插入一个文件引用 chip，例如：
  - `README.md` → `@\\wsl.localhost\debian-u8-1\home\g\dsh-wsl-drag-test\README.md`
  - `hello world.md` → `@"\\wsl.localhost\debian-u8-1\home\g\dsh-wsl-drag-test\hello world.md"`
- 拖拽过程中，可接收的 composer 上出现 DSH 原生 DropZone：「放入对话框，引用这个文件」。
- 只生成 `@path` 文件引用对象；不读取、不上传、不附加文件内容。发送后模型仍需调用文件工具读取（与 DSH 的 `@file` 语义一致）。
- **不接管**主对话框原有的文件拖拽：`Files`（系统文件）与 `application/x-dsh-file`（应用内原图）两个通道的 DSH 处理器保持不变。本功能只认自己的 `application/x-dsh-remote-wsl-file`。
- 投放时草稿被锁定：会话输入门面可用时发 `notify('error', …)`；拖拽期间会话被释放、输入门面不可用、或 `notify` 缺失/抛错时，发全局 failure 由 shell.overlay 的 DSH `Toast` 展示并写诊断日志——用户不会只看到「什么也没发生」。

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
| 纯路径 → 引用对象 | `src/client/client.workspace-drag.ref.ts` | 先归一化 WSL UNC 写法：`\\wsl.localhost\<distro>\…` / `\\wsl$\<distro>\…`（保留 `wsl$`）、正/混合斜杠（无字面反斜杠时）、`\\?\UNC\` / `//?/UNC/` / `\\.\UNC\` / `\\?\` 扩展前缀、缺前导 `\\`、多余前导斜杠；输出规范反斜杠 UNC。**所有写法都必须带 DSH 树 key 的 `/` 子路径边界**；没有 `/` 的纯反斜杠 UNC（含 `\\?\UNC\` / 缺前导纯反斜杠）fail-closed。POSIX、盘符、普通 SMB 仍返回 undefined。空白加 `@"…"` 引号；含双引号/控制字符，或带 `/` 的路径在子路径段含 `\` 时返回 undefined（fast-fail，不发坏引用）。无 DOM/React 依赖，Node 直接单测。 |
| 拖拽控制器 | `src/client/client.workspace-drag.controller.ts` | 无 React：`pointerdown`/`dragstart` 捕获监听、只增强 navigator 内 WSL UNC 文件行、只写独立 MIME、登记 composer、筛选目标、`drop()` 插入引用、失败快照、还原 `draggable` 与卸载。用假 DOM 在 `test/workspace-file-drag-controller.test.ts` 复跑。 |
| React / 槽位接线 | `src/client/client.workspace-drag.ts` | `conversation.input.overlay` 的隐藏 `ComposerProbe` 把 composer 卡片交给控制器；`shell.overlay` 的 `FileDropZones` 读快照，渲染 DSH `DropZone` 与失败 `Toast`；会话输入服务在每次事件里按需经 `ctx.get` 取。 |
| 用户文案 | `src/client/client.i18n.ts` 的 `drag.dropHere` / `drag.failed` | 中英逐键配对。`dragText` 优先 `boot.i18n`（官方 locale），未就绪/面板 chunk 失败时用 `createTranslator` + 内置字典；极端情况还有内置字面量回落。永不把这两个 key 当文案显示。 |
| 契约门禁 | `scripts/check-workspace-drag-contract.ts` | 读已安装 DSH 的 11 条源码/DOM 契约断言；严格模式无 DSH 退出 2；`--optional` 在无 `DSH_NODE_EXECUTABLE` 时明确 SKIP（设置 `DSH_DRAG_CONTRACT_REQUIRED=1` 可令 SKIP 判红）。优先 `DSH_NODE_EXECUTABLE`，`DSH_INSTALL_DIR` 可选覆盖或从 exe 推导。已接入 `verify` 末尾（可选模式）。 |

### 不变量（以及对应的可执行反向断言）

- **不变量 1：只有 navigator 内的 WSL UNC 文件行会被增强，且无法安全表示的路径不生成引用。**
  反向断言：`test/workspace-file-drag-controller.test.ts` 用假 DOM 对 navigator 内/外、本机盘符、普通 SMB、无预览 `span` 主操作、含 `\` 的 Linux 文件名、扩展 UNC 前缀、缺前导 `\\` 的 WSL 写法逐一触发 `pointerdown`，断言只有可表示/可归一化的 WSL UNC 行获得 `draggable="true"`；`test/workspace-file-drag-ref.test.ts` 对 12 种带 `/` 的写法变体断言归一化后的 ref，对空值/根/POSIX/控制字符/双引号/带 `/` 的子路径反斜杠断言返回 undefined，并对纯反斜杠无 `/`（`\\?\UNC\`、缺前导等）断言 fail-closed；语法拒绝用例也采用带 `/` 的形态，避免被无 `/` 门控提前拒绝而变成假覆盖；`isNormalizableWslUncFile` 的边界断言确认它只承诺归一化——尾部 `/`、`.`/`..`、引号/控制字符可使谓词为 true，但 `wslFileReference` 的 label/字符检查会返回 undefined，不能被当作引用门控复用。
- **不变量 2：本功能不使用对话框的两个既有拖拽 MIME。**  
  反向断言：单测断言 MIME 常量 ≠ `Files`、≠ `application/x-dsh-file`；控制器测试断言 `dataTransfer` 写出的键只有 `application/x-dsh-remote-wsl-file`；契约门禁断言 DSH 附件 drop 的 MIME 闭集仍是 `Files` + `FILE_DRAG_TOKEN_TYPE`；实机 `dragstart` 的 `dataTransfer.types` 同值佐证。
- **不变量 3：投放不依赖或修改系统文件拖拽的处理器。**  
  反向断言：控制器根本不在 `drop` 事件上为 `Files`/`x-dsh-file` 注册处理器，DropZone 只在本插件拖拽状态存在时出现；契约门禁断言附件 MIME 闭集；实机用合成 `File` 的 `DataTransfer` 走 `dragenter → dragover → drop`，两个已插入的 chip 保留，另出现 DSH 自己的上传附件卡 `coexist-probe-2.txt`，三个事件的 `defaultPrevented` 均为 true。
- **不变量 4：拖拽结束（投放/取消/失焦/卸载）后不留临时 `draggable`、目标或状态；只把引用插入可编辑且可插入的目标。**
  反向断言：控制器测试覆盖 `dragstart` 只把可编辑/可插入/未被遮挡的 composer 列为目标；`drop` 顺序为 `canInsertReferences → focus → addReferences`，插入对象与 `wslFileReference` 逐字段相等；第二次 `drop` 无副作用；`dragend` / `blur` / `dispose` 后 `draggable` 还原、状态清空、`dispose` 后事件不再增强行；实机复核同样读到拖后 `draggable` 全为 null、`[data-drop-zone]` 为 0。
- **不变量 5：失败必须可见（不静默）。**
  反向断言：控制器测试覆盖「投放时会话消失」「草稿锁定但 `notify` 可用（发会话提示，不发全局 Toast）」「`notify` 缺失/抛错（发全局 failure 并留日志）+ `dismissFailure` 清理」；`test/workspace-file-drag-i18n.test.ts` 断言 zh/en 词条齐全且内置 translator 不返回裸 key。实机把草稿 `contenteditable` 置 false 后经 DropZone 合成投放，未新增 chip，页面出现 `role=alert`「无法把文件引用插入草稿，请重试」且状态清理。

> 实机/浏览器验证是一次性的补充证据（临时脚本与 `_tmp` 不入库）；仓库内可随时复跑的是 `test/` 下这三组测试与 `npm run check:drag-contract(:optional)`。上一轮文档把全部检查都叫“反向断言”不准确，现已区分。

## 兼容性边界与已知限制

- **DSH 版本耦合（0.3.0-rc.2）**：内置文件树本来没有拖拽钩子，本功能在文档层识别它的 DOM。DSH 升级改变 `data-files-entry` / `data-files-path` / `li > div > 主操作` 结构、composer 的 `data-composer-card`、`useDocumentPortal`/槽位形状，或上游以后原生加了拖拽时，必须重新评估。`check:drag-contract` 逐项检查已安装包源码；本版 **11/11 PASS**，接入 `verify`（无 DSH 环境明确 SKIP，不算通过）。DOM 结构不匹配时不会崩页面，表现为「没有拖拽」，需要靠门禁提前发现。
- **只增强右侧栏的 WSL UNC 工作区文件**：
  - 不增强本机 Windows 工作区（盘符路径）、普通 SMB 共享、POSIX 单斜杠路径；
  - 不增强 WSL preset 但 cwd 为 Windows 盘符的会话（树里是盘符路径）；
  - 不增强目录行、其他面板（如变更列表）里复用 `sidebar.files.tree` 的文件行，也不增强插件自己的「WSL 工作区」浏览列表。
- **路径写法归一化（0.13.1）**：自动识别并规范 `wsl$`、正/混合斜杠（没有字面反斜杠时）、`\\?\UNC\` / `//?/UNC/` / `\\.\UNC\`、`\\?\wsl.localhost\…`、缺前导 `\\`、多余前导斜杠——**前提是带 DSH 的 `/` 子路径边界**（例如 `\\?\UNC\wsl.localhost\Ubuntu\home\g\proj/README.md`）；`wsl$` 保留原主机名；输出是完整反斜杠化的规范 UNC，引用语义不变。POSIX `/home/…`、Windows 盘符 `C:\…`、普通 SMB 不归一化（仍不增强）；纯反斜杠无 `/` 一律拒绝（见下一条）；本版不做“去掉 WSL 前缀改用 POSIX 引用”或“自动补发行版”。
- **带 `/` 的 DSH 树 key，子路径含 `\` 时拒绝拖拽**：Linux 允许文件名含反斜杠，但 UNC 没有转义，`\\wsl.localhost\…\proj/a\b.txt` 会被 Windows / 本仓 `parseUnc` 当成目录分隔符，变成另一个文件。DSH 树 key 是「UNC 根 + `/` + 子路径」；在第一个 `/` 之后出现 `\` 一律 fail-closed 返回 undefined（与 `src/unc-path.ts` 的 `wslUncPath` 拒绝不变量同源）。此类文件行不会被设为 draggable。
- **纯反斜杠（完全没有 `/`）一律 fail-closed**：无论是否带 `\\?\UNC\` / `\\?\` 扩展前缀或缺少前导 `\\`，纯反斜杠 UNC 都没有可信的 DSH 子路径边界。Linux 文件名里的字面 `\` 与 UNC 分隔符在纯反斜杠里无法区分；接受它可能把 `...\proj\a\b.txt` 变成指向 `/home/g/proj/a/b.txt` 的引用，而调用者可能指的是文件名 `a\b.txt`。DSH 树 key 总会用 `/` 追加子项；归一化只接受带 `/` 的形态（如 `\\?\UNC\wsl.localhost\Ubuntu\home\g\proj/README.md`）。没有 `/` 时 `isNormalizableWslUncFile` 返回 false、`wslFileReference` 返回 undefined（已恢复前次评审的负向断言）。
- **只拖进 composer**：不支持拖到 Windows 资源管理器 / 其他应用（那需要另一套原生文件物化；不做）。不是 `Files` 拖拽的替代品。
- **永远插入文件引用，不上传字节**：图片文件也生成 `@path` 文件引用，而不是图片附件；与桌面端从资源管理器拖图片（直传/作为附件）刻意不同，避免插件去读取 WSL 文件内容。文件引用对模型可见的只是文本路径，内容仍由模型调用工具读取。
- **仅指针拖拽**：触屏/键盘没有拖拽手势；键盘仍可用文件树的点击预览与 `@` 菜单。隐藏/不可编辑/正在发送的草稿不接收；草稿被锁定期间拖入会显示失败提示且不写入。
- **需要文件真实存在**：drop 本身只插入引用；随后 chip「可打开」、发送后的路径解析依赖 DSH 的 workspaceFiles / 文件工具 + WSL 守护（与现有 WSL 工作区一致）。上一轮实测点击 `hello world.md` chip 成功在右侧打开预览，显示内容 `space name file`；控制器重构后本轮复核的是原生拖拽与失败路径，未重复点 chip。
- **验证范围**：下列验证证据在隔离宿主（独立 `DSH_HOME`、独立测试 profile 与临时 WSL 目录）里完成，当时不触碰用户正在运行的 Desktop 窗口与真实会话。用户报告 Desktop 拖动无效后的追加检查见文末「真实 Desktop 追加验证」；该节也如实记录了主窗口仍未能用真实系统鼠标复验的部分。

## 验证证据（2026-12-16，Asia/Shanghai）

测试夹具：WSL `debian-u8-1:/home/g/dsh-wsl-drag-test`，`README.md`、`hello world.md`、`nested-note.txt`；隔离 `DSH_HOME` 为 `_tmp/dsh-web-test-home`（不入库，已清理）。独立宿主由 `dsh --profile wsl-drag-test --no-open --port 0` 启动，profile 只挂载本仓库 `link:D:/project/dsh1/dsh-remote-wsl`，由 eager Web UI + 真实 WSL 守护工作。**review 修复后重新建了隔离宿主，重跑了下表标记「复核」的行（对应 `7e64998`）。0.13.1 的归一化只改 `client.workspace-drag.ref.ts` 的纯路径层：本轮做了 21 条拖拽测试（Windows + WSL Linux）与全量 verify；没有重新启动隔离宿主做 0.13.1 的实机复核。**

| 项目 | 结果 |
|---|---|
| `node --experimental-strip-types --test test/workspace-file-drag-ref.test.ts test/workspace-file-drag-controller.test.ts test/workspace-file-drag-i18n.test.ts` | **22 pass / 0 fail**（12 + 7 + 3）；另在 WSL Debian 的 Linux Node v26.13.1 跑同组 22 pass / 0 fail |
| 0.13.1 归一化：`wsl$`、正/混合斜杠、`\\?\UNC\` / `//?/UNC/` / `\\.\UNC\`、`\\?\wsl.localhost\…`、缺前导 `\\`、多余前导斜杠（均带 `/` 子路径边界） | 12 种带 `/` 的写法变体归一到同一规范 ref；`wsl$` 保留原主机名；POSIX/盘符/普通 SMB 仍为 undefined；带 `/` 的子路径含 `\` 仍 fail-closed；纯反斜杠无 `/`（含 `\\?\UNC\` 与缺前导纯反斜杠）全部拒绝，见 `test/workspace-file-drag-ref.test.ts` |
| `npm run typecheck` | 通过（0 error） |
| `npm run build` | 通过；`lib/client.js` 约 162.1kb，含控制器拆分、失败 Toast 接线与路径归一化 |
| `npm run check:drag-contract` | **PASS 11/11**（DSH 0.3.0-rc.2）；清掉 `DSH_INSTALL_DIR`、只留 `DSH_NODE_EXECUTABLE` 时同样 PASS（从 exe 推导） |
| 门禁反向断言：把已安装 DSH 的 `FileTree.tsx` 复制到临时目录，只删掉 **file 行**的 `data-files-path` 属性 | **FAIL 2/11，exit 1**（directory 行仍在不会让它假绿） |
| 门禁 SKIP 语义：清掉 DSH 环境变量 | `--optional` → 明确 SKIP、exit 0；同环境加 `DSH_DRAG_CONTRACT_REQUIRED=1` → ABORT、exit 2 |
| `npm run verify`（语法+契约+preset+banner+类型+全部测试+可选拖拽契约） | 通过；tests 404，pass 391，skipped 13，fail 0；本轮 DSH 环境下尾部契约 11/11 PASS |
| 复核·原生拖拽 `README.md` → composer | 成功；Lexical 中 chip `{source:"reference", ref:"@\\\\wsl.localhost\\debian-u8-1\\home\\g\\dsh-wsl-drag-test\\README.md", label:"README.md", appearance:"file", invalid:false}` |
| 复核·原生拖拽 `hello world.md` → composer | 成功；ref 为 `@"\\\\wsl.localhost\\debian-u8-1\\home\\g\\dsh-wsl-drag-test\\hello world.md"`，与前一个 chip 并存；拖后三个行内按钮 `draggable` 均为 null，`[data-drop-zone]` 为 0 |
| 复核·`dragstart` 数据 | `dataTransfer.types === ["application/x-dsh-remote-wsl-file"]`；不出现 `Files` / `application/x-dsh-file`；DropZone/Toast/ReferenceIconRegular 在真实页面的 `__dshRwUI` 均为 function |
| 复核·锁定草稿的失败反馈（合成 `pointerdown`/`dragstart`，把 `contenteditable` 置 false 后向 DropZone 发 `drop`） | 没有新增 chip；页面出现 `role=alert`「无法把文件引用插入草稿，请重试」；`[data-drop-zone]` 为 0、`draggable` 全为 null |
| 复核·主对话框既有文件 drop | 合成 `Files` 的 `DataTransfer`（`coexist-probe-2.txt`）触发 DSH 附件卡 `TXT 28B`，既有两个 chip 完好；`dragenter`/`dragover`/`drop` 的 `defaultPrevented` 均为 true |
| 上一轮·非法投放清理（拖到左侧「插件」按钮） | chips 数不变（仍 2），`[data-drop-zone]` 为 0，行内按钮 `draggable` 均为 null |
| 上一轮·点击文件行/点击 chip | 拖拽验证后点击 README 行仍打开 Markdown 预览；点击 `hello world.md` chip 打开该文件预览（`space name file`）；重构后未重复 |
| **未在本轮自动化验证** | 从 Windows 资源管理器进行真 OS 鼠标拖入（只验证了同一 `Files` 处理器分支与合成附件卡）；应用内图片 `application/x-dsh-file` 拖出/拖回（该路径不经过本插件分支，未改动）；`resolveInput` 不可用时的**全局 Toast 实机呈现**（控制器测试断言了 failure 快照与日志，React 层在本轮只验证了 Toast 原语存在；实机触发的是会话 `notify` 路径）；用户正在使用的 Desktop 窗口中的即时验收 |

本轮实机脚本与截图在 `_tmp/ego-wsl-drag2/`，随临时 `DSH_HOME` 已清理、不入库；截图副本仍是 `assets/screenshot-workspace-file-drag.webp`（UI 文案未变）。上一轮 `_tmp/ego-wsl-drag/` 也已清理。WSL 夹具 `/home/g/dsh-wsl-drag-test` 因删除命令被危险命令门禁拒绝而保留，可手动删除。

## 复核者检查点（下次改动先看）

1. 若 DSH 升级：先 `npm run check:drag-contract`（严格）或 `npm run check:drag-contract:optional`（无 DSH 时明确 SKIP）；`npm run verify` 已包含可选版本，`DSH_DRAG_CONTRACT_REQUIRED=1` 可把 SKIP 判红。门禁红时不要放宽正则，先重读升级后的 `FileTree.tsx` / `FileNavigator.tsx` / drop-events / 会话输入源码。
2. 若改拖拽行为：改 `src/client/client.workspace-drag.controller.ts`（纯控制器）或 `client.workspace-drag.ts`（React 壳）；维持「只 arm navigator 内可表示的 WSL UNC 文件行」「MIME 独立」「不在 `Files` / `x-dsh-file` 上 preventDefault」「失败可见」四条；补 `test/workspace-file-drag-controller.test.ts` 的假 DOM 用例；跑 `npm run build && npm run verify`。
3. 若 DSH 以后原生支持文件树拖拽：用其事件/数据，不再做 DOM 增强；当前代码遇到行内主操作已有 `draggable="true"` 时会主动让位。

## 真实 Desktop 追加验证（2026-12-16 晚，用户反馈「重启后还是没实现拖拽」之后）

这一节是发布后排查用户真实 Desktop 的记录；**没有改 `src/`，也没有重新发布**。前文「验证范围」写的是当时的隔离范围，已被本节补充。

### 主窗口（真实 profile、真实会话）

- 主窗口 `window.__DSH_BOOT__.entries` 里 `dsh-remote-wsl` 的 rev 是 `2fafd9ffa6ab`，与隔离 Desktop 成功实例一致；真实 profile 的 `node_modules/dsh-remote-wsl` Junction 仍指向 `D:/project/dsh1/dsh-remote-wsl`。
- 用 CUA + DevTools Console 直接检查真实页面：`__dshRwUI.DropZone` 是 function，`[data-dsh-remote-wsl-file-drop-probe]` = 1，`[data-files-navigator]` = 1；在 `OpenAPI-Gateway` 的 `筛选KKFILE漏洞并下载推荐jar` 会话里，`[data-composer-card]` 的草稿 `contenteditable=true`、中心点命中卡片自身。文件行路径为 `\\wsl.localhost\debian-u8-1\home\g\project\OpenAPI-Gateway/ICC-现场/…`。
- 在该会话对一个嵌套 `.md` 文件行合成 `pointerdown`：`draggable` 变为 `"true"`；合成 `dragstart` 后 DropZone 出现，`getBoundingClientRect` 为 `[296,445,361,144]`，与 composer 卡片 rect 相同，`dataTransfer.types=["application/x-dsh-remote-wsl-file"]`。随后合成 `dragend` 清理，草稿未改。
- 在真实 Desktop 新建的 `/home/g/dsh-wsl-drag-test` 会话中，合成 `pointerdown → dragstart → dragenter → dragover → drop`（同一 DropZone）后，Lexical 草稿出现 `README.md` 引用 chip；证明真实主窗口里的登记、目标筛选、DropZone 与 `addReferences` 路径都可用。
- **未能在主窗口验证**：真实物理鼠标的完整拖动。CUA `cua.getCapabilities()` 报告 `systemInput:false`；window-message 的 `window.drag`/`mouseMove` 只能产生 `dragstart` 与短暂 DropZone，随后 `pointercancel → dragend`，没有 `drop`。用 DSH 自带的 Session 行拖拽作对照也得到同样的提前 `dragend`，所以这不能归因于本插件。主窗口没有打开 `--remote-debugging-port`，我无法向它注入 CDP 的可信鼠标事件。

### 第二个隔离的真实 DSH Desktop（CDP 可信鼠标）

- 为了补上「真实 Electron 主进程 + 真实原生 HTML5 drag/drop」的证据，复制真实 `desktop` profile 到临时 `DSH_HOME`、使用独立 `userData` 和 `--remote-debugging-port=9333` 启动第二个 `DeepSeek Harness.exe`（Electron 44 / DSH 0.3.0-rc.2）。同一 `dsh-remote-wsl` rev `2fafd9ffa6ab`。
- 在该实例的新 WSL 会话、内置右侧栏「文件」页中，对 `README.md` 发 `Input.dispatchMouseEvent`：`mouseMoved → mousePressed → 24 步 mouseMoved（按住左键）→ mouseReleased`。事件序列为 `pointerdown → mousedown → dragstart → 多次 dragenter/dragover → drop → dragend`；拖拽中 DropZone `data-active=true`，松手后 composer 文本为 `README.md` 并出现引用的 chip，行内 `draggable` 还原为 null。这是浏览器输入管线产生的原生拖拽，不是 JS `dispatchEvent` 合成事件。
- **实例差异**：这个隔离 Desktop 的 client bundle 没有包含 `dsh-prompt-enhance` 与 `dsh-client-ui-sidechat` 两个客户端入口（与隔离 Web 宿主相同，原因是复制 profile 下这两个插件的宿主依赖解析失败）；真实主窗口包含它们。已读其源码，前者只注册提示词按钮/撤销条与 keydown，后者只在自身选择按钮上 `preventDefault`，都不挂文件行 drag/drop；但严格说这不是与主窗口完全等价的 bundle。
- 临时实例、`DSH_HOME`、`userData`、CDP 调试脚本已停止并清理；真实主窗口的 DevTools 诊断监听已通过重载 renderer 清掉，并恢复到本会话。真实主窗口另有我新建的 `/home/g/dsh-wsl-drag-test` 新会话（含未发送的 `README.md` 引用 chip，未发送任何消息）。

### 仍未解决的问题

用户重启后的真实主窗口中，**物理鼠标从文件行拖到 composer 仍没有可复现的通过证据**。已排除的部分：版本/构建未刷新、register/探针/DropZone 缺失、草稿不可编辑、目标被遮挡、引用插入路径失效、隔离宿主不工作。仍需在一个真实系统鼠标拖拽上同时看到主窗口的 `dragstart → dragover → drop`，或者确定用户实际拖拽命中的不是可拖的文件行。CUA 当前没有 system input，本会话内无法补上这一次物理拖拽；不能据隔离实例通过就宣称该用户问题的根因已经消除。
