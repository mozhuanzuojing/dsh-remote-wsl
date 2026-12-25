var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
/**
 * dsh-remote-wsl / client-host-aware —— 让官方右侧栏「工作区文件」跟随会话的 WSL 执行主机。
 *
 * 官方 `workspaceFiles`（sidebar-files / documentpreview / 文件搜索 / 文件监听背后的 Host 服务）
 * 用的是宿主本地 `ctx.fs` 与 `ctx.get('subprocess')`；它不读取 `execHostPolicy` 的选择。本模块
 * 在 Host 侧包装 `workspaceFiles` 实例方法，不改官方 UI 组件，也不复制它的分页/预览/搜索逻辑：
 *
 *   会话的 `workingDirectory.host(session)` 指向本插件 WSL handle 时：
 *     · 用官方 `@deepseek-ai/dsh-fs-exec-host` 的 `ExecHostFiles.files(handle)`（与模型文件工具
 *       同一套官方 exec-host 文件操作/围栏）作为远端后端；
 *     · 以客户端已认识的 workspaceRoot（UNC 或本地 cwd）作为「可见路径空间」，
 *       每个操作按 {visibleRoot ↔ host.cwd} 映射后交给远端；
 *     · `read/readBytes/stat/list/search` 原样交给官方 WorkspaceFiles 类的方法（通过代理 this
 *       换掉它看到的 ctx.fs / ctx.subprocess），分页、行数、截断、错误码与 UI 完全一致；
 *     · `changes` 用远端 stat 版本轮询（~1s）产出与官方 WorkspaceChangeFeed 相同的事件形状，
 *       替代远端没有 watch 的缺口（自动刷新可用；不是内核文件事件，延迟约 1 个轮询周期）。
 *
 * 重要取舍：客户端文件树的根仍显示它从会话投影拿到的 cwd（例如 UNC 路径），但列目录、预览、
 * 搜索与刷新实际读取的是远端主机上的文件。这样不用修改 DSH 客户端 bundle；模型侧仍只有官方
 * exec-host 一条执行路径（本模块不注册 fs/shell/grep provider）。
 *
 * @module dsh-remote-wsl/client-host-aware
 */
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { officialBashAnchors } from './official-bash.js';
import { execHostRegistrationsOf } from './exec-host-wsl.js';
import { logStartup } from './startup-log.js';
import { parseWslUncPath } from './unc-path.js';
const HOST_TARGET = Symbol('remote-wsl.hostTarget');
const VISIBLE_PATH = Symbol('remote-wsl.visiblePath');
const POLL_MS = 1000;
/** 找到当前 DSH 安装里的 @deepseek-ai/dsh-fs-exec-host。 */
export function findOfficialFsHostModule({ anchors, resolveModule } = {}) {
    const list = Array.isArray(anchors) ? anchors : officialBashAnchors();
    const resolve = typeof resolveModule === 'function'
        ? resolveModule
        : (anchor) => createRequire(anchor).resolve('@deepseek-ai/dsh-fs-exec-host');
    for (const anchor of list) {
        try {
            const found = resolve(anchor);
            if (typeof found === 'string' && found.length > 0)
                return found;
        }
        catch {
            /* 下一个锚点 */
        }
    }
    return null;
}
/** 找到当前 DSH 安装里的 @deepseek-ai/cordis（用来取得 traceable service 的 original symbol）。 */
export function findOfficialCordisModule({ anchors, resolveModule } = {}) {
    const list = Array.isArray(anchors) ? anchors : officialBashAnchors();
    const resolve = typeof resolveModule === 'function'
        ? resolveModule
        : (anchor) => createRequire(anchor).resolve('@deepseek-ai/cordis');
    for (const anchor of list) {
        try {
            const found = resolve(anchor);
            if (typeof found === 'string' && found.length > 0)
                return found;
        }
        catch {
            /* 下一个锚点 */
        }
    }
    return null;
}
function errorCode(error) {
    if (!error || typeof error !== 'object')
        return '';
    if (typeof error.code === 'string')
        return error.code;
    if (typeof error.fsCode === 'string')
        return error.fsCode;
    return error.cause ? errorCode(error.cause) : '';
}
/** 只有明确的「路径不存在」才是 absent；连接/权限/取消错误不能被伪装成文件删除。 */
export function isNotFoundFsError(error) {
    return ['FS_NOT_FOUND', 'ENOENT', 'ENOTDIR'].includes(errorCode(error));
}
export function isTooLargeFsError(error) {
    return errorCode(error) === 'FS_TOO_LARGE';
}
const versionOfInfo = (info) => (info === undefined ? 'absent' : `${info.type}:${info.version}`);
/**
 * 一次变更签名的快照：文件看自身 version；目录看自身 version + 直接子项
 * {name,type,version}。这样目录里已有文件内容变化（子项 version 变）也能刷新，
 * 对齐官方 fs.watch 观察目录直接子项的契约；仍不递归、不依赖内核事件。
 */
