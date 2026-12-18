/**
 * dsh-remote-wsl / wsl-rpc —— 宿主到 WSL 常驻守护的 RPC 客户端（面板、wsl_grep/wsl_glob 等插件自有能力用）。
 *
 * 模型工具的文件/搜索/bash 执行已改用官方 exec-host（见 exec-host-wsl.ts）；这里不再提供 ctx.fs。
 * 仅保留 createWslRpc（懒起守护 + 元数据鉴权 + 错误码透传）、UNC 解析与错误码常量。
 *
 * @module dsh-remote-wsl/wsl-rpc
 */
import { ensureDaemon } from './daemon-client.js';
import { callDaemon, callDaemonPooled, callDaemonPooledBatch, isRecoverableDaemonTransport, readDaemonRecord, } from './daemon-protocol.js';
import { resolveVersion } from './wsl-io.js';
import { normalizeConfig, targetProblem } from './config.js';
/** 守护"不可用"类失败的**稳定错误码**（桥按码判定 fail-open，绝不靠中文文案匹配）。 */
export const DAEMON_DOWN_CODE = 'FS_DAEMON_UNAVAILABLE';
/** 与 index.ts 的 DEFAULTS 同形（只取 fs provider 需要的）。 */
const fsErr = (message, code) => {
    const error = new Error(message);
    error.code = code;
    return error;
};
/**
 * Linux 绝对路径 → Windows UNC。
 *
 * 为什么必须拒绝 `\`（2026-10-27 审查 F-23）：Linux 文件名允许反斜杠，而 Windows 把它当**路径分隔符**；
 * 直接 `replace(/\//g,'\\')` 会把 `/home/g/a\..\..\etc\passwd` 拼成 `\\wsl.localhost\<d>\home\g\a\..\..\etc\passwd`
 * —— Windows 侧解析 `..` 后指向**另一个文件**。UNC 语法没有能表达文件名内 `\` 的转义，所以只能报错
 * （宁可让调用方拿到明确失败，也不给它一条错路径）。
 */
