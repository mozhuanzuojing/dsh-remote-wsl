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
 *   - `spec.cwd` 是 `\\wsl.localhost\…` / `\\wsl$\…`（WSL 会话的工作区）⇒ 换成
 *     `wsl.exe [-d <cwd 里的发行版>] [--cd <cwd 的 Linux 路径>] --exec bash -l`，
 *     宿主 cwd 改到 Windows 有效目录（Linux 侧由 --cd 决定）；
 *   - 其它 cwd 原样调用宿主实现。
 * 这样不改 controller、不依赖 isolate 作用域，也不影响 Windows 会话。
 *
 * ## 诚实边界
 * - 只按 **cwd** 判定 WSL 会话；WSL preset + Windows 盘符 cwd 的会话仍会走 Windows shell。
 * - `--cd` 只对 UNC 路径可用；没有 UNC 时 bash 从宿主 cwd 映射的 `/mnt/...` 开始。
 * - controller 的 shell 发现仍走宿主 `terminalEnvironment`，所以终端标签可能显示
 *   `cmd.exe`/`PowerShell`，内容却是发行版 bash（外观与事实不一致）。
 * - 这是对宿主服务实例的运行时包装；宿主若冻结该实例或更换 API，bridge 会明确失败
 *   （启动日志），不会静默假装。
 *
 * @module dsh-remote-wsl/subprocess-bridge
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseWslUncPath } from './unc-path.js';
import { gitSpawnRewrite, translateGitEnv, nativeGitRewrite, isGitDiscovery, isGitProgram } from './git-route.js';
import { execHostRegistrationOf } from './exec-host-wsl.js';
import { diag } from './diag.js';
import { WSL_TERMINAL_CONTEXT } from './terminal-context.js';
import { mapVisiblePathToHost, visiblePathFromHost } from './client-host-aware.js';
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
function mapDiscoveryOutput(text, mapping) {
    if (typeof text !== 'string' || text.length === 0)
        return text;
    return text.split('\n').map((line) => {
        const hasCr = line.endsWith('\r');
        const raw = hasCr ? line.slice(0, -1) : line;
        if (!raw.startsWith('/'))
            return line;
        const mapped = visiblePathFromHost(raw, mapping);
        return hasCr ? `${mapped}\r` : mapped;
    }).join('\n');
}
/** 把 discovery 的 WSL 绝对路径输出改写回 visible 坐标；其他输出原样。 */
function wrapDiscoveryHandle(handle, mapping) {
    const collected = handle?.collected;
    const stdout = collected?.stdout;
    if (!stdout || typeof stdout.readFrom !== 'function')
        return handle;
    const wrappedStdout = {
        ...stdout,
        readFrom(offset, ...rest) {
            const r = stdout.readFrom(offset, ...rest);
            return r && typeof r.text === 'string' ? { ...r, text: mapDiscoveryOutput(r.text, mapping) } : r;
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
    const wrapped = function spawnTerminalFromWsl(spec = {}) {
        const rawEnv = spec.env ?? {};
        const terminalContext = rawEnv[WSL_TERMINAL_CONTEXT];
        let selected;
        if (terminalContext && typeof terminalContext === 'object') {
            selected = { distro, cwd: terminalContext.cwd, shellName: terminalContext.shellPath === '/bin/sh' ? 'sh' : 'bash' };
        }
        else {
            // 官方 Agent 终端（terminal-bash 的 DSH_SHELL=1 / DSH_PTY_SESSION_ID）在宿主侧有
            // 自己的 sandbox argv；没有我们 userLaunch/agentLaunch 的进程内上下文时绝不改写成 WSL。
            if (isAgentTerminalEnv(rawEnv))
                return original.call(host, spec);
            try {
                selected = typeof options?.hostForSession === 'function' ? options.hostForSession(rawEnv.DSH_SESSION_ID) : undefined;
            }
            catch {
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
            catch {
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
                    const { env, wslenv } = translateGitEnv(spec.env);
                    const baseWslenv = typeof spec.env?.WSLENV === 'string' ? spec.env.WSLENV.split(':').filter(Boolean) : [];
                    const env2 = { ...env, WSLENV: [...baseWslenv, ...wslenv].join(':') };
                    diag('git-route', `session-host git ${gitArgv.join(' ')} visible=${String(spec.cwd)} host=${linuxCwd}`);
                    const handle = originalSpawn.call(host, { ...spec, argv: wslArgv, cwd: WINDOWS_CWD, env: env2 });
                    return isGitDiscovery(spec.argv) ? wrapDiscoveryHandle(handle, mapping) : handle;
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
export function installSubprocessBridgeFromContext(ctx, rawConfig = {}) {
    if (!ctx || typeof ctx.inject !== 'function')
        return;
    ctx.inject(['subprocess'], (child) => {
        const host = typeof child.get === 'function' ? child.get('subprocess') : undefined;
        if (!host)
            return;
        const registration = execHostRegistrationOf(rawConfig);
        const hostForSession = (sessionId) => {
            try {
                if (!sessionId || !registration)
                    return undefined;
                const sessions = typeof child.get === 'function' ? child.get('sessions') : undefined;
                const workingDirectory = typeof child.get === 'function' ? child.get('workingDirectory') : undefined;
                if (!sessions || typeof sessions.get !== 'function' || !workingDirectory || typeof workingDirectory.host !== 'function')
                    return undefined;
                const session = sessions.get(sessionId);
                if (!session)
                    return undefined;
                const selectedHost = workingDirectory.host(session);
                if (!selectedHost || selectedHost.id !== registration.handle)
                    return undefined;
                return { distro: String(rawConfig?.distro ?? ''), cwd: selectedHost.cwd };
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
                if (!registration || !agents || typeof agents.list !== 'function' || !workingDirectory)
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
                    catch {
                        continue;
                    }
                    if (!visible)
                        continue;
                    const covered = isVisiblePathUnder(visible, cwd) ||
                        (selectedHost && typeof selectedHost.cwd === 'string' && isVisiblePathUnder(selectedHost.cwd, cwd));
                    if (!covered)
                        continue;
                    if (selectedHost && selectedHost.id === registration.handle) {
                        const item = {
                            distro: String(rawConfig?.distro ?? ''),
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
            catch {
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
