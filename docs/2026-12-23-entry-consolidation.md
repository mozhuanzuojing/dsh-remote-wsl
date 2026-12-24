# 2026-12-23 入口收敛：一个工作台，三个各司其职的入口

## 问题

会话顶部标签栏同时出现 `WSL 主机`、`WSL 资源管理器` 等入口；侧栏 `Remote-WSL`、`main` 面板、会话头 chip 又各自露面。看起来有「很多 WSL 入口」，实际是三件事叠在一起：

| 入口 | 回答的问题 | 权威数据 | 处理 |
|---|---|---|---|
| 会话头 `本机 >` chip | 这一轮会话实际跑在哪 | 官方 `workingDirectoryHost` / `workingDirectory` 投影 | **保留**（只读常驻状态） |
| 侧栏 `Remote-WSL` + `main` key | 整台 WSL 主机与工作区怎么管 | 插件 `explorer.snapshot` 等 | **保留为唯一主入口** |
| `conversation.view` `WSL 主机`（order 50） | 会话内直达工作台 | 同 HostCenter | **与旧资源管理器标签合并为一个 `WSL` 标签** |
| `conversation.view` `WSL 资源管理器`（order 60） | 旧文件/目录/工作区面板 | 旧 Panel | **并入工作台分页**，不再独立占标签 |

第一轮曾把两个 `conversation.view` 都撤掉，只留侧栏入口；用户反馈「功能是不是缺失了」后复核：**能力没删，但会话内直达入口确实丢了**。第二轮恢复为一个统一的 `WSL` 标签（id `remote-wsl`，order 50），它渲染的 HostCenter 与侧栏入口同源，页内再分「主机总览 / 文件与工作区」。入口数从「chip + 2 个 WSL 标签 + 侧栏」收敛为「chip + 1 个 WSL 标签 + 侧栏」，每个入口回答的问题不同。

## 改后结构

```
入口（面）                       组件/数据
──────────────────────────────────────────────────────────────
会话头 chip                      HostChip（只读官方投影，弹层复用 HostConsole）
侧栏 Remote-WSL ── main 面板 ──▶ HostCenter 整页
会话顶部唯一 WSL 标签 ─────────▶ HostCenter 整页（同一个组件）
                                   ├─ 主机总览  ── HostConsole（snapshot/daemon/diagnose）
                                   └─ 文件与工作区 ── Explorer（原 createPanel 返回值）
```

- `src/client/host-center.ts`：`createHostSurfaces(ctx, api, i18n, { Explorer })`；`HostCenter` 页内 `role="tablist"` 两个分页，`ArrowLeft/Right` 切换；dialog 变体（chip 弹层）仍只渲染主机总览。
- `src/client/index.ts`：注册 `sidebar.panellist`（id `remote-wsl`）和 `main`（key `remote-wsl`）、`conversation.session.header.actions` 的 chip、以及唯一一个 `conversation.view`（id `remote-wsl`，order 50，渲染 `HostCenterSlot`）；`remote-wsl-explorer` 注册已删除，`PanelSlot` 删除。
- `src/client/client.i18n.ts`：删 `view.explorerTitle`；保留 `view.title`（中英均为 `WSL`）；加 `hc.tabHost` / `hc.tabFiles` / `hc.tabsLabel`（中英成对）。
- `test/entry-consolidation.test.ts`：源码结构回归锁，锁住入口数量、id/key 同名、单一 `conversation.view`、旧资源管理器作为分页仍被渲染。

## 不变量（可执行反向断言）

1. `src/client/index.ts` 中 `name: "conversation.view"` 恰出现 1 次，id 为 `PANEL_ID`，渲染 `HostCenterSlot`；不得出现 `remote-wsl-explorer`。
2. `sidebar.panellist` 与 `main` 各恰一处，且 id/key 同为 `PANEL_ID`。
3. `createHostSurfaces` 必须收到 `Explorer`，分页里必须渲染 `React.createElement(Explorer, {})`——旧资源管理器能力不能丢。
4. 中英字典键集合相等、成对出现（`npm run check:contract`）。

## 未做 / 后续

- 未把旧 Panel 的大块逻辑逐块重写进 HostConsole：本次是入口层收敛与能力并入，分页内部仍保持原实现，降低回归风险。
- 未改 package 版本号 / 未打 tag；发布时按发布流程更新版本与 release notes。
- 真机视觉回归（DSH Desktop 重载后截图确认：顶部只有一个 `WSL` 标签、侧栏入口打开后两分页切换正常）作为发布前验收项。

## 2026-12-24 补充：目录选择框闪烁

现象：工作台「选择目录…」打开的官方 `directory.browser.dialog` 一直停在「加载中…」并闪烁。

根因：官方 `DirectoryBrowser` 的打开 effect 依赖 `[open, navigate, supersede]`，其中 `navigate` 依赖 `listDirectory` 的函数身份；HostCenter 之前把 `listDirectory` 写成每次渲染新建的内联箭头函数，父级 workbench 重渲染就重置对话框并重新扫描。

修复：`HostConsole` 用 `React.useCallback` 固定 `listPickerDir`（依赖 `[api, cwd, pickerBase]`），Factory 只接收这个稳定引用；`test/host-picker-stability.test.ts` 锁住该不变量。

### 同类排查结论

| 位置 | 结论 |
|---|---|
| `useDialogFocus` | **发现同类隐患并修复**：effect 依赖里含 `onClose`，而 `ConfirmLayer` 每次渲染传新的内联 `onCancel`；弹层打开期间父级重渲染会把焦点重置回初始控件并重装监听。改为 `onCloseRef`（与官方 `useModalLayer` 同形），依赖收窄为 `[open, ref, initialSelector]`。 |
| `useHostData` | 安全：`load` 依赖 `[api]`（api 进程级单例），effect 仅 `[load]`；快照只在挂载或显式刷新时加载。 |
| `DirectoryBrowser` 其它 effect | 官方组件内部依赖都是自身稳定回调/原始值；我们传入的 `onOpen` / `onClose` 不在其加载 effect 依赖里，唯一不稳定输入是 `listDirectory`（已修）。 |
| 旧资源管理器 `client.panel.*` | 安全：`listPath` 等 useCallback 依赖为空；自动重探/自动起守护/目录初始化等 effect 都有 ref 或冷却/attempted 守卫，不会随父级重渲染循环；`UI.Modal` 内部亦把 `onClose` 放 ref，依赖仅 `[dialog, open]`。 |
| HostCenter 分页切换 | 切换分页会卸载/重挂载 HostConsole（重新读取一次快照），属预期行为，不是重复请求循环。 |
