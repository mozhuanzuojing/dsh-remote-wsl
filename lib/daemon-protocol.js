/**
 * daemon-protocol.ts —— T3 拆分自 `daemon-client.ts`（1068 行）的 **协议/IO 层**：路径与槽位元数据、进程扫描、WSL 脚本执行、TCP 调用与握手。
 *
 * 来源：`src/daemon-client.ts` @ sha256 cb420d25ef1bcf9535cbf2f3dbb3faad95fa0d5321b31d0ca798103de59dbed1（原文件已备份到
 * `spike/verify/explorer-20261012/arch-t3/backup/daemon-client.cb420d25.ts.bak`）。
 * **代码逐字搬移**（由 `arch-t3/tools/apply-split.ts` 按行区间生成），未改写实现。
 * 导出：路径/元数据/slot 发现/扫描/`wslRunScript`/`tcpCall`/`handshake`/`callDaemon`/`daemonPrompt`；`sleep` 额外导出供 lifecycle 复用。
 *
 * 零构建纪律：只用可擦除语法；相对导入带 `.ts`；只引 `node:` 内置与同目录相对模块。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { pooledCall, pooledCallBatch, poolStats, disposePool } from './daemon-conn.js';
// ── 原 daemon-client.ts 第 25-25 行 ──
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// ── 原 daemon-client.ts 第 28-32 行 ──
export function unc(distro, linuxPath) {
    return `\\\\wsl.localhost\\${distro}\\${linuxPath.replace(/^\//, '').replace(/\//g, '\\')}`;
}
/** Windows 绝对路径 → WSL 的 /mnt/<drive> 路径（守护脚本自己就住在这个插件目录里）。 */
// ── 原 daemon-client.ts 第 33-39 行 ──
export function winToWsl(winPath) {
    const p = String(winPath).replace(/\\/g, '/');
    const m = /^([A-Za-z]):\/(.*)$/.exec(p);
    return m ? `/mnt/${m[1].toLowerCase()}/${m[2]}` : p;
}
/**
 * 守护脚本的 WSL 路径 —— 从**本模块自己的位置**推导，插件被装到哪就在哪。
 *
 * 2026-11-24（npm 分发）：Node 的类型擦除**明确拒绝 `node_modules` 里的 `.ts`**
 * （`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），所以安装形态必须用构建产物 `daemon.js`。
 * 判据是"与**本文件同目录**的那个存在"：源码形态 `src/daemon.ts`、安装形态 `lib/daemon.js`
 * （两者互不干扰，因为 `import.meta.url` 指向的是**已加载的那个**目录）。
 */
export function daemonScriptWsl() {
    const here = (rel) => fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(here('./daemon.js')))
        return winToWsl(here('./daemon.js'));
    return winToWsl(here('./daemon.ts'));
}
// ── 原 daemon-client.ts 第 44-45 行 ──
export const stateDirLinux = (cfg) => `${cfg.wslHome}/.dsh/remote-wsl`;
/** 元数据按**槽位**分文件（槽位 = 启动时请求的端口）⇒ 两个守护并存互不覆盖元数据。 */
// ── 原 daemon-client.ts 第 46-46 行 ──
export const metaLinux = (cfg, slot = cfg.daemonPort) => `${stateDirLinux(cfg)}/daemon.${slot}.json`;
// ── 原 daemon-client.ts 第 47-53 行 ──
export const tokenLinux = (cfg, slot = cfg.daemonPort) => `${stateDirLinux(cfg)}/daemon.${slot}.token`;
/**
 * 启动脚本**按槽位分文件**（`launch.<slot>.sh`）。
 * 为什么不能是单文件：两个槽位同时启动会互相覆盖 —— task-4 实测出现过
 * "A 要 8759 却握手到 8760（`daemon.8759.json` 记 `port:8760`）、真正监听 8759 的守护**完全没有元数据**、
 * 终态 3 个守护而只请求 2 个"的竞态。写入还必须**原子**（tmp + rename）：直接写会让并发读者看到**半截脚本**。
 */
// ── 原 daemon-client.ts 第 54-54 行 ──
export const launchLinux = (cfg, slot = cfg.daemonPort) => `${stateDirLinux(cfg)}/launch.${slot}.sh`;
// ── 原 daemon-client.ts 第 55-60 行 ──
export const logLinux = (cfg) => `${stateDirLinux(cfg)}/daemon.log`;
/**
 * 逐请求日志（0.12.4 起与 `daemon.log` 分开）：`recv op=…` 每请求一行。
 * 为什么分开：逐请求行会把 256KB 有界的 `daemon.log` 冲满，把启动/自退/拒绝这些**事后唯一能查的**
 * 生命周期行滚掉；顺带它经 stderr 落进 `launch-stderr.log`，一天能到十几 MB。
 * 数 "这次调用到底有没有到守护" 的读者（churn 验收、selftest）要看这个文件，不是 daemon.log。
 */
