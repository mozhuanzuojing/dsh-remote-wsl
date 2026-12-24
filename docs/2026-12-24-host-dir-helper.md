# 2026-12-24 目录选择器加速：常驻 WSL 列目录 helper

## 现象

主机工作台「选择目录…」能正常加载，但点目录进入下一层明显慢（每层约 1–1.7s）。

## 根因（实测）

- 原来每次 `explorer.listHostDir` 都 `spawn wsl.exe -d <distro> --exec bash -c 'exec node -e <script> <path> <limit>'`；
  实测单次 **640–840ms**（WSL 进程 + bash + Node 启动都算在里面）。
- 官方 `DirectoryBrowser` 每进一层还会**顺序**列两次：目标目录 → 父级目录（形成 Miller 分栏），一次点击约 1.3–1.7s。

## 方案

新增 `src/host-dir-helper.ts`：宿主按发行版保留一个常驻 WSL Node helper（`wsl.exe … bash -c 'exec node -e <script>'`），
通过 stdin/stdout JSON 行协议列目录：

- 请求 `{id, path, limit}` → 响应 `{id, ok, path, home, entries, truncated}`（与 `DirectoryBrowserListing` 同形）；
- helper 内并发处理多个请求（`fs.promises`），同一 helper 进程服务所有目录点击；
- 空闲 30s 发送 `{type:"exit"}` 自动退出；请求超时（20s）杀进程并在下次重新拉起；
- helper 起不来/中途退出时返回 `reason:'helper'`，`explorer.listHostDir` 回退到原有单次 `runWslListDir` 路径，失败语义不降级；
- 不写临时文件；node 路径与脚本文本仍作为独立 argv 传给 bash（不拼 shell）。

## 实测

`explorer.listHostDir` handler 端到端：

| 请求 | 耗时 |
|---|---|
| 首次 `/home/g/project`（含 helper 冷启动） | 418ms |
| 之后 `/home/g/project/dsh1` | 1ms |
| 再回去 `/home/g/project` | 1ms |
| `/home/g/project/meta` | 1ms |

并发的父级 + 子级两个请求共用 helper 完成，总计约 1ms（首次之后）。

## 测试

`test/host-dir-helper.test.ts`：argv 不落临时脚本、多请求复用同一个 helper、ENOENT/ENOTDIR → notfound、helper 退出 → 回退信号、abort 立即返回。
`test/list-host-dir.test.ts` 既有纯函数回归锁保持通过。
