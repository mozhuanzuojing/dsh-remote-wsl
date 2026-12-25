/**
 * dsh-remote-wsl / subprocess-bridge —— 让官方右侧栏 Terminal 在 WSL 会话里跑发行版 bash。
 *
 * ## 为什么是 bridge，而不是 preset 里的 subprocess provider
 * 实测（2026-10-30，WSL · Standard mode 会话）：`dsh-api-terminal-controller` 的
 * `agent.ctx.get("subprocess")` 拿到的是**宿主 Windows subprocess**，preset 里
 * `isolate: {subprocess:true}` 的 provider 只对同组插件可见，没有覆盖 controller 读取的
 * 那个服务。于是右侧栏仍起 `cmd.exe`，并因 cwd 是 UNC 报“UNC 路径不受支持”。
 *
 * ## 做法
 * 在插件根 apply 里拿到宿主唯一的 `subprocess` 实例，包一层 `spawnTerminal`：
 *   - `terminal-host-aware.ts` 的 `userLaunch` / 全权限 `agentLaunch` 在 env 上放一个
 *     进程内 Symbol 上下文（cwd / shellPath）；`spawnTerminal` 见到它就改写成
 *     `wsl.exe -d <distro> --cd <hostCwd> --exec <bash|sh> -l`，宿主 cwd 改到 Windows
 *     有效目录（Linux 侧由 `--cd` 决定），并删掉 Symbol 键（不传给子进程）；
 *   - 旧调用方没有上下文、cwd 是 UNC 且没有 Agent 终端标记（`DSH_SHELL` /
 *     `DSH_PTY_SESSION_ID`）时仍按 UNC cwd 兜底改写成 WSL bash；
 *   - 官方 Agent 终端带沙箱 argv，绝不被按 `DSH_SESSION_ID` 改写；会话选了 WSL 主机
 *     但调用方没有我们上下文的，也原样交还宿主实现（`hostForSession` 只做查询，不改写）。
 *
 * `spawn` 上的 git 路由：
 *   - cwd 是 `\\wsl.localhost\…` 的 git ⇒ `wsl.exe --cd <linuxCwd> --exec git …`；
 *   - `/mnt/<drive>` 工作区 ⇒ 宿主 git.exe 以 Windows cwd 原生跑；
 *   - `gitHostForPath(cwd)` 命中（live WSL 主机会话，可见 cwd 仍是本地 Windows 路径）⇒
 *     整条 git 命令链进 WSL 主机；`--show-toplevel` 输出映射回 visibleRoot，
 *     `--absolute-git-dir` / `--git-path` 输出映射回 `\\wsl.localhost\<distro>\…` 的
 *     UNC 路径，让官方 workspaceChanges 的主机侧 `copyFile(index)` 能读到真实仓库。
 *
 * ## 诚实边界
 * - 终端路由只认真实 `userLaunch`/`agentLaunch` 上下文或旧 UNC 兜底；其它调用方的原始
 *   argv 不被猜测改写。
 * - 这是对宿主服务实例的运行时包装；宿主若冻结该实例或更换 API，bridge 会明确失败
 *   （启动日志），不会静默假装。
 *
 * @module dsh-remote-wsl/subprocess-bridge
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseWslUncPath } from './unc-path.js';
import { gitSpawnRewrite, translateGitEnv, translateGitEnvValue, nativeGitRewrite, isGitDiscovery, isGitProgram } from './git-route.js';
import { execHostRegistrationsOf } from './exec-host-wsl.js';
import { diag } from './diag.js';
import { WSL_TERMINAL_CONTEXT } from './terminal-context.js';
import { mapVisiblePathToHost, visiblePathFromHost, relativeUnderVisible } from './client-host-aware.js';
import { logStartup } from './startup-log.js';
/** Windows 侧合法 cwd（终端进程在这里启动，Linux 目录由 wsl.exe 决定）。 */
const WINDOWS_CWD = process.env.SystemRoot ?? 'C:\\Windows';
const SYSTEM32 = `${WINDOWS_CWD}\\System32`;
function normalizeVisiblePath(value) {
    return String(value ?? '').replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase();
}
/** cwd 是否落在某会话的可见工作区根（含根本身）。 */
export function isVisiblePathUnder(root, cwd) {
    const r = normalizeVisiblePath(root);
    const c = normalizeVisiblePath(cwd);
    return r.length > 0 && (c === r || c.startsWith(`${r}/`));
}
const DISCOVERY_OUTPUT_FLAGS = new Set(['--show-toplevel', '--absolute-git-dir', '--git-path']);
function discoveryOutputKinds(argv) {
    const kinds = [];
    for (const arg of Array.isArray(argv) ? argv.slice(1) : []) {
        if (typeof arg === 'string' && DISCOVERY_OUTPUT_FLAGS.has(arg))
            kinds.push(arg);
    }
    return kinds;
}
/** WSL 绝对路径 → 宿主可读的 UNC（给官方 recorder 在 Windows 侧读 gitDir/index 等用）。 */
function hostUncOf(linuxPath, distro) {
    const d = String(distro ?? '').trim();
    if (!d)
        return linuxPath;
    const tail = String(linuxPath).replace(/\//g, '\\');
    return `\\\\wsl.localhost\\${d}${tail}`;
}
/**
 * 把 discovery 的 Linux 绝对路径输出改写：`--show-toplevel` 回到 visible 坐标（决定 changedFile
 * 的显示与相对路径），`--absolute-git-dir` / `--git-path` 回 UNC 宿主可读坐标（官方 recorder
 * 用 host node:fs 读 `join(gitDir, "index")`）。其他输出原样。
 */
function mapDiscoveryOutput(text, mapping, kinds = []) {
    if (typeof text !== 'string' || text.length === 0)
        return text;
    let i = 0;
    return text.split('\n').map((line) => {
        const hasCr = line.endsWith('\r');
        const raw = hasCr ? line.slice(0, -1) : line;
        if (!raw.startsWith('/'))
            return line;
        const kind = kinds[i++] ?? '--show-toplevel';
        const mapped = kind === '--show-toplevel'
            ? visiblePathFromHost(raw, mapping)
            : hostUncOf(raw, mapping.distro);
        return hasCr ? `${mapped}\r` : mapped;
    }).join('\n');
}
/** 把 discovery 的 WSL 绝对路径输出改写回可见/UNC 坐标；其他输出原样。 */
function wrapDiscoveryHandle(handle, mapping, argv) {
    const collected = handle?.collected;
    const stdout = collected?.stdout;
    if (!stdout || typeof stdout.readFrom !== 'function')
        return handle;
    const wrappedStdout = {
        ...stdout,
        readFrom(offset, ...rest) {
            const r = stdout.readFrom(offset, ...rest);
            return r && typeof r.text === 'string' ? { ...r, text: mapDiscoveryOutput(r.text, mapping, discoveryOutputKinds(argv)) } : r;
        },
    };
    return new Proxy(handle, {
        get(target, prop, receiver) {
            if (prop === 'collected')
                return { ...collected, stdout: wrappedStdout };
            return Reflect.get(target, prop, receiver);
        },
    });
}
/** 会话主机 git 的 GIT_* 值翻译：visibleRoot 下的 Windows 路径回 hostRoot，UNC→Linux，盘符→/mnt。 */
function translateSessionGitValue(value, mapping) {
    if (typeof value !== 'string' || value.length === 0)
        return value;
    if (value.includes(';')) {
        let changed = false;
        const mapped = value.split(';').map((part) => {
            const t = translateSessionGitValue(part, mapping);
            if (t !== part)
                changed = true;
            return t;
        });
        return changed ? mapped.join(':') : value;
    }
    const rel = relativeUnderVisible(mapping.visibleRoot, value);
    if (rel !== undefined)
        return mapVisiblePathToHost(value, mapping);
    const unc = parseWslUncPath(value);
    if (unc && String(unc.distro).toLowerCase() === String(mapping.distro ?? '').toLowerCase())
        return unc.linuxPath;
    return translateGitEnvValue(value);
}
function translateSessionGitEnv(env, mapping) {
    const out = {};
    const wslenv = [];
    for (const [name, value] of Object.entries(env ?? {})) {
        if (name.startsWith('GIT_')) {
            out[name] = translateSessionGitValue(value, mapping);
            wslenv.push(name);
        }
        else {
            out[name] = value;
        }
    }
    return { env: out, wslenv };
}
/** 宿主是否有可用的 Windows git（native git 路由前置；缺则回落 WSL git，避免 spawn ENOENT 回归）。 */
let _hasWinGit;
function hasWindowsGit() {
    if (_hasWinGit !== undefined)
        return _hasWinGit;
    _hasWinGit = false;
    if (process.platform !== 'win32')
        return false;
    try {
        for (const dir of String(process.env.PATH ?? '').split(';')) {
            if (!dir)
                continue;
            for (const name of ['git.exe', 'git.cmd', 'git.bat']) {
                try {
                    if (fs.existsSync(path.join(dir, name))) {
                        _hasWinGit = true;
                        return true;
                    }
                }
                catch {
                    /* ignore */
                }
            }
        }
    }
    catch {
        /* ignore */
    }
    return _hasWinGit;
}
/**
 * wsl.exe 的绝对路径；非 Windows 退回 PATH 上的名字（仅测试用）。
 * @returns {string}
 */
function wslExecutable() {
    return process.platform === 'win32' ? `${SYSTEM32}\\wsl.exe` : 'wsl.exe';
}
/**
 * 是否是 WSL 的 UNC 工作区 cwd。
 * @param {unknown} cwd
 * @returns {boolean}
 */
export function isWslUncCwd(cwd) {
    return typeof cwd === 'string' && /^\\\\wsl(?:\.localhost|\$)\\/i.test(cwd);
}
/** 官方 Agent 终端（terminal-bash / 持久终端后端）的环境标记：不是用户侧 terminalController.userLaunch。 */
export function isAgentTerminalEnv(env) {
    return env?.DSH_SHELL === '1' || (env?.DSH_PTY_SESSION_ID !== undefined && env?.DSH_PTY_SESSION_ID !== null);
}
/**
 * 包装宿主 `subprocess.spawnTerminal`。
 * @param {object} host - 宿主 subprocess 服务实例
 * @param {{distro?: string}} [cfg]
 * @param {object} [options] - `hostForSession(sessionId)` 返回 `{distro,cwd}`；仅用于旧 UNC 终端
 *   的兜底判定。用户/全权限 Agent 终端由 terminal-host-aware 写进 env 的进程内 Symbol 上下文直接路由。
 * @returns {() => void} 恢复原方法的 disposer
 */
export function installSubprocessBridge(host, cfg = {}, options = {}) {
    if (!host || typeof host.spawnTerminal !== 'function') {
        throw new Error('dsh-remote-wsl subprocess bridge: 宿主 subprocess.spawnTerminal 不可用');
    }
    const original = host.spawnTerminal;
    const distro = typeof cfg.distro === 'string' ? cfg.distro.trim() : '';
    const log = typeof options?.log === 'function' ? options.log : (message) => logStartup(message);
    const wrapped = function spawnTerminalFromWsl(spec = {}) {
        const rawEnv = spec.env ?? {};
        const terminalContext = rawEnv[WSL_TERMINAL_CONTEXT];
        let selected;
        if (terminalContext && typeof terminalContext === 'object') {
            selected = {
                distro: typeof terminalContext.distro === 'string' && terminalContext.distro ? terminalContext.distro : distro,
                cwd: terminalContext.cwd,
                shellName: terminalContext.shellPath === '/bin/sh' ? 'sh' : 'bash',
            };
        }
        else {
            // 官方 Agent 终端（terminal-bash 的 DSH_SHELL=1 / DSH_PTY_SESSION_ID）在宿主侧有
            // 自己的 sandbox argv；没有我们 userLaunch/agentLaunch 的进程内上下文时绝不改写成 WSL。
            if (isAgentTerminalEnv(rawEnv))
                return original.call(host, spec);
            try {
                selected = typeof options?.hostForSession === 'function' ? options.hostForSession(rawEnv.DSH_SESSION_ID) : undefined;
            }
            catch (e) {
                log(`remote-wsl: 终端主机查询失败（session=${String(rawEnv.DSH_SESSION_ID ?? '')}）：${e?.message ?? String(e)}`);
                selected = undefined;
            }
            // 会话明确选了本插件 WSL 主机，但调用方不是我们的 user/agent launch（没有上下文）：
            // 不猜 shell/沙箱，保持官方宿主实现，避免把别人的受限终端改成 unsandboxed bash。
            if (selected)
                return original.call(host, spec);
        }
        if (!selected && !isWslUncCwd(spec.cwd))
            return original.call(host, spec);
        diag('terminal-route', selected ? `session-host WSL cwd=${selected.cwd}` : 'wsl bash cwd=' + String(spec.cwd));
        // UNC cwd 同时给出真实发行版与 Linux 路径：优先用 cwd 里的 distro（比配置更准），
        // 并把 Linux 路径作为 `--cd`；否则 bash 会落在宿主 cwd 映射出的 /mnt/c/Windows。
        const unc = parseWslUncPath(spec.cwd);
        const targetDistro = selected?.distro || unc?.distro || distro;
        const linuxCwd = selected?.cwd || unc?.linuxPath;
        const shellName = selected?.shellName || 'bash';
        const argv = [
            wslExecutable(),
            ...(targetDistro ? ['-d', targetDistro] : []),
            ...(linuxCwd ? ['--cd', linuxCwd] : []),
            '--exec',
            shellName,
            '-l',
        ];
        const env = {
            ...rawEnv,
            SystemRoot: WINDOWS_CWD,
            PATH: [SYSTEM32, process.env.PATH ?? ''].filter(Boolean).join(';'),
            TERM: spec.terminalType ?? 'xterm-256color',
        };
        delete env[WSL_TERMINAL_CONTEXT];
        return original.call(host, {
            ...spec,
            argv,
            cwd: WINDOWS_CWD,
            env,
            rows: spec.rows ?? 24,
            cols: spec.cols ?? 80,
            terminalType: spec.terminalType ?? 'xterm-256color',
            graceMs: spec.graceMs ?? 1200,
        });
    };
    host.spawnTerminal = wrapped;
    // git spawn 路由：仅重写"git + distro UNC cwd"的 spawn，其余原样透传；不碰 @deepseek-ai 内部类。
    const originalSpawn = typeof host.spawn === 'function' ? host.spawn : null;
    let wrappedSpawn = null;
    if (originalSpawn) {
        const wslPath = wslExecutable();
        wrappedSpawn = function spawnRoutedGit(spec = {}) {
            // 优先：/mnt 工作区的 git 用宿主 git.exe 以 D:\ 为 cwd 原生跑（免 9P）。
            let native;
            try {
                native = nativeGitRewrite({ argv: spec.argv, cwd: spec.cwd });
            }
            catch {
                native = undefined;
            }
            if (native !== undefined && hasWindowsGit()) {
                diag('git-route', 'native git ' + native.gitArgv.join(' ') + ' cwd=' + native.windowsCwd);
                // 不翻译 env：宿主 git 直接吃调用方的 Windows 语义。
                return originalSpawn.call(host, { ...spec, argv: native.gitArgv, cwd: native.windowsCwd, env: spec.env });
            }
            let rw;
            try {
                rw = gitSpawnRewrite({ argv: spec.argv, cwd: spec.cwd, wslPath });
            }
            catch {
                rw = undefined;
            }
            if (rw !== undefined) {
                diag('git-route', 'git ' + rw.gitArgv.join(' ') + ' cwd=' + String(spec.cwd) + ' distro=' + rw.distro);
                const { env, wslenv } = translateGitEnv(spec.env);
                const baseWslenv = typeof spec.env?.WSLENV === 'string' ? spec.env.WSLENV.split(':').filter(Boolean) : [];
                const env2 = { ...env, WSLENV: [...baseWslenv, ...wslenv].join(':') };
                return originalSpawn.call(host, { ...spec, argv: rw.wslArgv, cwd: WINDOWS_CWD, env: env2 });
            }
            // 手工选 WSL 主机、但 header.cwd 仍是 Windows 路径的会话：workspaceChanges 的 git
            // snapshot spawn 看到的是本地 cwd；按 live session 的 {visibleRoot↔host.cwd} 映射，
            // 把整条 git 命令链（含 discovery）搬进主机。discovery 的 Linux 绝对路径输出要映射回
            // visible 坐标，否则官方 locateGitWorkspace 会按 Windows cwd 解析成 C:\home\...。
            let localHost;
            try {
                localHost = isGitProgram(spec.argv?.[0]) && typeof options?.gitHostForPath === 'function' ? options.gitHostForPath(spec.cwd) : undefined;
            }
            catch (e) {
                log(`remote-wsl: git 主机查询失败（cwd=${String(spec.cwd)}）：${e?.message ?? String(e)}`);
                localHost = undefined;
            }
            if (localHost && typeof localHost.visibleRoot === 'string' && typeof localHost.hostRoot === 'string') {
                const mapping = { visibleRoot: localHost.visibleRoot, hostRoot: localHost.hostRoot, distro: String(localHost.distro ?? distro) };
                const linuxCwd = mapVisiblePathToHost(spec.cwd, mapping);
                if (typeof linuxCwd === 'string' && linuxCwd.startsWith('/')) {
                    const targetDistro = mapping.distro || distro;
                    const gitArgv = ['git', ...spec.argv.slice(1)];
                    const wslArgv = [
                        wslPath,
                        ...(targetDistro ? ['-d', targetDistro] : []),
                        '--cd', linuxCwd,
                        '--exec', ...gitArgv,
                    ];
                    const { env, wslenv } = translateSessionGitEnv(spec.env, mapping);
                    const baseWslenv = typeof spec.env?.WSLENV === 'string' ? spec.env.WSLENV.split(':').filter(Boolean) : [];
                    const env2 = { ...env, WSLENV: [...baseWslenv, ...wslenv].join(':') };
                    diag('git-route', `session-host git ${gitArgv.join(' ')} visible=${String(spec.cwd)} host=${linuxCwd}`);
                    const handle = originalSpawn.call(host, { ...spec, argv: wslArgv, cwd: WINDOWS_CWD, env: env2 });
                    return isGitDiscovery(spec.argv) ? wrapDiscoveryHandle(handle, mapping, spec.argv) : handle;
                }
            }
            return originalSpawn.call(host, spec);
        };
        host.spawn = wrappedSpawn;
    }
    else {
        diag('git-route', 'skipped: host subprocess.spawn 不可用，git 路由未启用');
    }
    return () => {
        if (host.spawnTerminal === wrapped)
            host.spawnTerminal = original;
        if (wrappedSpawn !== null && host.spawn === wrappedSpawn)
            host.spawn = originalSpawn;
    };
}
/**
 * 在插件根 ctx 上安装 bridge（子服务可用后执行）。
 * @param {object} ctx - 插件 context
 * @param {object} [rawConfig] - 插件配置
 */
export function installSubprocessBridgeFromContext(ctx, rawConfig = {}, options = {}) {
    if (!ctx || typeof ctx.inject !== 'function')
        return;
    ctx.inject(['subprocess'], (child) => {
        const host = typeof child.get === 'function' ? child.get('subprocess') : undefined;
        if (!host)
            return;
        const externalRegistrations = Array.isArray(options.registrations);
        const registrations = externalRegistrations ? options.registrations : execHostRegistrationsOf(rawConfig ?? {}, []);
        if (!externalRegistrations && registrations.length === 0)
            return;
        // 共享数组会随异步发现追加新发行版：每次按当前 handle 现查，不在安装时拍快照。
        const distroOfHandle = (id) => {
            const reg = registrations.find((r) => r && String(r.handle) === String(id));
            return reg ? String(reg.distro ?? '') : '';
        };
        const hostForSession = (sessionId) => {
            try {
                if (!sessionId)
                    return undefined;
                const sessions = typeof child.get === 'function' ? child.get('sessions') : undefined;
                const workingDirectory = typeof child.get === 'function' ? child.get('workingDirectory') : undefined;
                if (!sessions || typeof sessions.get !== 'function' || !workingDirectory || typeof workingDirectory.host !== 'function')
                    return undefined;
                const session = sessions.get(sessionId);
                if (!session)
                    return undefined;
                const selectedHost = workingDirectory.host(session);
                const distro = selectedHost ? distroOfHandle(selectedHost.id) : '';
                if (!distro)
                    return undefined;
                return { distro, cwd: selectedHost.cwd };
            }
            catch {
                return undefined;
            }
        };
        const gitHostForPath = (cwd) => {
            try {
                if (!cwd || typeof cwd !== 'string' || isWslUncCwd(cwd))
                    return undefined;
                const agents = typeof child.get === 'function' ? child.get('agents') : undefined;
                const workingDirectory = typeof child.get === 'function' ? child.get('workingDirectory') : undefined;
                if (registrations.length === 0 || !agents || typeof agents.list !== 'function' || !workingDirectory)
                    return undefined;
                const found = new Map();
                let localCovers = false;
                for (const agent of agents.list()) {
                    const session = agent?.session;
                    if (!session)
                        continue;
                    let visible;
                    let selectedHost;
                    try {
                        visible = workingDirectory.get?.(session) ?? session.header?.cwd;
                        selectedHost = workingDirectory.host?.(session);
                    }
                    catch (e) {
                        logStartup(`remote-wsl: git 主机查询跳过会话 ${String(session.id ?? session.header?.id ?? '')}：${e?.message ?? String(e)}`);
                        continue;
                    }
                    if (!visible)
                        continue;
                    const covered = isVisiblePathUnder(visible, cwd) ||
                        (selectedHost && typeof selectedHost.cwd === 'string' && isVisiblePathUnder(selectedHost.cwd, cwd));
                    if (!covered)
                        continue;
                    const distro = selectedHost ? distroOfHandle(selectedHost.id) : '';
                    if (distro) {
                        const item = {
                            distro,
                            visibleRoot: String(visible),
                            hostRoot: String(selectedHost.cwd ?? ''),
                        };
                        found.set(`${item.distro}\0${item.visibleRoot}\0${item.hostRoot}`, item);
                    }
                    else {
                        localCovers = true;
                    }
                }
                // 同一可见 cwd 若还被本地会话使用，不把它的 git 偷走；不同 WSL 主机映射冲突也不猜。
                if (localCovers || found.size !== 1)
                    return undefined;
                return [...found.values()][0];
            }
            catch (e) {
                logStartup(`remote-wsl: git 主机查询失败（cwd=${String(cwd)}）：${e?.message ?? String(e)}`);
                return undefined;
            }
        };
        try {
            const restore = installSubprocessBridge(host, rawConfig, { hostForSession, gitHostForPath });
            if (typeof child.effect === 'function')
                child.effect(() => restore);
        }
        catch (e) {
            // 明确失败：写启动日志（桌面 GUI 看不到 stderr），不静默降级。
            try {
                const dir = path.join(process.env.USERPROFILE ?? os.homedir(), '.dsh', 'remote-wsl');
                fs.mkdirSync(dir, { recursive: true });
                fs.appendFileSync(path.join(dir, 'startup.log'), `${new Date().toISOString()} subprocess bridge 安装失败：${e?.message ?? e}\n`);
            }
            catch {
                /* 日志失败不影响主流程 */
            }
        }
    });
}