export const opsLogLinux = (cfg) => `${stateDirLinux(cfg)}/ops.log`;
/**
 * 过渡期兼容：单文件元数据（`daemon.json` / `daemon.token`）。
 * 为什么必须认它：旧版本的守护（或本插件升级前起的那个）仍可能活着并占着端口；
 * 不认它 ⇒ 新客户端会另起一个、而旧守护变成不可见的孤儿（占端口 + 占运行时）。
 */
// ── 原 daemon-client.ts 第 61-61 行 ──
export const legacyMetaLinux = (cfg) => `${stateDirLinux(cfg)}/daemon.json`;
// ── 原 daemon-client.ts 第 62-64 行 ──
export const legacyTokenLinux = (cfg) => `${stateDirLinux(cfg)}/daemon.token`;
/** 扫出所有槽位（配置端口排最前）——"发现已有守护"与 status 都不假设只有一个守护。 */
// ── 原 daemon-client.ts 第 65-81 行 ──
export function listDaemonSlots(cfg) {
    let names = [];
    try {
        names = readdirSync(unc(cfg.distro, stateDirLinux(cfg)));
    }
    catch {
        return [];
    }
    const slots = [];
    for (const n of names) {
        const m = /^daemon\.(\d+)\.json$/.exec(n);
        if (m)
            slots.push(Number(m[1]));
    }
    const pref = Number(cfg.daemonPort) || 8731;
    return [...new Set(slots)].sort((a, b) => (a === pref ? -1 : b === pref ? 1 : a - b));
}
/** 读某个槽位的元数据（不传槽位 ⇒ 扫全部，返回第一个能解析的）。 */
// ── 原 daemon-client.ts 第 82-94 行 ──
export function readDaemonMeta(cfg, slot) {
    const slots = slot ? [slot] : listDaemonSlots(cfg);
    for (const s of slots) {
        try {
            const m = JSON.parse(readFileSync(unc(cfg.distro, metaLinux(cfg, s)), 'utf8'));
            if (m && typeof m === 'object')
                return m;
        }
        catch {
            /* 试下一个槽位 */
        }
    }
    return null;
}
// ── 原 daemon-client.ts 第 95-108 行 ──
export function readDaemonToken(cfg, slot) {
    const slots = slot ? [slot] : listDaemonSlots(cfg);
    for (const s of slots) {
        try {
            const t = readFileSync(unc(cfg.distro, tokenLinux(cfg, s)), 'utf8').trim();
            if (t)
                return t;
        }
        catch {
            /* 试下一个槽位 */
        }
    }
    return null;
}
/** 元数据 + token 必须来自**同一个槽位**（拿 A 的端口配 B 的 token 必然 unauthorized）。 */
// ── 原 daemon-client.ts 第 109-135 行 ──
export function readDaemonRecord(cfg, slot) {
    const slots = slot ? [slot] : listDaemonSlots(cfg);
    for (const s of slots) {
        try {
            const meta = JSON.parse(readFileSync(unc(cfg.distro, metaLinux(cfg, s)), 'utf8'));
            const token = readFileSync(unc(cfg.distro, tokenLinux(cfg, s)), 'utf8').trim();
            if (meta && typeof meta === 'object' && token)
                return { slot: s, meta, token, legacy: false };
        }
        catch {
            /* 试下一个槽位 */
        }
    }
    if (!slot) {
        // 过渡期：单文件元数据里的守护也要被认出来（否则它会变成不可见的孤儿）
        try {
            const meta = JSON.parse(readFileSync(unc(cfg.distro, legacyMetaLinux(cfg)), 'utf8'));
            const token = readFileSync(unc(cfg.distro, legacyTokenLinux(cfg)), 'utf8').trim();
            if (meta && typeof meta === 'object' && token) {
                return { slot: Number(meta.port) || cfg.daemonPort, meta, token, legacy: true };
            }
        }
        catch {
            /* 没有旧记录 */
        }
    }
    return null;
}
/** 读守护日志尾部（诊断用；日志在 state 目录里，不落 /tmp）。 */
// ── 原 daemon-client.ts 第 136-149 行 ──
export function readDaemonLogTail(cfg, lines = 8) {
    try {
        return readFileSync(unc(cfg.distro, logLinux(cfg)), 'utf8').trim().split('\n').slice(-lines).join('\n');
    }
    catch {
        return '';
    }
}
/** 读逐请求日志尾部（`ops.log`；与生命周期日志分开，见 `opsLogLinux`）。 */
export function readDaemonOpsTail(cfg, lines = 4) {
    try {
        return readFileSync(unc(cfg.distro, opsLogLinux(cfg)), 'utf8').trim().split('\n').slice(-lines).join('\n');
    }
    catch {
        return '';
    }
}
/**
 * **孤儿发现**：在跑、但元数据缺失（或元数据是陈的）的守护进程。
 * 判据是**双重身份**（照 task-9 要求）：cmdline 命中本插件的守护脚本（`daemon.ts` / `daemon.mjs`）
 * **且** 带 `--state-dir <本插件 state-dir>` —— 只认自己的，避免误杀别人的进程。
 * 为什么需要：元数据文件被清/没写成时，守护就成了"工具发现不了也回收不了"的孤儿（task-4 实测）。
 *
 * ★★ F-50（2026-10-27 审查）：返回值是**可区分的** `{ ok, procs, error? }`，不再是裸数组。
 * 旧实现是 `catch { return [] }` —— 把「扫描失败」折叠成「没有守护进程」，于是调用方
 * （`ensureDaemon` 清陈旧元数据、`waitForSlotGone` 判「已停干净」、`stopAllDaemons` 判「全停完」、
 * `daemonSnapshot` 判孤儿）全都拿**失败**当**证据**，最坏情况是删掉活守护的元数据、把它变成
 * 不可发现的隐形孤儿，甚至对它发信号。
 * 契约：`ok:false` ⇒ `procs` 恒为空，且**不代表**「没有进程」；调用方**绝不**据此删除元数据 /
 * 判死 / 发信号，只能如实把 `error` 报给上层。
 */