export const uncPath = (distro, linuxPath) => {
    const raw = String(linuxPath ?? '/');
    if (raw.includes('\\')) {
        throw fsErr(`cannot map "${raw}" to a Windows UNC path: a backslash inside a Linux file name would be parsed as a path separator on Windows`, 'FS_IO_ERROR');
    }
    const tail = raw.endsWith('/') ? raw.slice(0, -1) : raw;
    return `\\\\wsl.localhost\\${distro}${tail}`.replace(/\//g, '\\');
};
const UNC_RE = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i;
/** 反解 UNC：`\\wsl.localhost\<distro>\home\g` → `{distro, linuxPath:'/home/g'}`。 */
export function parseUnc(input) {
    const m = UNC_RE.exec(String(input ?? '').trim());
    if (!m)
        return null;
    const tail = (m[2] ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
    return { distro: m[1], linuxPath: tail ? `/${tail}` : '/' };
}
/**
 * 造一个 WSL 侧 RPC 调用器（文件与搜索共用）：懒起守护 + 元数据鉴权 + 错误码透传。
 *
 * @param rawConfig - `distro` / `daemonPort` / `wslHome` / `cwd`（缺省同插件默认）
 * @param deps - **测试缝**（生产不传）：注入 `ensureDaemon` / `readDaemonRecord` / `callDaemon`，
 *               用于离线验证「守护元数据消失/连接被拒后重 ensure」恢复路径，不碰真实 wsl.exe。
 * @returns `{config, distro, ensure, call(op, method, args, signal)}`
 */
export function createWslRpc(rawConfig = {}, deps = {}) {
    const config = normalizeConfig(rawConfig);
    const ensureDaemonFn = typeof deps.ensureDaemon === 'function' ? deps.ensureDaemon : ensureDaemon;
    const readDaemonRecordFn = typeof deps.readDaemonRecord === 'function' ? deps.readDaemonRecord : readDaemonRecord;
    const callDaemonFn = typeof deps.callDaemon === 'function' ? deps.callDaemon : callDaemon;
    /** 池化/批量的测试缝：注入后与生产同路径，只是不碰真 socket。 */
    const callDaemonPooledFn = typeof deps.callDaemonPooled === 'function' ? deps.callDaemonPooled : callDaemonPooled;
    const callDaemonPooledBatchFn = typeof deps.callDaemonPooledBatch === 'function' ? deps.callDaemonPooledBatch : callDaemonPooledBatch;
    const distro = String(config.distro);
    // 2026-10-28（零配置）：自动探测失败 ⇒ 这个 provider 的每一个操作都无处可去。把原因钉住，
    // 在**首次调用**时明确拒绝（不在 apply 抛：那会让整个 WSL preset 变 broken，连别的工具都看不到）。
    const targetIssue = targetProblem(config);
    /** 懒起守护：第一次操作时确保 WSL 侧守护在跑（失败要明确报，不许假装成功）。 */
    let daemonReady = null;
    let ensureFailedAt = 0;
    let ensureFailure = null;
    const ensure = async () => {
        if (targetIssue)
            throw fsErr(targetIssue, 'FS_IO_ERROR');
        if (daemonReady !== null)
            return daemonReady;
        // 断路器：刚失败过 ⇒ 1s 内直接复用该失败（瞬断期并发调用不再各起一个 wsl.exe / 守护）。
        if (ensureFailure !== null && Date.now() - ensureFailedAt < 1000)
            throw ensureFailure;
        const version = resolveVersion(config);
        if (!version.version) {
            ensureFailedAt = Date.now();
            ensureFailure = fsErr('remote-wsl: 无法确定 dsh 版本（desktop runtime.json 不可读且未配 dshVersion）', DAEMON_DOWN_CODE);
            throw ensureFailure;
        }
        daemonReady = ensureDaemonFn(config, { version: version.version, log: () => { } })
            .then((r) => {
            ensureFailure = null;
            return r;
        })
            .catch((e) => {
            daemonReady = null;
            ensureFailedAt = Date.now();
            ensureFailure = fsErr(`remote-wsl: 启动 WSL 守护失败：${e?.message ?? String(e)}`, DAEMON_DOWN_CODE);
            throw ensureFailure;
        });
        return daemonReady;
    };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    /** 只读/幂等 op：失败可安全重试（**写操作绝不重放**，避免重复副作用）。 */
    const READ_ONLY_OPS = new Set(['stat', 'statMany', 'listDir', 'readText', 'readBytes', 'readByteRange', 'readChunk', 'resolve', 'lstat']);
    /** 读操作重试退避（总 ~1.1s）：覆盖“守护重启 / WSL 内存紧张”这类秒级瞬断。 */
    const READ_BACKOFF_MS = [100, 300, 700];
    const isDaemonDownErr = (e) => String(e?.code ?? e?.fsCode ?? '') === DAEMON_DOWN_CODE;
    /**
     * 长连接 + 批量（协议 v5）。
     *
     * 为什么要池化：旧实现每 op 一条 TCP 连接（`tcpCall` 里 connect→destroy）。一次文件密集回合实测
     * 1106 次 RPC / 8.3s，每次关闭占 Windows 本地临时端口约 120s，而本机只有 16384 个（实测 1200 次
     * connect/close 后 TIME_WAIT 4058）—— 持续 130+/s 两分钟就把池子耗光，之后全机 `EADDRINUSE`。
     *
     * 为什么要批量：DSH 的并行工具调用/多文件读会在同一个 tick 里发出多条只读请求；把同 tick 的请求
     * 合成一帧（`{op:'fs', method:'batch'}`）就把"N 次往返"变成"1 次往返"。
     *
     * 关掉的办法（诊断/对比用）：`DSH_RWSL_FS_POOL=0`（退回短连接）、`DSH_RWSL_FS_BATCH=0`（只池化不批量）。
     * 注入 `callDaemon` 测试缝时两者都自动关闭，保证离线测试仍按"一条连接一个请求"断言。
     */
    const poolEnabled = process.env.DSH_RWSL_FS_POOL !== '0' && (deps.callDaemon === undefined || typeof deps.callDaemonPooled === 'function');
    const batchEnabled = poolEnabled && process.env.DSH_RWSL_FS_BATCH !== '0';
    /**
     * 只有**元数据类**只读方法进批。
     *
     * 两个理由，都是可测的边界：
     *  · **写操作**绝不能因为"同一帧里别人失败"而重放/乱序 ⇒ 永不进批；
     *  · **大载荷读**（`readText` 单次上限 16MiB、`readChunk` 1MiB）一帧装 64 条就可能把一帧顶到上百 MB，
     *    而协议帧本来是按"小请求"设计的 ⇒ 这类留在池化单发里（它们不是 churn 的来源：一个文件读一次）。
     *    真正放大往返数的是 `resolve`+`stat`+`listDir` 这种每个文件都要来一遍的小调用。
     */
    const BATCHABLE_OPS = new Set(['stat', 'statMany', 'lstat', 'listDir', 'resolve', 'realpath']);
    /** 一帧最多几条（与守护侧 `FS_BATCH_LIMIT` 对齐；超出的在宿主侧分帧，绝不让守护整帧拒绝）。 */
    const BATCH_MAX = 64;
    const singleCall = (target, op, method, args) => callDaemonFn(config, {
        port: target.meta?.port ?? target.slot,
        token: target.token,
        req: { op, id: 1, method, args },
        timeoutMs: Number(config.fsTimeoutMs) || 60000,
    });
    /** 同一 tick 里攒起来的只读请求（setImmediate 冲刷，几乎不增加单次调用延迟）。 */
    let batchQueue = [];
    let batchScheduled = false;
    const flushBatch = async () => {
        batchScheduled = false;
        const items = batchQueue;
        batchQueue = [];
        if (items.length === 0)
            return;
        // 超过一帧上限就分帧发（守护侧对 >64 条整帧拒绝；在宿主侧分帧才是"省往返"，不是"换成报错"）。
        for (let start = 0; start < items.length; start += BATCH_MAX) {
            const chunk = items.slice(start, start + BATCH_MAX);
            const rec = chunk[0].rec;
            const r = await callDaemonPooledBatchFn(config, {
                port: rec.meta?.port ?? rec.slot,
                token: rec.token,
                calls: chunk.map((it) => ({ method: it.method, args: it.args })),
                timeoutMs: Number(config.fsTimeoutMs) || 60000,
            });
            const results = Array.isArray(r?.msg?.result?.results) ? r.msg.result.results : null;
            if (results === null) {
                // 批量不可用（旧守护）/传输失败：**逐条退回单发**，不吞错也不伪造成功。
                for (const it of chunk)
                    it.resolve(await singleCall(it.rec, 'fs', it.method, it.args));
                continue;
            }
            chunk.forEach((it, i) => {
                const one = results[i];
                if (one && one.ok === true)
                    it.resolve({ ms: r.ms, msg: { ok: true, result: one.result } });
                else if (one)
                    it.resolve({ ms: r.ms, msg: { ok: false, code: one.code, error: one.error } });
                else
                    it.resolve({ ms: r.ms, msg: { ok: false, code: 'FS_IO_ERROR', error: 'batch result missing' } });
            });
        }
    };
    const batchedCall = (target, method, args) => new Promise((resolve) => {
        batchQueue.push({ rec: target, method, args, resolve });
        if (!batchScheduled) {
            batchScheduled = true;
            setImmediate(() => {
                flushBatch().catch((e) => {
                    // 冲刷本身炸了：把异常摊回给每个等待者（不能让 Promise 永远挂着）。
                    const items = batchQueue;
                    batchQueue = [];
                    for (const it of items)
                        it.resolve({ ms: 0, ok: false, kind: 'error', error: e?.message ?? String(e) });
                });
            });
        }
    });
    /** 一条 RPC 的实际发送路径：可池化 → 可批量（仅 `op:'fs'` 的只读方法）→ 否则短连接单发。 */
    const dispatch = (target, op, method, args) => {
        if (!poolEnabled)
            return singleCall(target, op, method, args);
        if (op === 'fs' && batchEnabled && BATCHABLE_OPS.has(String(method)))
            return batchedCall(target, method, args);
        return callDaemonPooledFn(config, {
            port: target.meta?.port ?? target.slot,
            token: target.token,
            req: { op, id: 1, method, args },
            timeoutMs: Number(config.fsTimeoutMs) || 60000,
        });
    };
    const attemptCall = async (op, method, args, signal) => {
        signal?.throwIfAborted?.();
        await ensure();
        /**
         * 2026-10-30 WSL 会话复盘：`daemonReady` 是**一次性缓存**，但守护是独立进程，
         * WSL 重启/守护退出后缓存仍会命中；旧实现随后只报「守护元数据缺失」而不会重新拉起。
         * 这里把「记录缺失」当成缓存失效，清缓存重 ensure；transport 被拒/连接断开再重试一次
         * （与 prompt 的 `refused`/`closed` 判据一致；`timeout`/`error`（含 ECONNRESET）不重发，
         * 避免有副作用的操作重放）。
         */
        const readRec = () => {
            const rec = readDaemonRecordFn(config);
            return rec && rec.token ? rec : null;
        };
        const requireRec = () => {
            const rec = readRec();
            if (!rec)
                throw fsErr('remote-wsl: 守护元数据缺失（WSL 侧守护不在）', DAEMON_DOWN_CODE);
            return rec;
        };
        let rec = readRec();
        if (!rec) {
            daemonReady = null;
            await ensure();
            rec = requireRec();
        }
        const callOnce = (target) => dispatch(target, op, method, args);
        let r = await callOnce(rec);
        if (!r?.msg && isRecoverableDaemonTransport(r.kind)) {
            daemonReady = null;
            await ensure();
            rec = requireRec();
            r = await callOnce(rec);
        }
        signal?.throwIfAborted?.();
        if (!r?.msg)
            throw fsErr(`remote-wsl: 守护调用失败（${r?.kind ?? 'unknown'}）：${r?.error ?? '没有回包'}`, DAEMON_DOWN_CODE);
        if (r.msg.ok !== true)
            throw fsErr(String(r.msg.error ?? 'operation failed'), String(r.msg.code ?? 'FS_IO_ERROR'));
        return r.msg.result;
    };
    const call = async (op, method, args, signal) => {
        const idempotent = READ_ONLY_OPS.has(String(method));
        const attempts = idempotent ? READ_BACKOFF_MS.length + 1 : 1;
        let last;
        for (let i = 0; i < attempts; i++) {
            if (i > 0) {
                await sleep(READ_BACKOFF_MS[i - 1] ?? 700);
                daemonReady = null; // 强制下一轮重新 ensure（守护可能正在重启）
            }
            try {
                return await attemptCall(op, method, args, signal);
            }
            catch (e) {
                last = e;
                if (!idempotent || !isDaemonDownErr(e))
                    throw e;
            }
        }
        throw fsErr(`remote-wsl: WSL 守护不可用（已重试 ${attempts} 次）：${String(last?.message ?? last)}。` +
            `常见原因：守护正在重启，或 WSL 内存/swap 紧张（wsl -d <distro> --exec free -m 看 swap）。` +
            `先 wsl_daemon action=status 看状态，必要时 wsl_daemon action=restart 或 wsl --shutdown；wsl_doctor 可诊断。`, DAEMON_DOWN_CODE);
    };
    return { config, distro, ensure, call };
}
