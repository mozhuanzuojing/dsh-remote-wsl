/**
 * dsh-remote-wsl / host-route —— 启动空白 UNC 会话自动选 WSL 执行主机。
 *
 * 旧 world-route 用 WSL agent preset 把会话切进"WSL 世界"；那条路线已移除。
 * 新架构的唯一路由面是官方 exec-host：
 *   ctx.execHostPolicy.setAllowedHosts(session, [host]) 记录该会话可用的主机，
 *   await ctx.execHostPolicy.setCurrentHost(agent, host) 选中本插件的 WSL 主机。
 * 之后的文件/搜索/bash 由官方工具经 exec-host 路由，不再有路径级判断或两套 provider。
 *
 * 失败写 startup.log（桌面 GUI 可见）、不抛：自动选主机是便利，不是会话成立的前提；手动选主机仍可用。
 *
 * @module dsh-remote-wsl/host-route
 */
import { normalizeConfig } from './config.js';
import { parseUnc } from './wsl-rpc.js';
import { execHostRegistrationOf } from './exec-host-wsl.js';
import { isLegacyWslPreset } from './preset-alias.js';
import { logStartup } from './startup-log.js';
export const name = 'dsh-remote-wsl-host-route';
export const inject = [];
/**
 * 纯决策：该不该给这个新会话自动选 WSL 执行主机。
 *
 * @param facts.source - `agent/created` 的 source（新会话 startup；空白会话恢复与旧 wsl* 会话例外）
 * @param facts.cwd - 会话 cwd（应为 UNC 路径）
 * @param facts.hasSelection - 会话是否已经记录执行主机选择（有 ⇒ 尊重现状）
 * @param facts.sessionPreset - 会话 header 里的 preset（仅用于识别需要迁移的旧 wsl/wsl-* 会话；不阻止选主机）
 * @param facts.blank - 会话是否还没有任何 turn（重启后恢复的空白 UNC 会话也要能自动选）
 * @param facts.registeredHosts - 宿主当前注册的执行主机 handle 列表
 * @param facts.handle - 本插件的 WSL 执行主机 handle
 * @param facts.distro - 本插件配置的发行版
 * @returns `{route, handle?, cwd?, reason}`
 */