// ── 原 daemon-client.ts 第 150-195 行 ──
export function scanDaemonProcesses(cfg) {
    let res;
    try {
        res = wslRunScript(cfg, scanDaemonProcessesScript(cfg), 20000);
    }
    catch (e) {
        // 连 spawn 都失败（没有 wsl.exe / distro 名非法…）：同样是「失败」，不是「没进程」。
        return { ok: false, procs: [], error: scanFailureText(`扫描脚本无法执行: ${e?.message ?? String(e)}`) };
    }
    return scanResultOf(res);
}
/**
 * 异步版的进程扫描（2026-10-27 审查 F-15）：控制面（status / stop / ensure / snapshot）原先全走
 * `spawnSync('wsl.exe')`，单次 0.3–1s、超时 20s ⇒ **同步阻塞宿主事件循环**，表现为整个 DSH GUI 卡顿。
 * 这里提供等价的异步实现，调用方（daemon-lifecycle 的 async 函数）应优先用它。
 *
 * F-50：返回 `{ ok, procs, error? }`；并且 `run` 可注入（默认 `wslRunScriptAsync`），
 * 让「失败 vs 真空」的判定能在**离线单测**里锁住，不需要真 WSL。
 */
export async function scanDaemonProcessesAsync(cfg, { run = wslRunScriptAsync } = {}) {
    let res;
    try {
        res = await run(cfg, scanDaemonProcessesScript(cfg), 20000);
    }
    catch (e) {
        return { ok: false, procs: [], error: scanFailureText(`扫描脚本无法执行: ${e?.message ?? String(e)}`) };
    }
    return scanResultOf(res);
}
/**
 * **纯函数**（F-50）：把「一次脚本执行结果」映射成扫描结果。
 *
 * 为什么单独抽出来：这是「失败 ≠ 空」的唯一判据点，必须能被 `test/daemon-scan.test.ts`
 * 直接喂假 runner 验证（不需要 wsl.exe、不需要 /proc）。
 * 规则：
 *   · `res.ok === true` ⇒ 解析 stdout，`ok:true`（输出为空 = **真的**没有进程）；
 *   · 否则 ⇒ `ok:false, procs: []`，`error` 取 stderr **尾部**（关键信息通常在最后一句：
 *     `wsl.exe` 的错误、bash 的 `No such file`、超时终止……），截断到 ~200 字符免得灌爆工具输出。
 *     **超时（status 124）也必须是失败** —— 超时留下的半截 stdout 不是真相，一律不解析。
 */
