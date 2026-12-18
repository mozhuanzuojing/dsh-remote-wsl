/**
 * dsh-remote-wsl / preset-alias —— 旧 WSL preset id 的兼容别名（不是第二套执行世界）。
 *
 * 0.15 删除了 wsl / wsl-<mode> preset。历史会话的 header 里仍可能记录着这些 agentPreset id；
 * DSH 恢复会话时会按记录的 id 解析 preset，找不到就 agent-preset/not-found。
 * 这里为每个健康的基础 preset 注册一个同名别名：
 *   · wsl            ← standard 的组合
 *   · wsl-<baseId>   ← <baseId> 的组合
 * 别名的 plugins 与基础 preset **完全相同**（不替换 fs/shell/search、不挂 command-policy），
 * 只用于让旧会话能恢复；执行位置仍由 session 的 exec-host 选择决定，host-route 会在恢复时
 * 为这些旧会话自动选 WSL 执行主机。不是旧路线复活。
 *
 * @module dsh-remote-wsl/preset-alias
 */
import { logStartup } from './startup-log.js';
export const name = 'dsh-remote-wsl-preset-alias';
export const inject = [];
/** 是否为旧路线记录过的 WSL preset id（wsl / wsl-<mode>）。 */
export function isLegacyWslPreset(id) {
    const v = String(id ?? '');
    return v === 'wsl' || v.startsWith('wsl-');
}
/** 读取一个基础 preset 的 YAML 组合（与旧 variant 注册同一读取 API）。 */
async function readComposition(presets, row) {
    if (typeof presets.readDocument === 'function') {
        const doc = await presets.readDocument(row.id);
        return { content: doc.content, name: doc.name };
    }
    if (typeof presets.read === 'function')
        return { content: await presets.read(row.id), name: row.name };
    throw new Error('agentPresets: neither readDocument() nor read() is available');
}
/** 解析 entry-list YAML（含 !!js 表达式）为 agentPresets.register 需要的 plugins 数组。 */
export async function parseComposition(content) {
    const ns = await import('js-yaml');
    const load = ns.load ?? ns.default?.load;
    const Type = ns.Type ?? ns.default?.Type;
    const JsonSchema = ns.JSON_SCHEMA ?? ns.default?.JSON_SCHEMA;
    if (typeof load !== 'function' || typeof Type !== 'function' || !JsonSchema || typeof JsonSchema.extend !== 'function') {
        throw new Error('js-yaml: required entry-list schema API is unavailable');
    }
    const jsExpr = new Type('tag:yaml.org,2002:js', {
        kind: 'scalar',
        resolve: (data) => typeof data === 'string',
        construct: (data) => ({ __jsExpr: data }),
    });
    const rows = load(content, { schema: JsonSchema.extend(jsExpr) });
    if (!Array.isArray(rows))
        throw new Error('preset composition did not parse as an entry list');
    return rows;
}
/**
 * 为旧 wsl / wsl-<mode> 会话注册与基础 preset 同构的兼容别名。
 * @param presets - 宿主 `agentPresets` 服务
 * @param log - 可选日志
 * @returns `{registered, skipped, failures, dispose}`
 */
