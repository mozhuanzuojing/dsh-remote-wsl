/**
 * dsh-remote-wsl / terminal-host-aware —— 让官方右侧栏 Terminal 的 cwd / shell 列表 / 标签也跟随
 * 会话的 WSL 执行主机（不仅是内容通过 subprocess-bridge 跑进 WSL bash）。
 *
 * 官方 terminalController 通过 `workingDirectory.get(session)` 取本地 cwd，用宿主 subprocess 的
 * `terminalEnvironment()` 发现 PowerShell/cmd；它不读 workingDirectory.host 的主机选择。这里包装
 * terminalController 实例的 environment / shells / userLaunch / agentLaunch 四个方法，只对选了
 * 本插件 WSL 主机的会话返回 Linux cwd 与 bash/sh 配置，并把 {cwd, shellPath} 放进 env 上的进程内
 * Symbol 上下文，交给 subprocess-bridge 改写 spawnTerminal（不按会话 id 猜 argv）。
 * 官方 Agent 终端在受限沙箱模式明确拒绝，避免宿主侧把它换成 unsandboxed WSL bash。
 *
 * @module dsh-remote-wsl/terminal-host-aware
 */
import { execHostRegistrationsOf } from './exec-host-wsl.js';
import { logStartup } from './startup-log.js';
import { WSL_TERMINAL_CONTEXT } from './terminal-context.js';
/** WSL 侧默认暴露的 shell 配置（bash 必然存在；不假报 zsh/fish 等未验证候选）。 */
export const WSL_TERMINAL_SHELLS = Object.freeze([
    Object.freeze({ path: '/bin/bash', name: 'bash', args: Object.freeze(['-i']) }),
    Object.freeze({ path: '/bin/sh', name: 'sh', args: Object.freeze(['-i']) }),
]);
function cloneShell(shell) {
    return { path: shell.path, name: shell.name, args: [...shell.args] };
}
/**
 * 包装 terminalController 实例的方法。`hostOfAgent(agent)` 返回 `{cwd}`（仅 WSL 主机）或 undefined。
 * 返回 restore；不改非 WSL 主机会话。
 */
