/**
 * dsh-remote-wsl / host-tool-mask —— WSL 主机会话隐藏“本地限定”工具。
 *
 * 背景：DSH 的工具注册是全局的；没有声明 host 的工具默认只在 DSH 宿主进程所在地（本机 Windows）执行。
 * 会话选择 WSL 执行主机后，模型仍能在工具 schema 里看到 pwsh、Windows 侧 MCP 工具（如 u8kit_encrypt）
 * 等本地限定工具，直到调用时才被 core 以 HOST_UNSUPPORTED 拒绝；错误文案还建议“switch back to the
 * local host”，对只允许 WSL 一台机器的会话并不可操作，模型会被误导反复尝试本地工具。
 *
 * 做法：利用 DSH 官方的 per-Agent 限制 `agent.ctx.tools.restrict({ deny })`（官方 exec-host-policy
 * 自己就用它给单机会话隐藏 list_host/change_host）：
 *   · 仅当会话当前主机是本插件的 WSL handle 时生效；
 *   · 收集当前 Agent 可见工具里 `host === undefined` 的名字（bound / explicit / independent 都不是本地
 *     限定），跳过保留入口 run_code；
 *   · `tools.getAll(agent)` 会应用已经安装的 restriction，隐藏后的本地工具不会再出现在可见列表里。
 *     因此每次同步把“新发现的本地限定工具”并入已 deny 集合（并集，只增不减），不从头重算，
 *     否则会把自己刚隐藏的工具当成消失而撤销限制，来回抖动；
 *   · 监听 agent/created、agent/disposed、session/event 的 workspace-root/change、tools/change（MCP 工具
 *     可能后注册/重连）；host 切回本地或 Agent 销毁时 dispose 掉限制。
 *
 * 边界：这是 WSL 会话内的精确补丁，只在插件启用 execHost 且会话当前选中本插件 WSL handle 时生效；
 * 它只隐藏工具，不提供跨主机调用（Windows 侧 MCP 工具拿不到 WSL 路径，仍应在本地会话使用）。
 * PTC preset 的根只暴露程序入口 run_code，`tools.getAll(agent)` 枚举不到程序内绑定的工具，因此 PTC
 * 会话不做 deny（只依赖系统提示词约束）；适用于 native 工具根的标准会话。
 *
 * @module dsh-remote-wsl/host-tool-mask
 */
import { execHostRegistrationsOf } from './exec-host-wsl.js';
import { logStartup } from './startup-log.js';
export const name = 'dsh-remote-wsl-host-tool-mask';
/**
 * 工具定义是否“本地限定”：未声明 host 也不跟随执行主机。
 * bound 表示跟随执行主机；explicit/independent 自己处理主机或与主机无关；run_code 是保留入口，不能 deny。
 */
export function isLocalOnlyTool(definition) {
    return Boolean(definition)
        && typeof definition.name === 'string'
        && definition.name.length > 0
        && definition.name !== 'run_code'
        && definition.host === undefined;
}
/** 从可见工具定义里挑出本地限定工具名（去重、排序；稳定顺序便于比较与测试）。 */
export function localOnlyToolNames(definitions) {
    const names = new Set();
    if (Array.isArray(definitions)) {
        for (const definition of definitions) {
            if (isLocalOnlyTool(definition))
                names.add(definition.name);
        }
    }
    return [...names].sort();
}
/** 合并本次发现的本地限定工具与已经 deny 的名字（并集；已 deny 的名字即使本次不可见也保留）。 */
export function mergeDenyNames(current, discovered) {
    const set = new Set();
    if (Array.isArray(current)) {
        for (const name of current) {
            if (typeof name === 'string' && name.length > 0)
                set.add(name);
        }
    }
    if (Array.isArray(discovered)) {
        for (const name of discovered) {
            if (typeof name === 'string' && name.length > 0)
                set.add(name);
        }
    }
    return [...set].sort();
}
function serviceOf(child, key) {
    try {
        const value = typeof child?.get === 'function' ? child.get(key) : undefined;
        if (value !== undefined)
            return value;
    }
    catch {
        /* 退回属性访问 */
    }
    try {
        return child?.[key];
    }
    catch {
        return undefined;
    }
}
function sameNames(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i += 1)
        if (a[i] !== b[i])
            return false;
    return true;
}
/**
 * 安装 per-Agent 的本地限定工具屏蔽。
 * @param ctx - cordis 上下文（根插件）
 * @param rawConfig - 已 normalize 的插件配置
 * @param options - 测试缝/接线 { log?, registrations? }
 * @returns 同步 disposer（可重复调用）
 */