async function changeSignature(fs, target, signal) {
    const info = await fs.stat(target, signal);
    if (info === undefined)
        return { state: 'absent', info: undefined };
    if (info.type === 'directory' && typeof fs.listDir === 'function') {
        const children = await fs.listDir(target, signal);
        const parts = (Array.isArray(children) ? children : [])
            .map((child) => `${child.name}\0${child.type}\0${child.version ?? ''}`)
            .sort();
        return { state: `directory:${info.version}:${parts.join('\u0001')}`, info };
    }
    return { state: versionOfInfo(info), info };
}
const slash = (p) => String(p ?? '').replace(/\\/g, '/');
const trimmed = (p) => {
    const s = slash(p);
    return s.length > 1 ? s.replace(/\/+$/, '') : s;
};
const isWindowsVisible = (p) => {
    const s = slash(p);
    return /^[A-Za-z]:\//.test(s) || s.startsWith('//');
};
/** 可见路径相对 visibleRoot 的部分；不在其下返回 undefined。Windows 可见路径大小写不敏感。 */
export function relativeUnderVisible(root, candidate) {
    const r = trimmed(root);
    const c = trimmed(candidate);
    if (!r)
        return undefined;
    const ci = isWindowsVisible(r);
    const a = ci ? c.toLowerCase() : c;
    const b = ci ? r.toLowerCase() : r;
    if (a === b)
        return '';
    if (!a.startsWith(`${b}/`))
        return undefined;
    return c.slice(r.length + 1);
}
function joinVisible(root, rel) {
    const parts = String(rel ?? '').split('/').filter((x) => x.length > 0);
    if (isWindowsVisible(root)) {
        let base = String(root).replace(/\//g, '\\').replace(/\\+$/, '');
        if (/^[A-Za-z]:$/.test(base))
            base += '\\';
        return path.win32.join(base, ...parts);
    }
    return path.posix.join(String(root || '/'), ...parts);
}
function joinHost(root, rel) {
    const parts = String(rel ?? '').split('/').filter((x) => x.length > 0);
    return path.posix.join(String(root || '/'), ...parts);
}
/**
 * 把客户端可见路径映射到 WSL 主机路径。纯函数，便于单测。
 * - 位于 visibleRoot 下 → hostRoot + 相对路径；
 * - 本发行版 UNC → Linux 路径；
 * - Windows 盘符（D:\…）→ /mnt/d/…；
 * - 已给出的 Linux 绝对路径/相对路径原样（相对路径以 hostRoot 为 cwd 交给远端）。
 */
export function mapVisiblePathToHost(input, { visibleRoot, hostRoot, distro, aliasRoot } = {}) {
    if (typeof input !== 'string' || input.length === 0)
        return input;
    // aliasRoot：会话切到另一发行版后，官方文件树仍从旧 workspaceRoot（scope）进入；
    // 旧根作为别名同样映射到当前 hostRoot，避免「根路径对不上」导致读不到。
    let rel = relativeUnderVisible(visibleRoot, input);
    if (rel === undefined && typeof aliasRoot === 'string' && aliasRoot.length > 0) {
        rel = relativeUnderVisible(aliasRoot, input);
    }
    if (rel !== undefined)
        return rel === '' ? String(hostRoot) : joinHost(hostRoot, rel);
    const n = slash(input);
    const unc = parseWslUncPath(input);
    if (unc) {
        if (String(unc.distro).toLowerCase() === String(distro ?? '').toLowerCase())
            return path.posix.normalize(unc.linuxPath);
        return input;
    }
    if (/^[A-Za-z]:\//.test(n))
        return `/mnt/${n[0].toLowerCase()}/${n.slice(3)}`;
    if (n.startsWith('/'))
        return path.posix.normalize(n);
    return n;
}
/**
 * 把远端 Linux 主机路径映射回客户端可见路径空间。
 * hostRoot 下 → visibleRoot + 相对路径（保持 visibleRoot 的 UNC/盘符风格）；
 * 其它远端绝对路径 → 本发行版 UNC 路径，使官方 fileUrl 仍能工作。
 */
export function visiblePathFromHost(hostPath, { visibleRoot, hostRoot, distro } = {}) {
    const h = path.posix.normalize(slash(hostPath || '/'));
    const rel = relativeUnderVisible(hostRoot, h);
    if (rel !== undefined)
        return joinVisible(visibleRoot, rel);
    if (isWindowsVisible(visibleRoot))
        return `\\\\wsl.localhost\\${distro}${h.replace(/\//g, '\\')}`;
    return h;
}
function visibleFileUrl(v) {
    const p = String(v ?? '');
    if (isWindowsVisible(p)) {
        const win = p.replace(/\//g, '\\');
        try {
            return pathToFileURL(win).href;
        }
        catch {
            /* fallthrough to manual encoding */
        }
    }
    const encoded = p.split('/').map((part) => encodeURIComponent(part)).join('/');
    return `file://${encoded.startsWith('/') ? '' : '/'}${encoded}`;
}
function containsVisible(parent, child) {
    const a = slash(parent);
    const b = slash(child);
    if (a === b)
        return true;
    const ci = isWindowsVisible(a) || a.startsWith('//');
    const aa = ci ? a.toLowerCase() : a;
    const bb = ci ? b.toLowerCase() : b;
    return bb.startsWith(`${aa.replace(/\/+$/, '')}/`);
}
function hostTargetOf(target) {
    return target && target[HOST_TARGET] ? target[HOST_TARGET] : target;
}
function wrapTarget(hostTarget, mapping) {
    if (!hostTarget)
        return hostTarget;
    const key = String(hostTarget.targetKey ?? '');
    const real = key.slice(key.lastIndexOf('\0') + 1) || hostTarget.displayPath || '/';
    const visible = visiblePathFromHost(real, mapping);
    return { targetKey: hostTarget.targetKey, displayPath: visible, [HOST_TARGET]: hostTarget, [VISIBLE_PATH]: visible };
}
/** 在可见路径与远端主机路径之间映射的最小 FileSystem 适配器（只读面 + watch 轮询）。 */
export function createRemoteWorkspaceFs({ ops, visibleRoot, hostRoot, distro, aliasRoot, pollMs = POLL_MS } = {}) {
    const mapping = { visibleRoot, hostRoot, distro, ...(aliasRoot ? { aliasRoot } : {}) };
    const hp = (p) => mapVisiblePathToHost(p, mapping);
    const mapOpts = (opts = {}) => ({
        ...opts,
        ...(opts.cwd !== undefined ? { cwd: hp(opts.cwd) } : {}),
    });
    const fs = {
        async resolve(p, opts = {}) {
            const out = await ops.resolve(hp(p), mapOpts(opts));
            return wrapTarget(out, mapping);
        },
        async stat(target, signal) {
            return ops.stat(hostTargetOf(target), signal);
        },
        async lstat(p, opts = {}, signal) {
            return ops.lstat(hp(p), mapOpts({ ...opts, signal }), signal);
        },
        async listDir(target, signal) {
            const children = await ops.listDir(hostTargetOf(target), signal);
            return (Array.isArray(children) ? children : []).map((child) => ({ ...child, target: wrapTarget(child.target, mapping) }));
        },
        readText(target, signal) {
            return ops.readText(hostTargetOf(target), signal);
        },
        readBytes(target, signal, maxBytes) {
            return ops.readBytes(hostTargetOf(target), signal, maxBytes);
        },
        /**
         * 官方 WorkspaceFiles.readBytes 的 range 分支调用 readByteRange；官方 ExecHostFiles 只提供
         * 整文件 readBytes（上限 = 连接帧一半），没有 range op：用官方 ops.readBytes 读全文件后切片。
         * 超过官方消息上限时让 FS_TOO_LARGE 原样抛出（与官方 streamText 的既有边界一致），
         * 不再回退插件守护 RPC，保证面板读取也只有官方 exec-host 一条文件面。
         */
        async readByteRange(target, window, signal) {
            const hostTarget = hostTargetOf(target);
            let info;
            try {
                info = await ops.stat(hostTarget, signal);
            }
            catch (e) {
                if (!isNotFoundFsError(e))
                    throw e;
            }
            if (info === undefined) {
                const missing = new Error(`cannot read "${hostTarget?.displayPath ?? ''}": not found`);
                missing.code = 'FS_NOT_FOUND';
                throw missing;
            }
            const size = Number(info.size ?? 0);
            const data = await ops.readBytes(hostTarget, signal, Math.max(1, size));
            const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
            return bytes.slice(window.offset, window.offset + window.length);
        },
        streamText(target, signal) {
            return ops.streamText(hostTargetOf(target), signal);
        },
        async readRegular(p, opts = {}) {
            if (typeof ops.readRegular !== 'function')
                throw new Error('remote-wsl: fs-exec-host does not provide readRegular');
            const out = await ops.readRegular(hp(p), mapOpts(opts), opts.signal);
            return out && out.target ? { ...out, target: wrapTarget(out.target, mapping) } : out;
        },
        processPath(target) {
            if (typeof target === 'string')
                return target;
            if (target && target[VISIBLE_PATH] !== undefined)
                return target[VISIBLE_PATH];
            return target?.displayPath ?? '';
        },
        contains(parent, child) {
            return containsVisible(fs.processPath(parent), fs.processPath(child));
        },
        fileUrl(target) {
            return visibleFileUrl(fs.processPath(target));
        },
        /**
         * 远端 exec-host 没有 watch 消费入口；这里用 stat 版本轮询实现等价的「目标变更」回调。
         * 返回 unwatch；约 1s 延迟（not kernel events）。
         */
        async watch(target, changed, signal) {
            let stopped = false;
            let last;
            try {
                last = (await changeSignature(fs, target, signal)).state;
            }
            catch (e) {
                if (!isNotFoundFsError(e))
                    throw e;
                last = 'absent';
            }
            async function tick() {
                if (stopped || signal?.aborted)
                    return;
                try {
                    const now = (await changeSignature(fs, target, signal)).state;
                    if (now !== last) {
                        last = now;
                        changed();
                    }
                }
                catch (e) {
                    if (!signal?.aborted)
                        changed(e);
                }
            }
            const timer = setInterval(() => { void tick(); }, pollMs);
            timer.unref?.();
            const cleanup = () => {
                if (stopped)
                    return;
                stopped = true;
                clearInterval(timer);
                signal?.removeEventListener?.('abort', cleanup);
            };
            signal?.addEventListener?.('abort', cleanup, { once: true });
            return cleanup;
        },
    };
    return fs;
}
function sleepAbort(ms, signal) {
    return new Promise((resolve) => {
        if (signal?.aborted)
            return resolve();
        const timer = setTimeout(done, ms);
        function done() {
            clearTimeout(timer);
            signal?.removeEventListener?.('abort', done);
            resolve();
        }
        signal?.addEventListener?.('abort', done, { once: true });
    });
}
/**
 * 远端 changes 流：事件形状与官方 WorkspaceChangeFeed 相同（ready → change），用轮询 stat 版本。
 */
export async function* remoteWorkspaceChanges(fs, visibleRoot, targetPath, signal, pollMs = POLL_MS) {
    const pathArg = targetPath === undefined || targetPath === null || targetPath === '' ? visibleRoot : targetPath;
    const target = await fs.resolve(pathArg, { cwd: visibleRoot, signal });
    let initial;
    try {
        initial = await changeSignature(fs, target, signal);
    }
    catch (e) {
        if (!isNotFoundFsError(e))
            throw e;
        initial = { state: 'absent', info: undefined };
    }
    yield { kind: 'ready' };
    let last = initial.state;
    while (!signal?.aborted) {
        await sleepAbort(pollMs, signal);
        if (signal?.aborted)
            break;
        let next;
        try {
            next = await changeSignature(fs, target, signal);
        }
        catch (e) {
            if (signal?.aborted)
                break;
            if (!isNotFoundFsError(e))
                throw e;
            next = { state: 'absent', info: undefined };
        }
        if (next.state !== last) {
            last = next.state;
            const absolutePath = fs.processPath(target);
            yield {
                kind: 'change',
                change: next.info === undefined ? { absolutePath, absent: true } : { absolutePath, version: next.info.version },
            };
        }
    }
}
/**
 * 用 WSL 内的 rg 代替宿主 Windows rg 执行 workspaceFiles.search。
 * searchWorkspace 会经 spawnRipgrep 传入 argv=[宿主的rg路径,'--no-config',...rg 参数]；
 * 我们只取参数，用 wsl.exe --exec bash -c '...exec rg ...' 在 hostRoot 下运行。
 */
export function createWslRipgrepSubprocess({ distro, visibleRoot, hostRoot, aliasRoot, wslExe, spawnImpl } = {}) {
    const mapping = { visibleRoot, hostRoot, distro, ...(aliasRoot ? { aliasRoot } : {}) };
    const spawnFn = typeof spawnImpl === 'function' ? spawnImpl : spawn;
    const exe = wslExe ?? (process.platform === 'win32' ? `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\wsl.exe` : 'wsl.exe');
    const WINDOWS_CWD = process.env.SystemRoot ?? 'C:\\Windows';
    return {
        spawn(spec = {}) {
            const argv = Array.isArray(spec.argv) ? spec.argv : [];
            // spawnRipgrep: [rgPath, '--no-config', ...rgArgs]
            const rgArgs = argv.slice(1);
            const cwd = mapVisiblePathToHost(spec.cwd ?? visibleRoot, mapping);
            const wslArgv = [
                '-d', distro, '--cd', cwd, '--exec', 'bash', '-c',
                'export PATH="$HOME/.local/bin:$PATH"; exec rg "$@"',
                'dsh-rg', ...rgArgs,
            ];
            const child = spawnFn(exe, wslArgv, {
                cwd: WINDOWS_CWD,
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
            });
            const rawStderrLimit = Number(spec.stdio?.stderr?.maxBytes);
            const stderrLimit = Number.isFinite(rawStderrLimit) && rawStderrLimit > 0 ? Math.floor(rawStderrLimit) : 65536;
            let stderrText = '';
            child.stderr?.setEncoding?.('utf8');
            child.stderr?.on?.('data', (chunk) => {
                stderrText = `${stderrText}${chunk}`.slice(-stderrLimit);
            });
            const done = new Promise((resolve) => {
                let settled = false;
                const finish = (outcome) => {
                    if (settled)
                        return;
                    settled = true;
                    spec.signal?.removeEventListener?.('abort', onAbort);
                    resolve(outcome);
                };
                child.once('error', (error) => finish({ exitCode: 127, signal: null, error }));
                child.once('close', (exitCode, sig) => finish({ exitCode, signal: sig }));
                const onAbort = () => {
                    try {
                        child.kill();
                    }
                    catch { /* ignore */ }
                };
                spec.signal?.addEventListener?.('abort', onAbort, { once: true });
                if (spec.signal?.aborted)
                    onAbort();
            });
            return {
                stdout: child.stdout,
                stderr: child.stderr,
                collected: { stderr: { readFrom: () => ({ text: stderrText }) } },
                done,
                waitForExit: () => done,
                terminate: () => { try {
                    child.kill();
                }
                catch { /* ignore */ } },
            };
        },
    };
}
/** 构造传给官方 WorkspaceFiles 方法的代理 this，使它的 ctx.fs/ctx.get('subprocess') 指向远端适配器。 */
export function makeHostAwareThis(rawService, remote) {
    const baseCtx = rawService.ctx;
    const ctxProxy = new Proxy(baseCtx, {
        get(target, prop) {
            if (prop === 'fs')
                return remote.fs;
            if (prop === 'get') {
                return (key) => (key === 'subprocess' ? remote.subprocess : target.get(key));
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
    return new Proxy(rawService, {
        get(target, prop, receiver) {
            if (prop === 'ctx')
                return ctxProxy;
            return Reflect.get(target, prop, receiver);
        },
    });
}
/**
 * 包装官方 workspaceFiles 实例的读/列表/搜索/变更方法；resolveRemote(scope) 返回远端上下文或 undefined。
 * 返回 restore；不修改未选 WSL 主机的调用。
 * remote 结构：{ fs, subprocess, visibleRoot, pollMs? }
 */
export function wrapWorkspaceFilesService(service, resolveRemote, { log, rawOf } = {}) {
    if (!service || typeof resolveRemote !== 'function')
        return () => { };
    // Cordis 的 traceable service 每次取方法都会创建 shadow method，并把 this.ctx 重新绑回调用点 ctx；
    // 在 traceable proxy 上再套一层 Proxy this 时，官方方法的内部 helper（this.locateFile 等）会绕回本地 ctx。
    // 因此远端分支必须用 raw target（Cordis symbols.original）调用，让所有嵌套 helper 都留在这一层代理上。
    const raw = (typeof rawOf === 'function' ? rawOf(service) : undefined) || service;
    const original = new Map();
    const rawOwn = new Map();
    const unary = ['read', 'readBytes', 'stat', 'list', 'search'];
    for (const name of unary) {
        const fn = service[name];
        const rawFn = raw[name];
        if (typeof fn !== 'function' || typeof rawFn !== 'function')
            continue;
        original.set(name, fn);
        rawOwn.set(name, Object.getOwnPropertyDescriptor(raw, name));
        service[name] = function hostAwareWorkspaceFileMethod(...args) {
            const scope = args[0];
            const signal = args[args.length - 1];
            return Promise.resolve(resolveRemote(scope, signal)).then((remote) => {
                if (!remote)
                    return fn.apply(service, args);
                return rawFn.apply(makeHostAwareThis(raw, remote), args);
            });
        };
    }
    const origChanges = service.changes;
    const rawChanges = raw.changes;
    if (typeof origChanges === 'function' && typeof rawChanges === 'function') {
        original.set('changes', origChanges);
        rawOwn.set('changes', Object.getOwnPropertyDescriptor(raw, 'changes'));
        service.changes = function hostAwareWorkspaceChanges(scope, pathArg, signal) {
            const remoteP = Promise.resolve(resolveRemote(scope, signal));
            return (async function* changesStream() {
                const remote = await remoteP;
                if (!remote) {
                    yield* origChanges.call(service, scope, pathArg, signal);
                    return;
                }
                yield* remoteWorkspaceChanges(remote.fs, remote.visibleRoot ?? scope.workspaceRoot, pathArg, signal, remote.pollMs ?? POLL_MS);
            })();
        };
    }
    return () => {
        for (const name of original.keys()) {
            const own = rawOwn.get(name);
            try {
                if (own)
                    Object.defineProperty(raw, name, own);
                else
                    delete raw[name];
                delete service[name];
            }
            catch (e) {
                log?.(`client UI host-aware：还原 workspaceFiles.${name} 失败（${e?.message ?? e}）`);
            }
        }
    };
}
/**
 * 解析一次 workspaceFiles 调用对应的 WSL 主机上下文（纯查询，不读写文件）。
 * 先查 live Session；不在活表的历史/冷会话按官方 workspaceFileScopeOf 的做法从
 * sessionPersistence 的 header + sessionProjections 缓存读取 workingDirectoryHost。
 * @returns `{visibleRoot, hostRoot, distro}` 或 undefined（非本插件主机/非 WSL 会话）。
 */
export async function resolveRemoteWorkspace({ scope, sessions, workingDirectory, sessionPersistence, sessionProjections, handle, distro, registrations, } = {}) {
    const sessionId = scope?.sessionId;
    const hasRegistrations = Array.isArray(registrations) && registrations.length > 0;
    if (typeof sessionId !== 'string' || sessionId.length === 0)
        return undefined;
    if (!hasRegistrations && (typeof handle !== 'string' || handle.length === 0))
        return undefined;
    let host;
    let fallbackVisible;
    const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined;
    if (session) {
        host = typeof workingDirectory?.host === 'function' ? workingDirectory.host(session) : undefined;
        fallbackVisible = workingDirectory?.get?.(session);
    }
    else {
        if (!sessionPersistence || typeof sessionPersistence.stat !== 'function' || !sessionProjections || typeof sessionProjections.getProjectionsFromCache !== 'function')
            return undefined;
        const stored = await sessionPersistence.stat(sessionId, scope?.signal ? { signal: scope.signal } : undefined);
        const header = stored?.header;
        if (!header)
            return undefined;
        const cache = sessionProjections.getProjectionsFromCache(header, ['workingDirectoryHost', 'workingDirectory']);
        host = cache?.values?.workingDirectoryHost ?? undefined;
        fallbackVisible = cache?.values?.workingDirectory ?? header.cwd;
    }
    if (!host)
        return undefined;
    let matchedDistro;
    if (hasRegistrations) {
        const reg = registrations.find((r) => r && String(r.handle) === String(host.id));
        if (!reg)
            return undefined;
        matchedDistro = String(reg.distro ?? '');
    }
    else {
        if (String(host.id) !== handle)
            return undefined;
        matchedDistro = String(distro ?? '');
    }
    const hostRoot = String(host.cwd ?? '');
    if (!hostRoot.startsWith('/'))
        return undefined;
    const visibleRoot = typeof scope.workspaceRoot === 'string' && scope.workspaceRoot.length > 0
        ? scope.workspaceRoot
        : fallbackVisible;
    if (!visibleRoot)
        return undefined;
    // 会话内 `change_host` 切到另一发行版后：旧 workspaceRoot 属于原发行版，不能继续当可见根用
    // （否则显示路径会把新发行版的目录拼在旧发行版 UNC 下）。改为当前发行版的 UNC 根，
    // 同时把旧 workspaceRoot 记为 aliasRoot，官方文件树从旧 scope 进入仍能映射到新 hostRoot。
    const visibleUnc = parseWslUncPath(visibleRoot);
    if (visibleUnc && matchedDistro && String(visibleUnc.distro).toLowerCase() !== String(matchedDistro).toLowerCase()) {
        const tail = slash(hostRoot);
        const uncRoot = `\\\\wsl.localhost\\${matchedDistro}${tail === '/' ? '\\' : tail.replace(/\//g, '\\')}`;
        return { visibleRoot: uncRoot, hostRoot, distro: matchedDistro, aliasRoot: visibleRoot };
    }
    return { visibleRoot, hostRoot, distro: matchedDistro };
}
/**
 * 安装官方 workspaceFiles 的 host-aware 包装（Windows 宿主）。异步加载官方 fs-exec-host 模块；
 * 找不到/失败只写 startup.log，不抛、不影响原功能。
 */
export function installClientHostAware(ctx, rawConfig = {}, options = {}) {
    if (!ctx || typeof ctx.inject !== 'function')
        return;
    const config = rawConfig ?? {};
    const externalRegistrations = Array.isArray(options.registrations);
    const registrations = externalRegistrations ? options.registrations : execHostRegistrationsOf(config, []);
    if (!externalRegistrations && registrations.length === 0)
        return;
    const log = typeof options.log === 'function' ? options.log : logStartup;
    let disposed = false;
    if (typeof ctx.effect === 'function')
        ctx.effect(() => () => { disposed = true; });
    void (async () => {
        let modPath;
        try {
            modPath = findOfficialFsHostModule({ anchors: options.anchors, resolveModule: options.resolveModule });
        }
        catch (e) {
            log(`client UI host-aware：解析官方 fs-exec-host 失败（${e?.message ?? e}）`);
            return;
        }
        if (!modPath) {
            log('client UI host-aware：当前 DSH 安装找不到 @deepseek-ai/dsh-fs-exec-host；workspaceFiles 保持宿主实现');
            return;
        }
        let mod;
        try {
            const load = typeof options.loadModule === 'function' ? options.loadModule : (p) => import(__rewriteRelativeImportExtension(pathToFileURL(p).href));
            mod = await load(modPath);
        }
        catch (e) {
            log(`client UI host-aware：加载官方 fs-exec-host 失败（${e?.message ?? e}）`);
            return;
        }
        if (disposed)
            return;
        if (!mod || typeof mod.ExecHostFiles !== 'function') {
            log('client UI host-aware：官方 @deepseek-ai/dsh-fs-exec-host 未导出 ExecHostFiles；跳过 workspaceFiles 包装');
            return;
        }
        let cordisSymbols;
        try {
            const cordisPath = findOfficialCordisModule({ anchors: options.anchors, resolveModule: options.resolveCordisModule });
            if (!cordisPath) {
                log('client UI host-aware：当前 DSH 安装找不到 @deepseek-ai/cordis；跳过 workspaceFiles 包装，避免只替换顶层 ctx 的假 host-aware');
                return;
            }
            const load = typeof options.loadCordisModule === 'function'
                ? options.loadCordisModule
                : (typeof options.loadModule === 'function' ? options.loadModule : (p) => import(__rewriteRelativeImportExtension(pathToFileURL(p).href)));
            const cordisMod = await load(cordisPath);
            cordisSymbols = cordisMod?.symbols;
        }
        catch (e) {
            log(`client UI host-aware：加载 Cordis original symbol 失败（${e?.message ?? e}）；跳过 workspaceFiles 包装`);
            return;
        }
        if (disposed)
            return;
        if (!cordisSymbols || cordisSymbols.original === undefined) {
            log('client UI host-aware：Cordis 未导出 symbols.original；跳过 workspaceFiles 包装');
            return;
        }
        const deps = ['workspaceFiles', 'sessions', 'workingDirectory', 'execHosts'];
        const missing = typeof ctx.get === 'function'
            ? deps.filter((key) => {
                try {
                    return ctx.get(key) === undefined;
                }
                catch {
                    return false;
                }
            })
            : [];
        if (missing.length) {
            log(`client UI host-aware：等待依赖服务（${missing.join(', ')}）；workspaceFiles 包装尚未安装（execHosts 需启用 @deepseek-ai/dsh-client-ui-exec-host bundle）`);
        }
        ctx.inject(deps, (child) => {
            if (disposed)
                return;
            const get = (k) => (typeof child.get === 'function' ? child.get(k) : undefined);
            const service = get('workspaceFiles');
            const sessions = get('sessions');
            const workingDirectory = get('workingDirectory');
            const execHosts = get('execHosts');
            if (!service || !sessions || !workingDirectory || !execHosts)
                return;
            let hostFiles;
            try {
                hostFiles = new mod.ExecHostFiles(execHosts);
            }
            catch (e) {
                log(`client UI host-aware：创建官方 ExecHostFiles 失败（${e?.message ?? e}）`);
                return;
            }
            const opsCache = new Map();
            const opsFor = (handle) => {
                if (!opsCache.has(handle))
                    opsCache.set(handle, hostFiles.files(handle));
                return opsCache.get(handle);
            };
            const resolveRemote = async (scope) => {
                const target = await resolveRemoteWorkspace({
                    scope,
                    sessions,
                    workingDirectory,
                    sessionPersistence: get('sessionPersistence'),
                    sessionProjections: get('sessionProjections'),
                    registrations,
                });
                if (!target)
                    return undefined;
                const reg = registrations.find((r) => r && String(r.distro ?? '') === target.distro);
                if (!reg)
                    return undefined;
                const handle = String(reg.handle);
                const { visibleRoot, hostRoot, distro, aliasRoot } = target;
                const fs = createRemoteWorkspaceFs({ ops: opsFor(handle), visibleRoot, hostRoot, distro, aliasRoot });
                const subprocess = createWslRipgrepSubprocess({ distro, visibleRoot, hostRoot, aliasRoot });
                return { fs, subprocess, visibleRoot, hostRoot, pollMs: POLL_MS };
            };
            try {
                const rawOf = (s) => (s ? (s[cordisSymbols.original] ?? s) : s);
                const restore = wrapWorkspaceFilesService(service, resolveRemote, { log, rawOf });
                if (typeof child.effect === 'function')
                    child.effect(() => restore);
                log('client UI host-aware：官方 workspaceFiles 已包装（WSL 主机会话的文件树/预览/搜索/刷新走官方 exec-host 文件面）');
            }
            catch (e) {
                log(`client UI host-aware：包装 workspaceFiles 失败（${e?.message ?? e}）`);
            }
        });
    })();
}
