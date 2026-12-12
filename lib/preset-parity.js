/**
 * dsh-remote-wsl / preset-parity —— `wsl` preset 与宿主 standard preset 的**漂移判据**（纯函数）。
 *
 * 为什么单独一个模块：这条判据有两个消费者，它们必须用**同一张表**，否则"门禁说没事、运行时说有事"
 * 本身就成了新的真相分裂：
 *   1. `scripts/check-preset-parity.ts` —— 发布前对读宿主里真实的 `standard.patch.yml`（逐行 + 逐 config 键）；
 *   2. `src/preset.ts` 的注册期自检 —— 宿主有 `agentPresets.readDocument('standard')` 时读回标准
 *      preset 的 composition，比一次行集，把漂移写进 `startup.log` / `wsl_status`。
 *
 * 为什么需要它：`wsl` preset 是上游标准 preset 的**静态拷贝**，而静态拷贝在 0.2.2 与 0.3.0-alpha.1
 * 两次升级里都真实漂移过（少 `apply_patch` / 少 `tool-cordis` / 多 `interrupt_agent`）。漂移的表现是
 * "WSL 会话里静静少了几个工具"——没有报错，单测也照样绿。
 */
/** 被搬进 `wsl-world` 组、或按平台语义替换的行：不参与顶层顺序比较。 */
export const MOVED_INTO_GROUP = new Set(['tool-bash', 'tool-pwsh', 'tool-fs', 'tool-fs-search']);
/** WSL 执行世界自己的行（standard 里不存在，不算漂移）。 */
export const WSL_GROUP_ID = 'wsl-world';
export const WSL_ONLY = new Set([WSL_GROUP_ID, 'fs-wsl', 'search-wsl', 'shell-wsl', 'wsl-command-policy']);
/** 声明的改名：`tool-fs-search`（Windows ripgrep）→ `search-wsl`（守护内 grep/glob）。 */
export const RENAMED = new Map([['tool-fs-search', 'search-wsl']]);
/**
 * 声明的"故意不挂"：
 *   · `tool-pwsh` —— WSL 世界里没有 PowerShell（组内 shell 是 bash）。
 * 每条都配一条更窄的断言（见 `scripts/check-preset-parity.ts`），不是整行放过。
 */
export const INTENTIONALLY_ABSENT = new Set(['tool-pwsh']);
/** 行的稳定身份：优先 `id`，退到 `name`。 */
export const rowId = (row) => (typeof row?.id === 'string' ? row.id : row?.name);
/** 顶层行 id 序列（**含组**：组的位置也决定工具目录顺序，不能因为它带 group:true 就不比）。 */
export function topLevelIds(rows) {
    return (Array.isArray(rows) ? rows : []).map(rowId);
}
/** 深度优先展开（组自身 + 组内行），顺序即声明顺序。 */
export function flattenRows(rows) {
    const out = [];
    for (const row of Array.isArray(rows) ? rows : []) {
        out.push(row);
        if (row?.group === true && Array.isArray(row.config))
            out.push(...flattenRows(row.config));
    }
    return out;
}
/**
 * 行集漂移判据。
 * @param standardRows - 宿主 standard preset 的 plugins 数组
 * @param wslRows - `wsl` preset 的 plugins 数组
 * @returns `missing`（standard 有、wsl 没有）、`extra`（wsl 多出且不在白名单）、
 *          `orderMismatch`（顶层顺序不同）、以及参与比较的两条 id 序列
 */
