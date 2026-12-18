/**
 * dsh-remote-wsl / host-route —— 启动空白 UNC 会话自动选 WSL 执行主机。
 *
 * 旧 world-route 用 WSL agent preset 把会话切进"WSL 世界"；那条路线已移除。
 * 新架构的唯一路由面是官方 exec-host：新建空白会话的 cwd 若落在本发行版的 UNC 路径，
 * 且会话尚未记录执行主机选择，就用官方 `toolExecHosts.set()` 选本插件的 WSL 主机。
 * 之后的文件/搜索/bash 由官方工具经 exec-host 路由，不再有路径级判断或两套 provider。
 *
 * 失败只写 stderr、不抛：自动选主机是便利，不是会话成立的前提；手动选主机仍可用。
 *
 * @module dsh-remote-wsl/host-route
 */
import { normalizeConfig } from './config.js';
import { parseUnc } from './wsl-rpc.js';
import { execHostRegistrationOf } from './exec-host-wsl.js';
import { isLegacyWslPreset } from './preset-alias.js';
export const name = 'dsh-remote-wsl-host-route';
export const inject = [];
/**
 * 纯决策：该不该给这个新会话自动选 WSL 执行主机。
 *
 * @param facts.source - `agent/created` 的 source（新会话 startup；空白会话恢复与旧 wsl* 会话例外）
 * @param facts.cwd - 会话 cwd（应为 UNC 路径）
 * @param facts.hasSelection - 会话是否已经记录执行主机选择（有 ⇒ 尊重现状）
 * @param facts.sessionPreset - 会话 header 里的 preset（仅用于识别需要迁移的旧 wsl/wsl-* 会话；不阻止选主机）
 * @param facts.blank - 会话是否还没有任何 turn（重启后恢复的空白 UNC 会话也要能自动选主机）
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
/**
 * 挂上主机自动选择。
 * @param ctx - cordis 上下文（需 `inject` / `on` / `get`）
 * @param rawConfig - 插件 config（`autoHost: false` 可关）
 */
export function apply(ctx, rawConfig = {}) {
    const config = normalizeConfig(rawConfig);
    if (config.autoHost === false)
        return;
    const registration = execHostRegistrationOf(config);
    if (!registration)
        return;
    if (typeof ctx?.inject !== 'function')
        return;
    ctx.inject(['toolExecHosts', 'agents'], (child) => {
        const get = (key) => (typeof child?.get === 'function' ? child.get(key) : undefined);
        child.on('agent/created', async (payload) => {
            try {
                const agent = payload?.agent;
                const service = get('toolExecHosts');
                if (!agent || !service || typeof service.set !== 'function')
                    return;
                const session = agent.session;
                if (!session)
                    return;
                const header = session.header;
                if (!header)
                    return;
                const source = String(payload?.source ?? '');
                const preset = header.agentPreset == null ? null : String(header.agentPreset);
                const legacy = isLegacyWslPreset(preset);
                let blank = false;
                try {
                    const boundary = get('agents')?.turnBoundaryOf?.(session);
                    blank = boundary != null && boundary.openTurnStartSeq === null && boundary.lastTurn === 0;
                }
                catch {
                    blank = false;
                }
                if (source !== 'startup' && !legacy && !blank)
                    return;
                // 便宜的短路：不是本发行版 UNC、已选过主机/预设 ⇒ 不去问主机列表。
                if (typeof service.selectionOf === 'function' && service.selectionOf(session) !== undefined)
                    return;
                const unc = parseUnc(String(header.cwd ?? ''));
                if (unc === null || unc.distro.toLowerCase() !== String(config.distro).toLowerCase())
                    return;
                let registeredHosts = [];
                try {
                    const hosts = typeof service.hosts === 'function' ? service.hosts() : [];
                    registeredHosts = (Array.isArray(hosts) ? hosts : [])
                        .filter((h) => h && h.local !== true && typeof h.handle === 'string')
                        .map((h) => h.handle);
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
                        process.stderr.write(`remote-wsl: 主机自动路由跳过（${decision.reason}）\n`);
                    }
                    return;
                }
                const committed = await service.set(session, { host: decision.handle, cwd: decision.cwd });
                process.stderr.write(`remote-wsl: 主机自动路由 ⇒ 会话 ${String(agent.id)}（cwd=${String(header.cwd)}）使用执行主机 ` +
                    `${committed?.host ?? decision.handle}，目录 ${committed?.cwd ?? decision.cwd}\n`);
            }
            catch (e) {
                process.stderr.write(`remote-wsl: 主机自动路由失败（不影响会话，可手动选主机）：${e?.message ?? String(e)}\n`);
            }
        });
    });
}