export function decideHostRoute(facts) {
    const source = String(facts?.source ?? '');
    const cwd = String(facts?.cwd ?? '');
    const distro = String(facts?.distro ?? '');
    const handle = String(facts?.handle ?? '');
    const sessionPreset = facts?.sessionPreset == null ? null : String(facts.sessionPreset);
    const legacyPreset = isLegacyWslPreset(sessionPreset);
    const blank = facts?.blank === true;
    const registered = Array.isArray(facts?.registeredHosts) ? facts.registeredHosts.map(String) : [];
    if (source !== 'startup' && !legacyPreset && !blank) {
        return { route: false, reason: `source=${source || '未知'}（只处理 startup、空白会话或旧 WSL preset 恢复）` };
    }
    if (!cwd)
        return { route: false, reason: '会话没有 cwd' };
    if (facts?.hasSelection === true)
        return { route: false, reason: '会话已经选择执行主机（尊重现状）' };
    // preset 与执行主机是两件事：DSH 默认会把 standard 写进 header.agentPreset。
    // 不能把它当成"用户显式选择"而阻止选主机；主机只看是否已有 selection / cwd 是否本发行版 UNC。
    const unc = parseUnc(cwd);
    if (unc === null)
        return { route: false, reason: 'cwd 不是 WSL UNC 路径' };
    if (distro && unc.distro.toLowerCase() !== distro.toLowerCase()) {
        return { route: false, reason: `cwd 属于发行版 ${unc.distro}，本插件只服务 ${distro}` };
    }
    if (!handle)
        return { route: false, reason: '未派生 WSL 执行主机 handle（execHost 关闭或发行版未配置）' };
    if (!registered.includes(handle)) {
        return { route: false, reason: `宿主没有注册执行主机 ${handle}（exec-host bundle 未启用或注册失败）` };
    }
    return { route: true, handle, cwd: unc.linuxPath, reason: `cwd 是 UNC 路径，自动选 WSL 执行主机 ${handle}` };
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
/**
 * 挂上主机自动选择。
 * @param ctx - cordis 上下文（需 `inject` / `on` / `get`）
 * @param rawConfig - 插件 config（`autoHost: false` 可关）
 */
export function apply(ctx, rawConfig = {}, options = {}) {
    const config = normalizeConfig(rawConfig);
    if (config.autoHost === false)
        return;
    const registration = execHostRegistrationOf(config);
    if (!registration)
        return;
    if (typeof ctx?.inject !== 'function')
        return;
    const log = typeof options?.log === 'function' ? options.log : (message) => logStartup(`remote-wsl: ${message}`);
    ctx.inject(['execHostPolicy', 'execHosts', 'agents'], (child) => {
        const get = (key) => serviceOf(child, key);
        child.on('agent/created', async (payload) => {
            try {
                const agent = payload?.agent;
                const policy = get('execHostPolicy');
                const registry = get('execHosts');
                if (!agent
                    || !policy
                    || typeof policy.currentHost !== 'function'
                    || typeof policy.setAllowedHosts !== 'function'
                    || typeof policy.setCurrentHost !== 'function')
                    return;
                const session = agent.session;
                if (!session)
                    return;
                const header = session.header;
                if (!header)
                    return;
                // 已经选过执行主机：尊重现状（子会话也一样）。
                const current = policy.currentHost(session);
                if (current && current.kind === 'exec-host')
                    return;
                const agentsService = get('agents');
                // 子 Agent / workflow 子会话：官方创建时 source 仍是 startup，但官方 exec-host 不会继承父会话的主机选择。
                // 这里显式读取父会话的当前主机，用同一 host/cwd 设置子会话；这覆盖父会话手工选 WSL、
                // 而 header.cwd 仍是 Windows 本地路径的情况。父会话未选执行主机或选了别的 host 时不接管，
                // 继续走下面的 UNC 自动选主机。
                let inherited = null;
                let parentChoseOtherHost = false;
                if (String(header.origin ?? '') === 'subagent' &&
                    typeof header.parentSession === 'string' &&
                    header.parentSession.length > 0) {
                    try {
                        let parentSession = typeof agentsService?.get === 'function' ? agentsService.get(header.parentSession)?.session : undefined;
                        if (!parentSession && typeof get('sessions')?.get === 'function')
                            parentSession = get('sessions').get(header.parentSession);
                        let parentHost = parentSession ? policy.currentHost(parentSession) : undefined;
                        if (!parentHost || parentHost.kind !== 'exec-host') {
                            // 父会话不在活表（例如重启后恢复的 workflow/subagent）：从持久化 header 的投影缓存
                            // 读取 workingDirectoryHost；没有缓存/没有选择时保持现状，不猜。
                            try {
                                const persistence = get('sessionPersistence');
                                const projections = get('sessionProjections');
                                if (persistence && typeof persistence.stat === 'function' && projections && typeof projections.getProjectionsFromCache === 'function') {
                                    const stored = await persistence.stat(header.parentSession);
                                    const cache = stored?.header ? projections.getProjectionsFromCache(stored.header, ['workingDirectoryHost', 'workingDirectory']) : undefined;
                                    const hostState = cache?.values?.workingDirectoryHost;
                                    if (hostState && typeof hostState.id === 'string' && typeof hostState.cwd === 'string') {
                                        parentHost = { kind: 'exec-host', id: hostState.id, cwd: hostState.cwd };
                                    }
                                }
                            }
                            catch (e) {
                                log(`子会话读取持久化父会话主机选择失败：${e?.message ?? String(e)}`);
                            }
                        }
                        if (parentHost && parentHost.kind === 'exec-host') {
                            if (parentHost.id === registration.handle)
                                inherited = { id: parentHost.id, cwd: parentHost.cwd };
                            else
                                parentChoseOtherHost = true;
                        }
                    }
                    catch (e) {
                        log(`子会话读取父会话主机选择失败（继续尝试 UNC 自动选主机）：${e?.message ?? String(e)}`);
                    }
                }
                if (inherited) {
                    const target = { kind: 'exec-host', id: inherited.id, cwd: inherited.cwd };
                    try {
                        policy.setAllowedHosts(session, [target]);
                        await policy.setCurrentHost(agent, target);
                        log(`子会话继承父会话执行主机 ⇒ 会话 ${String(agent.id)} 使用 ` +
                            `${target.id}，目录 ${target.cwd}`);
                        return;
                    }
                    catch (e) {
                        try {
                            policy.setAllowedHosts(session, [{ kind: 'local' }]);
                        }
                        catch { /* 下面继续尝试 UNC 路由 */ }
                        log(`子会话继承父会话执行主机失败，回退 UNC 自动选主机：${e?.message ?? String(e)}`);
                        // 继承提交失败：继续走下面的 UNC 自动选主机，不在半路静默停止。
                    }
                }
                // 父会话明确选了别的执行主机：子会话不能又被 UNC 规则自动抢到 WSL 主机。
                if (parentChoseOtherHost)
                    return;
                const source = String(payload?.source ?? '');
                const preset = header.agentPreset == null ? null : String(header.agentPreset);
                const legacy = isLegacyWslPreset(preset);
                let blank = false;
                try {
                    const boundary = agentsService?.turnBoundaryOf?.(session);
                    blank = boundary != null && boundary.openTurnStartSeq === null && boundary.lastTurn === 0;
                }
                catch {
                    blank = false;
                }
                if (source !== 'startup' && !legacy && !blank)
                    return;
                // 便宜的短路：不是本发行版 UNC ⇒ 不去问主机列表。
                const unc = parseUnc(String(header.cwd ?? ''));
                if (unc === null || unc.distro.toLowerCase() !== String(config.distro).toLowerCase())
                    return;
                let registeredHosts = [];
                try {
                    const hosts = typeof registry?.list === 'function' ? registry.list() : [];
                    registeredHosts = (Array.isArray(hosts) ? hosts : [])
                        .map((h) => (h && h.handle != null ? String(h.handle) : ''))
                        .filter((h) => h.length > 0);
                }
                catch {
                    registeredHosts = [];
                }
                const decision = decideHostRoute({
                    source: payload?.source,
                    cwd: header.cwd,
                    hasSelection: false,
                    sessionPreset: preset,
                    blank,
                    registeredHosts,
                    handle: registration.handle,
                    distro: config.distro,
                });
                if (!decision.route) {
                    if (registeredHosts.length === 0 || !registeredHosts.includes(registration.handle)) {
                        log(`主机自动路由跳过（${decision.reason}）`);
                    }
                    return;
                }
                const target = { kind: 'exec-host', id: decision.handle, cwd: decision.cwd };
                try {
                    policy.setAllowedHosts(session, [target]);
                    await policy.setCurrentHost(agent, target);
                }
                catch (e) {
                    try {
                        policy.setAllowedHosts(session, [{ kind: 'local' }]);
                    }
                    catch { /* 保持原始异常 */ }
                    throw e;
                }
                log(`主机自动路由 ⇒ 会话 ${String(agent.id)}（cwd=${String(header.cwd)}）使用执行主机 ` +
                    `${target.id}，目录 ${target.cwd}`);
            }
            catch (e) {
                log(`主机自动路由失败（不影响会话，可手动选主机）：${e?.message ?? String(e)}`);
            }
        });
    });
}