export function scanResultOf(res) {
    if (res?.ok !== true) {
        const why = Number(res?.status) === 124
            ? '扫描脚本超时被终止（status=124，/proc 内容未采完 ⇒ 不能当成「没有进程」）'
            : `扫描脚本失败（status=${res?.status ?? 'unknown'}）`;
        const detail = scanFailureText(res?.stderr ?? '');
        return { ok: false, procs: [], error: detail ? `${why}: ${detail}` : why };
    }
    return { ok: true, procs: parseScanOutput(res?.stdout) };
}
/** 失败原因文本（F-50）：只保留**尾部** ~200 字符，并把换行压成空格（一行输出才看得懂）。 */
function scanFailureText(text) {
    const t = String(text ?? '').replace(/\s+/g, ' ').trim();
    return t.length > 200 ? `…${t.slice(-200)}` : t;
}
/** 扫描脚本（同步/异步共用，避免两份判据漂移）。 */
export function scanDaemonProcessesScript(cfg) {
    const state = stateDirLinux(cfg).replace(/'/g, `'\\''`);
    return [
        `S='${state}'`,
        'for d in /proc/[0-9]*; do',
        '  [ -r "$d/cmdline" ] || continue',
        `  c=$(tr '\\0' ' ' < "$d/cmdline" 2>/dev/null) || continue`,
        '  case "$c" in *daemon.ts*|*daemon.mjs*|*daemon.js*) ;; *) continue ;; esac',
        `  case "$c" in *"--state-dir $S "*|*"--state-dir $S") ;; *) continue ;; esac`,
        `  p=$(printf '%s' "$c" | sed -n 's/.*--port \\([0-9]\\{1,\\}\\).*/\\1/p')`,
        `  m=$(printf '%s' "$c" | sed -n 's/.*--meta-port \\([0-9]\\{1,\\}\\).*/\\1/p')`,
        '  echo "${d#/proc/}|$p|$m"',
        'done',
        'true',
    ].join('\n');
}
/** 扫描输出解析（同步/异步共用）。 */
export function parseScanOutput(stdout) {
    const out = [];
    for (const line of String(stdout ?? '').split('\n')) {
        const t = line.trim();
        if (!t)
            continue;
        const [pid, port, metaPort] = t.split('|');
        if (!/^\d+$/.test(pid))
            continue;
        out.push({
            pid: Number(pid),
            port: port && /^\d+$/.test(port) ? Number(port) : null,
            metaPort: metaPort && /^\d+$/.test(metaPort) ? Number(metaPort) : null,
        });
    }
    return out;
}
/**
 * 在 WSL 里跑一段脚本 —— **必须 base64 管道进 bash**，不要写
 * `wsl.exe -d <distro> -- bash -c "<script>"`。
 *
 * 实测（2026-10-10 本机，task-9 排查）：后一种写法**不是 argv-exec**：命令串会先经过发行版的
 * **默认登录 shell**（本机是 zsh）展开一次 ⇒ `$var` 被外层吃掉、glob 被外层先展开。
 * 证据：`bash -c 'for x in a b c; do echo "x=[$x]"; done'` 打出 `x=[] x=[] x=[]`；
 * `bash -c 'i=5; echo "i=$i"'` 打出 `i=`；`$0` 报 `/usr/bin/zsh`。
 * base64 管道则把脚本原样交给 bash（同一脚本实测能正确扫出 `/proc` 里的守护进程）。
 */
// ── 原 daemon-client.ts 第 196-215 行 ──
export function wslRunScript(cfg, script, timeoutMs = 20000) {
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    try {
        const res = spawnSync('wsl.exe', ['-d', cfg.distro, '--exec', 'bash', '-c', `echo ${b64} | base64 -d | bash`], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: timeoutMs,
        });
        return {
            ok: res.status === 0,
            status: res.status,
            stdout: String(res.stdout || ''),
            stderr: String(res.stderr || ''),
        };
    }
    catch (e) {
        return { ok: false, status: -1, stdout: '', stderr: e?.message ?? String(e) };
    }
}
/**
 * `wslRunScript` 的**异步版**（2026-10-27 审查 F-15）：控制面（status / stop / ensure / snapshot）
 * 原先全走 `spawnSync('wsl.exe')`，单次 0.3–1s、超时 20s ⇒ 同步阻塞宿主事件循环，整个 GUI 卡顿。
 * 语义保持一致（base64 → bash，stdout/stderr 全收）；超时按 `status: 124` 返回。
 */
export function wslRunScriptAsync(cfg, script, timeoutMs = 20000) {
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    return new Promise((resolve) => {
        let child;
        try {
            child = spawn('wsl.exe', ['-d', cfg.distro, '--exec', 'bash', '-c', `echo ${b64} | base64 -d | bash`], {
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        }
        catch (e) {
            resolve({ ok: false, status: -1, stdout: '', stderr: e?.message ?? String(e) });
            return;
        }
        const out = [];
        const err = [];
        let done = false;
        const finish = (status) => {
            if (done)
                return;
            done = true;
            clearTimeout(timer);
            resolve({
                ok: status === 0,
                status,
                stdout: Buffer.concat(out).toString('utf8'),
                stderr: Buffer.concat(err).toString('utf8'),
            });
        };
        const timer = setTimeout(() => {
            try {
                child.kill();
            }
            catch {
                /* 已退出 */
            }
            finish(124);
        }, timeoutMs);
        child.stdout.on('data', (c) => out.push(c));
        child.stderr.on('data', (c) => err.push(c));
        child.on('error', (e) => {
            err.push(Buffer.from(String(e?.message ?? e)));
            finish(-1);
        });
        child.on('close', (code) => finish(code == null ? -1 : code));
    });
}
/**
 * 「端口上有没有人在听」的最小探针（2026-10-27 审查 F-18）。
 *
 * 判活不能只看 3s 的 status 应答：守护是单线程，provision/预热里 `spawnSync(curl)` 会把它按住
 * 几十秒 —— 于是"忙"被当成"死"，`daemonSnapshot` 把 pid 归进 orphans，`wsl_status` 再建议
 * `stop all=true`，用户照做就杀掉带会话的健康守护。连接能不能建立才是"进程还活着"的硬证据。
 */
export function tcpProbe(port, timeoutMs = 800) {
    return new Promise((resolve) => {
        let socket;
        let done = false;
        const finish = (open, kind, error) => {
            if (done)
                return;
            done = true;
            clearTimeout(timer);
            try {
                socket?.destroy();
            }
            catch {
                /* ignore */
            }
            resolve({ open, kind, error });
        };
        const timer = setTimeout(() => finish(false, 'timeout', `probe timeout after ${timeoutMs}ms`), timeoutMs);
        try {
            socket = net.connect({ host: '127.0.0.1', port });
        }
        catch (e) {
            finish(false, 'refused', e?.message ?? String(e));
            return;
        }
        socket.once('connect', () => finish(true, 'open'));
        socket.once('error', (e) => finish(false, e?.code === 'ECONNREFUSED' ? 'refused' : 'error', e?.message ?? String(e)));
    });
}
// ── 并发启动锁（2026-10-27 审查 F-05）──────────────────────────────────────
//
// 为什么需要：`ensureDaemon` 没有互斥。两个宿主（或同一轮的两次并行工具调用）会同时判定
// "槽位无守护"，然后各自启动 —— 槽位的 token / launch 脚本 / 元数据是**三份共享文件**，后写者
// 覆盖先写者；接着"无元数据 ⇒ 先收掉"的分支会把另一个宿主刚起的、带着会话的健康守护杀掉。
//
// 为什么用**目录**（mkdir 原子）：EEXIST 就是原子的抢占判据，不需要额外时间戳比较；陈旧锁按
// mtime 判定（ensure 正常耗时远小于阈值），崩溃残留能自愈。
export const ensureLockLinux = (cfg, slot = cfg.daemonPort) => `${stateDirLinux(cfg)}/ensure.${slot}.lock`;
/** 抢占脚本（纯构造函数，便于用 bash 单测）：成功输出 `LOCKED`，否则 `BUSY`。 */
export function acquireEnsureLockScript(lockLinux, staleSeconds = 120) {
    const d = `'${String(lockLinux).replace(/'/g, `'\\''`)}'`;
    const mins = Math.max(1, Math.ceil(Number(staleSeconds) / 60));
    return [
        `d=${d}`,
        // 2026-11-07 修复（首次安装 / 状态目录被清空时的"一直卡"）：
        // 状态目录（`<wslHome>/.dsh/remote-wsl`）原本只由 `launchDaemon()` 创建，而 `launchDaemon()` 在
        // **拿到启动锁之后**才跑 ⇒ 目录不存在时这里 `mkdir "$d"` 因父目录缺失恒失败 ⇒ 永远拿不到锁 ⇒
        // `acquireEnsureLockWithWait` 空等满 `daemonLockWaitMs`（默认 45s）后报「锁被另一个宿主持有」的
        // 误导错误，守护也永远起不来。先 `mkdir -p` 父目录（WSL 侧执行，umask 077 ⇒ 0700；UNC 的 chmod/创建
        // 不可靠，这里走 bash 更稳），让抢锁自给自足。
        'umask 077',
        `mkdir -p -- "$(dirname -- "$d")" 2>/dev/null || true`,
        'if mkdir "$d" 2>/dev/null; then',
        '  date +%s > "$d/ts" 2>/dev/null || true',
        '  echo LOCKED',
        'else',
        `  if [ -n "$(find "$d" -maxdepth 0 -mmin +${mins} 2>/dev/null)" ]; then`,
        '    rm -rf "$d"',
        '    if mkdir "$d" 2>/dev/null; then date +%s > "$d/ts" 2>/dev/null || true; echo LOCKED; else echo BUSY; fi',
        '  else',
        '    echo BUSY',
        '  fi',
        'fi',
    ].join('\n');
}
/** 释放脚本（纯构造）。 */
export function releaseEnsureLockScript(lockLinux) {
    return `rm -rf -- '${String(lockLinux).replace(/'/g, `'\\''`)}'\ntrue`;
}
/** 尝试抢占一次（不等待）。 */
export async function tryAcquireEnsureLock(cfg, slot, { staleSeconds = 120 } = {}) {
    try {
        const r = await wslRunScriptAsync(cfg, acquireEnsureLockScript(ensureLockLinux(cfg, slot), staleSeconds), 15000);
        return /^LOCKED$/m.test(r.stdout);
    }
    catch {
        return false;
    }
}
/** 释放锁（幂等；失败只记不抛）。 */
export async function releaseEnsureLock(cfg, slot, log = () => { }) {
    try {
        await wslRunScriptAsync(cfg, releaseEnsureLockScript(ensureLockLinux(cfg, slot)), 15000);
    }
    catch (e) {
        log(`释放启动锁失败（忽略）: ${e?.message ?? String(e)}`);
    }
}
/** 只有清指定槽位的元数据/token（并发守护隔离：绝不动别的槽位）。`legacy` 时清单文件那两个。 */
// ── 原 daemon-client.ts 第 236-291 行 ──
/**
 * 一条连接发一串帧、取**第一条非 hello 帧**即返回。
 *
 * 显式契约（2026-10-27 审查 F-54）：**一条连接只发一个请求**。当前所有调用方每连接只发 hello + 一个
 * 请求，所以不必按 `id` 配对；如果将来要复用连接并发多请求，必须先改成按 `id` 配对回包，否则应答
 * 会静默错配（这个假设以前只存在于代码里，没有写下来）。
 */
export function tcpCall(port, frames, timeoutMs, { host = '127.0.0.1', skipHello = true } = {}) {
    return new Promise((resolve) => {
        const t0 = Date.now();
        let sock;
        const finish = (v) => {
            try {
                sock?.destroy();
            }
            catch {
                /* ignore */
            }
            resolve({ ms: Date.now() - t0, ...v });
        };
        try {
            sock = net.connect({ host, port });
        }
        catch (e) {
            return finish({ ok: false, kind: 'refused', error: e?.message ?? String(e) });
        }
        sock.setEncoding('utf8');
        let buf = '';
        const timer = setTimeout(() => finish({ ok: false, kind: 'timeout', error: `no reply within ${timeoutMs}ms` }), timeoutMs);
        sock.once('connect', () => {
            for (const f of frames)
                sock.write(JSON.stringify(f) + '\n');
        });
        sock.on('data', (chunk) => {
            buf += chunk;
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                let m;
                try {
                    m = JSON.parse(line);
                }
                catch {
                    clearTimeout(timer);
                    return finish({ ok: false, kind: 'garbage', error: `non-JSON reply: ${line.slice(0, 160)}` });
                }
                if (skipHello && m?.op === 'hello')
                    continue; // 握手回包：继续等目标帧
                clearTimeout(timer);
                return finish({ ok: m?.ok !== false, msg: m });
            }
        });
        sock.once('error', (e) => {
            clearTimeout(timer);
            finish({ ok: false, kind: e?.code === 'ECONNREFUSED' ? 'refused' : 'error', error: e?.message ?? String(e) });
        });
        sock.once('end', () => {
            clearTimeout(timer);
            finish({ ok: false, kind: 'closed', error: 'connection closed before reply' });
        });
    });
}
/**
 * 一次**真实握手**：`hello` + token ⇒ 拿回本守护的身份应答。
 * 这是 R11 要求的就绪判据：守护自己打印的 `listening` 不算数。
 */
// ── 原 daemon-client.ts 第 292-302 行 ──
export async function handshake(cfg, port, token, timeoutMs) {
    const r = await tcpCall(port, [{ op: 'hello', token, client: `win-pid-${process.pid}` }], timeoutMs, {
        skipHello: false,
    });
    if (r.msg?.ok === true && r.msg.op === 'hello')
        return { ok: true, kind: 'ok', info: r.msg, ms: r.ms };
    if (r.msg?.error === 'unauthorized')
        return { ok: false, kind: 'unauthorized', error: r.msg.error, ms: r.ms };
    if (r.msg)
        return { ok: false, kind: 'garbage', error: `unexpected reply: ${JSON.stringify(r.msg).slice(0, 160)}`, ms: r.ms };
    return { ok: false, kind: r.kind, error: r.error, ms: r.ms };
}
/** 已握手连接上的一次调用（status / prompt / shutdown）：一条连接上 hello + op。 */
/**
 * 是否属于**可安全重试一次**的传输失败：连接被拒 / 在拿到回包前断开。
 *
 * 为什么 `timeout` / `error`（含 ECONNRESET）不算：请求可能已经送达并执行，重发会重复有副作用的操作；
 * 这与 prompt 的 F-10 语义 #10 一致。抽到协议层供 `index.ts` 与 fs provider 共用，避免两套判据漂移。
 */
export function isRecoverableDaemonTransport(kind) {
    return kind === 'refused' || kind === 'closed';
}
/**
 * 传输层失败的可操作提示（纯函数，便于单测）。
 *
 * 为什么必须把「socket reset」和「守护 op 返回失败」分开写：前者是 Windows↔WSL 通道/VM 问题，
 * 后者是守护里某个操作失败。实测 WSL VM 卡死时会出现 `read ECONNRESET` 或握手无回包；
 * 此时盲目 `wsl_daemon stop all` 只会增加误杀，先给用户「查 wsl_status / wsl --shutdown」的路径。
 */
export function transportErrorAdvice(kind, error) {
    const text = String(error ?? '');
    // 2026-11-24 根因：`connect EADDRINUSE 127.0.0.1:<port>` **不是**目的端口被占，而是 Windows 给这条
    // 出站连接分配不到**本地临时端口**（WinError 10048）。旧实现把这一类落到最后那句通用提示，把人往
    // "WSL 内存/swap"上引，方向是错的。
    if (/EADDRINUSE|EADDRNOTAVAIL/i.test(text)) {
        return ('；Windows 临时端口不够用了（不是守护挂了、也不是目的端口被占）：本机动态端口范围 16384 个' +
            '（49152–65535），每条连接关闭后占约 120s。等 1–2 分钟端口回收即可恢复；' +
            '频繁复现说明短连接太多 —— 升级到支持长连接复用（协议 v5）的宿主+守护，或减少大范围文件扫描');
    }
    if (/ECONNRESET|ECONNABORTED|EPIPE|socket hang up|closed before reply/i.test(text)) {
        return '；Windows→WSL socket 被重置：WSL 可能卡死/OOM；先关掉 WSL 内重负载并执行 wsl --shutdown 后重试（插件不会自动杀 WSL 或守护）';
    }
    if (kind === 'timeout' || /no reply within/i.test(text)) {
        return '；握手/调用超时：先用 wsl_status 看 `wsl exec` 健康度；不要据此执行 stop all';
    }
    return '';
}
// ── 原 daemon-client.ts 第 303-318 行 ──
export async function callDaemon(cfg, { port, token, req, timeoutMs }) {
    const hsTimeout = Number(cfg.daemonHandshakeTimeoutMs ?? 3000);
    const r = await tcpCall(port, [{ op: 'hello', token, client: `win-pid-${process.pid}` }, req], timeoutMs);
    if (r.msg !== undefined)
        return r;
    return {
        ...r,
        ok: false,
        error: `守护调用失败(${r.kind}): ${r.error}（Windows 侧 ${hsTimeout}ms 握手判据）${transportErrorAdvice(r.kind, r.error)}`,
    };
}
/**
 * 池化调用（协议 v5 的宿主侧新能力）：语义与 {@link callDaemon} 逐字相同，只是复用一条长连接。
 *
 * 为什么必须保留 `callDaemon`（短连接）而不是全改成池化：
 *  · `handshake` / `stop` / `prompt` 要的是"一条连接只承载一次交互"，它们的取消/超时/长任务语义与池化
 *    冲突（一次 prompt 可能几分钟，池里的空闲关闭和超时断开会把语义搅乱）。
 *  · 池只服务 `fs` / `search` / `status` 这类短请求 —— 也正是旧实现"每 op 一条连接"把 Windows 临时
 *    端口池打光的那些调用。
 */
export async function callDaemonPooled(cfg, { port, token, req, timeoutMs }) {
    const hsTimeout = Number(cfg.daemonHandshakeTimeoutMs ?? 3000);
    const r = await pooledCall(cfg, { port, token, req, timeoutMs });
    if (r.msg !== undefined)
        return r;
    return {
        ...r,
        ok: false,
        error: `守护调用失败(${r.kind}): ${r.error}（Windows 侧 ${hsTimeout}ms 握手判据）${transportErrorAdvice(r.kind, r.error)}`,
    };
}
/**
 * 池化批量调用：一次帧带走多条**只读** fs 调用（`{op:'fs', method:'batch'}`）。
 *
 * @returns `{ms, msg}`（`msg.result.results[i]` 逐条成败）或传输失败形状；
 *          `batchUnsupported: true` 表示守护协议 < 5，调用方必须退回逐条发送。
 */
export async function callDaemonPooledBatch(cfg, { port, token, calls, timeoutMs }) {
    const r = await pooledCallBatch(cfg, { port, token, calls, timeoutMs });
    return r;
}
/** 连接池读数（诊断/测试）。 */
export { poolStats, disposePool };
/**
 * 用 WSL 侧的一次性命令干掉指定 pid —— **先验身份再杀**。
 * 为什么必须验：元数据可能是陈的（守护早退出了），而 pid 会被复用；
 * 盲目 `kill -9 <陈旧 pid>` 会杀掉无关进程。判据 = `/proc/<pid>/cmdline` 里含 `daemon.ts`。
 */
// ── 原 daemon-client.ts 第 977-1012 行 ──
export async function daemonPrompt(cfg, { port, token, key, text, cwd, timeoutMs }) {
    const r = await callDaemon(cfg, {
        port,
        token,
        // P1：per-call cwd 走协议（守护按 key+cwd 分条目）——不再被静默忽略
        // A-P1-A（2026-10-28 复核）：带上宿主**当前**的 provider/model，守护不一致时明确拒绝。
        // 只靠启动参数 + 复用判据还不够：宿主可能直接拿到既有连接发 prompt，这条是最后一道闸门。
        req: {
            op: 'prompt',
            id: 1,
            key,
            text,
            ...(cwd ? { cwd } : {}),
            ...(typeof cfg?.provider === 'string' && cfg.provider.trim() ? { provider: cfg.provider.trim() } : {}),
            ...(typeof cfg?.model === 'string' && cfg.model.trim() ? { model: cfg.model.trim() } : {}),
        },
        timeoutMs: Number(timeoutMs || cfg.timeoutMs || 300000),
    });
    if (r.msg) {
        return {
            ok: r.msg.ok === true,
            answer: r.msg.answer,
            sessionId: r.msg.sessionId,
            cwd: r.msg.cwd,
            turns: r.msg.turns,
            runtimePid: r.msg.runtimePid,
            completedBy: r.msg.completedBy,
            eventCount: r.msg.eventCount,
            retryable: r.msg.retryable,
            queueFull: r.msg.queueFull,
            error: r.msg.error,
            // A-P1-A：守护拒绝时的机器可读原因（守护实际 provider/model vs 请求值），供上层分流。
            ...(r.msg.configMismatch ? { configMismatch: r.msg.configMismatch } : {}),
            ms: r.ms,
        };
    }
    return { ok: false, kind: r.kind, error: r.error, retryable: true, ms: r.ms };
}
/**
 * **孤儿判定的唯一真相源**（F1）：把"哪些是活守护、哪些才是孤儿"一次算清。
 *
 * 判据：某个 /proc 里的守护进程，只要有一条**元数据记录能握手成功**（它有身份、有归属），就**不算**孤儿；
 * 只有"在跑但没有任何活元数据记录"的才算。为什么必须收敛到这一处：`index.ts` 的 `stop` 分支曾裸调
 * `scanDaemonProcesses()` ⇒ 把**别的槽位健健康康、有元数据的守护**报成"无元数据孤儿"，还建议 `all=true`，
 * 照做会**杀掉另一个 DSH 宿主正在用的守护**（task-11 F1 / task-12）。
 * `stop` / `status` / `ensure` 三处共用本函数，不许各写一份判定。
 */