export function wrapTerminalController(service, hostOfAgent, { log } = {}) {
    if (!service || typeof hostOfAgent !== 'function')
        return () => { };
    const original = new Map();
    const ownDescriptors = new Map();
    const warn = (message) => log?.(message);
    const patch = (name, make) => {
        const fn = service[name];
        if (typeof fn !== 'function')
            return;
        original.set(name, fn);
        if (Object.prototype.hasOwnProperty.call(service, name)) {
            const desc = Object.getOwnPropertyDescriptor(service, name);
            if (desc)
                ownDescriptors.set(name, desc);
        }
        service[name] = make(fn);
    };
    patch('environment', (orig) => async function hostAwareEnvironment(agent, signal) {
        const env = await orig.call(this, agent, signal);
        const host = safeHostOf(hostOfAgent, agent, warn);
        return host ? { ...env, cwd: host.cwd } : env;
    });
    patch('shells', (orig) => async function hostAwareShells(agent, signal) {
        const host = safeHostOf(hostOfAgent, agent, warn);
        if (!host)
            return orig.call(this, agent, signal);
        signal?.throwIfAborted?.();
        return WSL_TERMINAL_SHELLS.map(cloneShell);
    });
    patch('userLaunch', (orig) => async function hostAwareUserLaunch(agent, request, signal) {
        const host = safeHostOf(hostOfAgent, agent, warn);
        if (!host)
            return orig.call(this, agent, request, signal);
        signal?.throwIfAborted?.();
        const shells = WSL_TERMINAL_SHELLS;
        const shell = request.shellPath === undefined
            ? shells[0]
            : shells.find((candidate) => candidate.path === request.shellPath);
        if (shell === undefined)
            throw new Error('Selected shell is not available in this execution environment');
        return {
            argv: [shell.path, ...shell.args],
            env: {
                DSH_SESSION_ID: agent.id,
                [WSL_TERMINAL_CONTEXT]: { cwd: host.cwd, shellPath: shell.path, ...(host.distro ? { distro: host.distro } : {}) },
            },
            info: {
                id: request.id,
                shell: cloneShell(shell),
                title: shell.name,
                cwd: host.cwd,
                cols: request.cols,
                rows: request.rows,
                state: 'running',
                exitCode: null,
                origin: 'user',
                control: 'user',
            },
        };
    });
    // Agent 终端只能在其沙箱策略真正可用时跟随 WSL：
    //   · danger-full-access 没有要保留的沙箱，直接给 WSL bash；
    //   · workspace-write / read-only 的官方 AGENT 终端依赖宿主 sandbox argv，不能在宿主侧
    //     偷换成 unsandboxed wsl bash（旧 subprocess-bridge 的按 DSH_SESSION_ID 改写正是这样）。
    //     受限模式明确报错，模型应改用官方 bash 工具（由 exec-host/bwrap 约束）。
    patch('agentLaunch', (orig) => async function hostAwareAgentLaunch(agent, id, request, signal) {
        const host = safeHostOf(hostOfAgent, agent, warn);
        if (!host)
            return orig.call(this, agent, id, request, signal);
        signal?.throwIfAborted?.();
        const mode = request?.policy?.mode;
        if (mode !== 'danger-full-access') {
            throw new Error(`Agent terminals on a WSL execution host are unavailable in ${String(mode ?? 'unknown')} sandbox mode; ` +
                'use the official bash tool (exec-host/bwrap) or ask the user to open a terminal in the side panel.');
        }
        const shell = WSL_TERMINAL_SHELLS[0];
        const env = {
            ...(request?.env ?? {}),
            DSH_SESSION_ID: agent.id,
            [WSL_TERMINAL_CONTEXT]: { cwd: host.cwd, shellPath: shell.path, ...(host.distro ? { distro: host.distro } : {}) },
        };
        return {
            argv: [shell.path, ...shell.args],
            env,
            info: {
                id,
                shell: cloneShell(shell),
                title: request?.title ?? 'bash',
                cwd: host.cwd,
                cols: request?.cols,
                rows: request?.rows,
                state: 'running',
                exitCode: null,
                origin: 'agent',
                control: 'agent',
                sandboxMode: mode,
            },
        };
    });
    return () => {
        for (const name of original.keys()) {
            try {
                const own = ownDescriptors.get(name);
                if (own) {
                    // 宿主把方法做成自有属性（例如普通对象 service）：还原原描述符。
                    Object.defineProperty(service, name, own);
                }
                else {
                    // 安装时写在 traceable service 底层实例上的自有属性；删掉它即恢复原型方法。
                    // （Cordis 每次 get 方法都会重新包一层 shadow，不能把安装时抓到的 shadow 再写回去。）
                    delete service[name];
                }
            }
            catch (e) {
                warn(`client UI host-aware：还原 terminalController.${name} 失败（${e?.message ?? e}）`);
            }
        }
    };
}
/** hostOfAgent 抛错时记录并视为非 WSL 会话（继续宿主实现）；不能静默吞掉。 */
function safeHostOf(hostOfAgent, agent, warn) {
    try {
        return hostOfAgent(agent);
    }
    catch (e) {
        if (typeof warn === 'function') {
            warn(`client UI host-aware：读取会话主机选择失败（session=${String(agent?.id ?? '')}）：${e?.message ?? String(e)}`);
        }
        return undefined;
    }
}
/**
 * 安装 terminalController 的 cwd/shell 包装（依赖官方 terminalController 已挂载）。
 * 仅当 terminalController 可用时生效；失败写 startup.log，不抛。
 */
export function installTerminalHostAware(ctx, rawConfig = {}, options = {}) {
    if (!ctx || typeof ctx.inject !== 'function')
        return;
    const externalRegistrations = Array.isArray(options.registrations);
    const registrations = externalRegistrations ? options.registrations : execHostRegistrationsOf(rawConfig ?? {}, []);
    if (!externalRegistrations && registrations.length === 0)
        return;
    // 共享数组会随异步发现追加新发行版：每次按当前 handle 现查。
    const distroOfHandle = (id) => {
        const reg = registrations.find((r) => r && String(r.handle) === String(id));
        return reg ? String(reg.distro ?? '') : '';
    };
    const log = typeof options.log === 'function' ? options.log : logStartup;
    let disposed = false;
    if (typeof ctx.effect === 'function')
        ctx.effect(() => () => { disposed = true; });
    ctx.inject(['terminalController', 'workingDirectory'], (child) => {
        if (disposed)
            return;
        const get = (k) => (typeof child.get === 'function' ? child.get(k) : undefined);
        const service = get('terminalController');
        const workingDirectory = get('workingDirectory');
        if (!service || !workingDirectory || typeof workingDirectory.host !== 'function')
            return;
        const hostOfAgent = (agent) => {
            const session = agent?.session;
            if (!session)
                return undefined;
            const host = workingDirectory.host(session);
            const distro = host ? distroOfHandle(host.id) : '';
            if (!distro)
                return undefined;
            return { cwd: String(host.cwd ?? ''), distro };
        };
        try {
            const restore = wrapTerminalController(service, hostOfAgent, { log });
            if (typeof child.effect === 'function')
                child.effect(() => restore);
            log('client UI host-aware：terminalController 已包装（WSL 主机会话的 cwd/shell 列表跟随主机）');
        }
        catch (e) {
            log(`client UI host-aware：包装 terminalController 失败（${e?.message ?? e}）`);
        }
    });
}