export function installHostToolMask(ctx, rawConfig = {}, options = {}) {
    if (!ctx || typeof ctx.inject !== 'function')
        return () => { };
    const externalRegistrations = Array.isArray(options.registrations);
    const registrations = externalRegistrations ? options.registrations : execHostRegistrationsOf(rawConfig ?? {}, []);
    if (!externalRegistrations && registrations.length === 0)
        return () => { };
    // 共享数组会随异步发现追加新发行版：每次按当前 handle 现查，不在安装时拍快照。
    const isOurHandle = (id) => registrations.some((r) => r && String(r.handle) === String(id));
    const log = typeof options?.log === 'function' ? options.log : (line) => logStartup(`remote-wsl: ${line}`);
    let disposed = false;
    let stop = () => { };
    ctx.inject(['tools', 'agents', 'execHostPolicy'], (child) => {
        if (disposed)
            return;
        const get = (key) => serviceOf(child, key);
        const tools = get('tools');
        const agents = get('agents');
        const policy = get('execHostPolicy');
        if (!tools || typeof tools.getAll !== 'function' || !policy || typeof policy.currentHost !== 'function') {
            log('host tool mask：缺少 tools.getAll 或 execHostPolicy.currentHost，跳过（不隐藏任何工具）');
            return;
        }
        /** agent -> { deny: string[], lift: () => void } */
        const masks = new Map();
        const ptcWarned = new WeakSet();
        let applying = false;
        let scheduled = false;
        const offs = [];
        const lift = (agent) => {
            const entry = masks.get(agent);
            if (!entry)
                return;
            masks.delete(agent);
            applying = true;
            try {
                entry.lift();
            }
            catch (e) {
                log(`host tool mask：撤销会话 ${String(agent?.id ?? '?')} 的工具限制失败（${e?.message ?? e}）`);
            }
            finally {
                applying = false;
            }
        };
        const apply = (agent, deny) => {
            const previous = masks.get(agent);
            if (previous && sameNames(previous.deny, deny))
                return;
            if (previous) {
                masks.delete(agent);
                applying = true;
                try {
                    previous.lift();
                }
                catch (e) {
                    log(`host tool mask：替换会话 ${String(agent?.id ?? '?')} 的旧工具限制失败（${e?.message ?? e}）`);
                }
                finally {
                    applying = false;
                }
            }
            const restrict = agent?.ctx?.tools?.restrict;
            if (typeof restrict !== 'function') {
                log(`host tool mask：会话 ${String(agent?.id ?? '?')} 缺少 agent.ctx.tools.restrict，跳过隐藏`);
                return;
            }
            applying = true;
            try {
                const dispose = restrict.call(agent.ctx.tools, { deny: [...deny] });
                masks.set(agent, { deny: [...deny], lift: typeof dispose === 'function' ? dispose : () => { } });
            }
            catch (e) {
                log(`host tool mask：对会话 ${String(agent?.id ?? '?')} 安装工具限制失败（${e?.message ?? e}）`);
            }
            finally {
                applying = false;
            }
        };
        const onWsl = (agent) => {
            try {
                const current = policy.currentHost(agent.session);
                return Boolean(current) && current.kind === 'exec-host' && isOurHandle(current.id);
            }
            catch (e) {
                log(`host tool mask：读取会话主机失败（${e?.message ?? e}）`);
                return false;
            }
        };
        const sync = (agent) => {
            if (disposed || !agent)
                return;
            if (!onWsl(agent)) {
                lift(agent);
                return;
            }
            const previous = masks.get(agent);
            let visible;
            try {
                visible = tools.getAll(agent);
            }
            catch (e) {
                log(`host tool mask：读取会话 ${String(agent?.id ?? '?')} 的工具清单失败（${e?.message ?? e}）`);
                return;
            }
            const discovered = localOnlyToolNames(visible);
            if (discovered.length === 0
                && Array.isArray(visible)
                && visible.length === 1
                && visible[0]?.name === 'run_code'
                && !ptcWarned.has(agent)) {
                ptcWarned.add(agent);
                log(`host tool mask：会话 ${String(agent?.id ?? '?')} 的工具视图只有 run_code（PTC 根），无法枚举程序内绑定的本地限定工具；该会话不做隐藏`);
            }
            const deny = mergeDenyNames(previous?.deny ?? [], discovered);
            if (deny.length === 0) {
                lift(agent);
                return;
            }
            apply(agent, deny);
        };
        const syncAll = () => {
            let list = [];
            try {
                list = typeof agents?.list === 'function' ? agents.list() : [];
            }
            catch (e) {
                log(`host tool mask：列出会话失败（${e?.message ?? e}）`);
                return;
            }
            for (const agent of Array.isArray(list) ? list : [])
                sync(agent);
        };
        const scheduleSyncAll = () => {
            if (disposed || applying || scheduled)
                return;
            scheduled = true;
            Promise.resolve().then(() => {
                scheduled = false;
                if (!disposed)
                    syncAll();
            });
        };
        const on = (event, handler) => {
            if (typeof child.on !== 'function')
                return;
            try {
                const off = child.on(event, handler);
                if (typeof off === 'function')
                    offs.push(off);
            }
            catch (e) {
                log(`host tool mask：监听 ${event} 失败（${e?.message ?? e}）`);
            }
        };
        on('agent/created', (payload) => {
            sync(payload?.agent);
            return undefined;
        });
        on('agent/disposed', (payload) => {
            lift(payload?.agent);
            return undefined;
        });
        on('session/event', (session, event) => {
            if (!event || event.type !== 'workspace-root/change')
                return undefined;
            let agent;
            try {
                agent = typeof agents?.get === 'function' ? agents.get(session?.id) : undefined;
            }
            catch {
                agent = undefined;
            }
            if (agent && agent.session === session)
                sync(agent);
            return undefined;
        });
        on('tools/change', () => {
            scheduleSyncAll();
        });
        // 插件重载/挂载时对已有的 live Agent 立即同步一次。
        syncAll();
        // 从根插件传入的 disposer（若外层调用 stop）走这里；child 生命周期结束时也回收。
        stop = () => {
            for (const agent of [...masks.keys()])
                lift(agent);
            for (const off of offs) {
                try {
                    off();
                }
                catch {
                    /* listener 已随上下文失效 */
                }
            }
            offs.length = 0;
        };
        if (typeof child.effect === 'function') {
            child.effect(() => () => {
                stop();
            });
        }
        log(`host tool mask 已启用：WSL 主机会话隐藏本地限定工具（handles=${registrations.map((r) => r.handle).join(', ')}）`);
    });
    return () => {
        if (disposed)
            return;
        disposed = true;
        try {
            stop();
        }
        catch {
            /* stop 内部逐个记录失败 */
        }
    };
}