export async function registerLegacyAliases(presets, log = () => { }) {
    const registered = [];
    const skipped = [];
    const failures = [];
    const disposers = [];
    if (!presets || typeof presets.list !== 'function' || typeof presets.register !== 'function') {
        return { registered, skipped, failures: ['agentPresets.register/list unavailable'], dispose: async () => { } };
    }
    let rows;
    try {
        rows = await presets.list();
    }
    catch (e) {
        return { registered, skipped, failures: [`agentPresets.list failed: ${e?.message ?? e}`], dispose: async () => { } };
    }
    const existing = new Set((Array.isArray(rows) ? rows : []).map((row) => row && row.id).filter(Boolean));
    const roster = (Array.isArray(rows) ? rows : []).filter((row) => row && typeof row.id === 'string' && !isLegacyWslPreset(row.id) && !row.broken);
    const byId = new Map(roster.map((row) => [row.id, row]));
    const targets = [];
    if (byId.has('standard'))
        targets.push({ aliasId: 'wsl', baseId: 'standard' });
    for (const row of roster)
        targets.push({ aliasId: `wsl-${row.id}`, baseId: row.id });
    for (const { aliasId, baseId } of targets) {
        if (existing.has(aliasId)) {
            skipped.push(aliasId);
            continue;
        }
        try {
            const base = byId.get(baseId);
            const composition = await readComposition(presets, base);
            const plugins = await parseComposition(composition.content);
            const dispose = await presets.register({
                id: aliasId,
                name: `WSL 兼容别名 · ${composition.name ?? baseId}`,
                description: `旧会话兼容别名：与 ${baseId} 使用完全相同的标准工具（不替换 fs/shell）。执行主机请在会话主机选择器选 WSL · <distro>；不会自动在 WSL 内执行。`,
                plugins,
            });
            if (typeof dispose === 'function')
                disposers.push(dispose);
            registered.push(aliasId);
        }
        catch (e) {
            failures.push(`${aliasId}: ${e?.message ?? e}`);
            log(`旧 WSL preset 兼容别名 ${aliasId} 注册失败：${e?.message ?? e}`);
        }
    }
    return {
        registered,
        skipped,
        failures,
        dispose: async () => {
            for (const dispose of disposers.splice(0)) {
                try {
                    await dispose();
                }
                catch {
                    /* 清理失败不阻塞其余 */
                }
            }
        },
    };
}
/**
 * 挂上兼容别名注册。异步进行，不阻塞插件启动；失败只记日志（旧会话可能恢复失败）。
 * @param ctx Cordis 上下文
 * @param options `{log?, waitMs?}` 可选日志与等待基础 roster 的最长时间（默认 15s）
 */
export function apply(ctx, options = {}) {
    if (!ctx || typeof ctx.inject !== 'function')
        return;
    const log = typeof options.log === 'function' ? options.log : logStartup;
    ctx.inject(['agentPresets'], (child) => {
        const presets = typeof child?.get === 'function' ? child.get('agentPresets') : undefined;
        if (!presets)
            return;
        let disposed = false;
        const waitMs = Number.isFinite(options.waitMs) ? Math.max(0, Number(options.waitMs)) : 15000;
        const pending = (async () => {
            // 插件 apply 可能早于基础 preset（standard 等）注册；roster 为空时直接注册会得到 0 个别名。
            // 有界等待 standard 出现；超时明确记一行，而不是静默当"没有旧会话"。
            const until = Date.now() + waitMs;
            for (;;) {
                if (disposed)
                    return async () => { };
                let rows = [];
                try {
                    rows = await presets.list();
                }
                catch {
                    rows = [];
                }
                if ((Array.isArray(rows) ? rows : []).some((row) => row && row.id === 'standard'))
                    break;
                if (Date.now() >= until) {
                    log('旧 WSL preset 兼容别名跳过：agentPresets 基础 roster 未就绪（等不到 standard）');
                    return async () => { };
                }
                await new Promise((resolve) => setTimeout(resolve, 150));
            }
            const result = await registerLegacyAliases(presets, log);
            if (disposed)
                return result.dispose();
            if (result.registered.length > 0) {
                log(`旧 WSL preset 兼容别名已注册（只做历史会话恢复；标准工具 + 主机选择）：${result.registered.join(', ')}`);
            }
            if (result.failures.length > 0)
                log(`旧 WSL preset 兼容别名失败：${result.failures.join(' | ')}`);
            return result.dispose;
        })().catch((e) => {
            log(`旧 WSL preset 兼容别名异常：${e?.message ?? e}`);
            return async () => { };
        });
        if (typeof child?.effect === 'function') {
            child.effect(() => async () => {
                disposed = true;
                const dispose = await pending.catch(() => undefined);
                if (typeof dispose === 'function')
                    await dispose();
            });
        }
    });
}