export function presetDrift(standardRows, wslRows) {
    const standardFlat = flattenRows(standardRows);
    const wslFlat = flattenRows(wslRows);
    const wslById = new Map(wslFlat.map((row) => [rowId(row), row]));
    const missing = [];
    /**
     * **包名/子路径**不一致（id 相同）。
     *
     * 为什么必须比 name：0.2.2 那次真实漂移就是 `@deepseek-ai/dsh-tool-subagent-control/list-agents`
     * 子路径被并回主包 —— **id 没变、只有 name 变**。只比 id 的判据对那类漂移是瞎的：门禁会全绿，
     * 而 WSL 会话里少一个工具。判据必须能抓住它自己引用的那次事故，否则这份门禁只是自证清白。
     */
    const renamed = [];
    for (const row of standardFlat) {
        const id = rowId(row);
        if (INTENTIONALLY_ABSENT.has(id))
            continue;
        const want = RENAMED.get(id) ?? id;
        const hit = wslById.get(want);
        if (hit === undefined) {
            missing.push(id === want ? id : `${id}⇒${want}`);
            continue;
        }
        // 声明改名的行（tool-fs-search⇒search-wsl）包名本来就该不同：不比。
        if (id === want && typeof row.name === 'string' && typeof hit.name === 'string' && row.name !== hit.name) {
            renamed.push(`${id}（standard=${row.name} wsl=${hit.name}）`);
        }
    }
    const standardIds = new Set(standardFlat.map(rowId));
    const extra = [...wslById.keys()].filter((id) => !standardIds.has(id) && !WSL_ONLY.has(id));
    const standardTop = topLevelIds(standardRows).filter((id) => !MOVED_INTO_GROUP.has(id));
    const wslTop = topLevelIds(wslRows).filter((id) => id !== WSL_GROUP_ID);
    const orderMismatch = JSON.stringify(standardTop) !== JSON.stringify(wslTop);
    return { missing, renamed, extra, orderMismatch, standardTop, wslTop };
}
/**
 * 是否"值得告警"（而不只是记录）：缺行 / 包名不同 = 标准模式有的能力 WSL 世界没有（或指错了包）。
 * 多行 / 顺序不同只记录 —— 用户能用 Web 编辑器自定义 standard（覆盖 `config.plugins`），
 * 把"他改过什么"当成"插件坏了"是另一种误报。
 */
export function presetDriftSevere(drift) {
    return drift.missing.length > 0 || drift.renamed.length > 0;
}
/** `presetDrift()` 的一句话结论；无漂移时返回 null。 */
export function presetDriftSummary(drift) {
    const parts = [];
    if (drift.missing.length)
        parts.push(`缺行 ${drift.missing.join(',')}`);
    if (drift.renamed.length)
        parts.push(`包名不同 ${drift.renamed.join('；')}`);
    if (drift.extra.length)
        parts.push(`多行 ${drift.extra.join(',')}`);
    if (drift.orderMismatch)
        parts.push(`顶层顺序不同（standard=${drift.standardTop.join('>')} wsl=${drift.wslTop.join('>')}）`);
    return parts.length ? parts.join('；') : null;
}
/**
 * 解析 DSH 的 entry-list YAML 方言（含 `!!js` 标签）成 plugin rows。
 *
 * 与 `variant-register.parseVariantComposition()` 同一方言、同一 schema（JSON_SCHEMA + `!!js` 类型）：
 * `!!js` 一律保留为 `{ __jsExpr }` 交给宿主 loader 求值，这里**不求值**（求值需要宿主 realm）。
 * js-yaml 惰性引入：可选依赖缺失只让自检降级，不影响 preset 注册。
 * @param text - 一段 entry-list YAML
 * @returns plugin rows
 */
export async function parseEntryList(text) {
    const ns = await import('js-yaml');
    const load = ns.load ?? ns.default?.load;
    const Type = ns.Type ?? ns.default?.Type;
    const JsonSchema = ns.JSON_SCHEMA ?? ns.default?.JSON_SCHEMA;
    if (typeof load !== 'function' || typeof Type !== 'function' || typeof JsonSchema?.extend !== 'function') {
        throw new Error('js-yaml: entry-list schema API is unavailable');
    }
    const jsExpr = new Type('tag:yaml.org,2002:js', {
        kind: 'scalar',
        resolve: (data) => typeof data === 'string',
        construct: (data) => ({ __jsExpr: data }),
    });
    const rows = load(text, { schema: JsonSchema.extend(jsExpr) });
    if (!Array.isArray(rows))
        throw new Error('composition did not parse as an entry list');
    return rows;
}
