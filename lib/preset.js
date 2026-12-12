/**
 * dsh-remote-wsl / preset —— 注册 **WSL 执行世界** 的 agent preset（`wsl`）。
 *
 * ## 为什么需要 preset（而不是直接改宿主 `ctx.fs`）
 * `fs` 是单例服务：cordis 不允许第二个 `provide` 抢名字，宿主平面上的 `fs-sandbox` 也无法从
 * 插件侧替换。官方给的路子是 **agent preset 的 isolate realm**：
 *
 *   - id: wsl-world
 *     name: cordis:group
 *     group: true
 *     isolate: { fs: true }
 *     config: [ fs-wsl（本插件的 provider）, tool-fs ]
 *
 * `agentPresets.register({id, name, description, plugins})` 在运行时注册这样一份声明（见
 * `@deepseek-ai/dsh-agent-preset-registry` 的 register），本文件就是这么做的。
 *
 * ## 与标准 preset 的关系（诚实记录代价）
 * 子插件列表是**标准 preset 的静态拷贝**（`@deepseek-ai/dsh-web-app/presets/standard.patch.yml`
 * **0.3.0-alpha.1** 的形状，2026-12-12 对齐），只做了两处替换：去掉 `tool-fs` / `tool-fs-search`，换成
 * `wsl-world` 组里的 `fs-wsl` + `tool-fs`。代价：上游给标准 preset 增删行时，这份拷贝不会自动跟随
 * —— 这个漂移在 0.2.2 与 0.3.0-alpha.1 两次都真实发生过（`scripts/check-preset-parity.ts` 是为此加的
 * 反向断言：对读宿主里真实存在的 standard.patch.yml，差一行就红）。`tool-fs-search` 暂不挂：它 spawn
 * Windows ripgrep，Linux 路径在它眼里不成立；WSL 内搜索由 `search-wsl` 走守护。
 *
 * DSH 0.2.2 的两处结构变化已跟上：`list_agents` 从 `dsh-tool-subagent-control/list-agents` 子路径并入
 * 主包（子路径不复存在，保留会让整份 preset 报 "never started" ⇒ broken）；`dsh-tool-subagent` 的
 * 子模型选择开关由 `modelSelectionSettings` 改名为 `modelSelection` + `modelDiscovery`。
 *
 * 0.3.0-alpha.1 的三处变化（2026-12-12）：
 *   · `tool-fs` 的 `applyPatch` 默认值改成**跟随 `edit`**（`applyPatch ?? edit`），standard 不再显式写；
 *     旧拷贝写死 `false` ⇒ WSL preset 比标准模式**少** apply_patch。现在跟着上游走（不写这一行），
 *     WSL fs provider 已实现 `patchText`/`deleteFile`/`moveFile`（守护协议 v4），能力对得上。
 *   · `skill-filesystem` 在 standard 里显式给 `customSkillDirs`（内置 `dsh-doc` / `dsh-upgrade-plugin`）；
 *     见 `bundledSkillDirs()` 的注册期解析。
 *   · `tool-subagent-control` 在 standard 里写 `interrupt: false`（默认 true ⇒ 不写会**多**出
 *     `interrupt_agent` 工具）；`tool-cordis` / `tool-document` 也补上，否则 WSL 会话拿不到
 *     `cordis_inspect` 与 `document_*`。
 *
 * @module dsh-remote-wsl/preset
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from './config.js';
import { desktopRuntimeCandidates, pickDesktopVersion } from './version.js';
import { registerWslVariants } from './variant-register.js';
import { parseEntryList, presetDrift, presetDriftSevere, presetDriftSummary } from './preset-parity.js';
export const name = 'dsh-remote-wsl-preset';
export const inject = [];
/**
 * `wsl` preset 的**唯一权威 id**（2026-10-29 Standards review：之前 `'wsl'` 字面量散在 preset/explorer/
 * client 三处）。宿主侧消费者（`explorer.newSession` 的 `agentPreset`）从这里 import；client 半是手写
 * 独立 bundle、拿不到 TS 模块，只能保留字面量并由 `test/explorer-new-session.test.ts` 锁住一致性。
 */
export const WSL_PRESET_ID = 'wsl';
/**
 * 0.3.0-alpha.1 的 standard 用一条 `!!js` 表达式给 `skill-filesystem` 指内置技能目录：
 *
 *   createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json') → dirname → 'skills'
 *
 * 运行期注册的 preset 拿不到 yml 的 `baseUrl`（那是 loader 给的），所以这里用同一个思路自己解：
 * 从本模块可解析的位置找包，再取同目录的 `skills/`（内含 `dsh-doc` / `dsh-upgrade-plugin`）。
 *
 * 解析不到就返回 `null`，**不写这一行配置**（少两个内置技能是可解释的降级），绝不去猜一个路径：
 * 写错的目录会被 skill-filesystem 静默扫空，而"没有技能"和"技能目录指错"在界面上长得一模一样。
 * @returns 内置技能目录（绝对路径），解析不到时为 null
 */
export function bundledSkillDirs() {
    // 锚点顺序 = 从"最像宿主自己的"到"最像设备约定"：
    //   ① 本模块（link: 安装时是工作树；npm 安装时是 profile 的 node_modules）
    //   ② 宿主进程的 cwd（桌面宿主从 app 目录起 ⇒ 能解到 **app.asar 内**的 @deepseek-ai/dsh-agent-preset）
    //   ③ 宿主可执行文件所在目录
    // 为什么还需要 ②：实测（本机 0.3.0-alpha.1）只靠 ① 解析不到 —— 宿主的 dsh 包在 app.asar 里，
    // 只有 cwd/execPath 那条链能解到它。所以不能为了"更保守"把 ② 删掉：那会直接把两个内置技能弄丢。
    //
    // 但 ② 有它自己的风险（在别的项目目录里跑时会解到**别处**的同名包）⇒ 用**版本身份**把它堵住：
    // 解析到的 `@deepseek-ai/dsh-agent-preset` 版本必须等于宿主 dsh 版本，否则视为"不是这台宿主的副本"，
    // 换下一个锚点。宁可退化成"不写这一行"，也不把一份与当前宿主无关的 skills/ 指给模型。
    const anchors = [
        import.meta.url,
        // 宿主安装布局（不依赖 cwd）：`<install>/resources/app.asar/dsh/node_modules/...`。
        // 桌面宿主的 execPath 就是 `<install>\DeepSeek Harness.exe`。asar 内的路径**只有宿主（Electron）
        // 的 fs 补丁能解析** —— 这也解释了为什么用普通 node 跑同样的 resolve 会 MISS。
        path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'noop.js'),
        path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'noop.js'),
        // 最后才是 cwd：它是**曾经唯一能解到**的那条（实测 0.12.4 之前靠它），但太依赖"宿主从哪起"。
        path.join(process.cwd(), 'noop.js'),
    ];
    return pickBundledSkillDir({
        anchors,
        hostVersion: hostDshVersion(),
        resolvePkg: (anchor) => {
            try {
                return createRequire(anchor).resolve('@deepseek-ai/dsh-agent-preset/package.json');
            }
            catch {
                return null;
            }
        },
        isDir: (dir) => {
            try {
                return fs.statSync(dir).isDirectory();
            }
            catch {
                return false;
            }
        },
        readVersion: (pkgPath) => {
            try {
                return JSON.parse(fs.readFileSync(pkgPath, 'utf8'))?.version ?? null;
            }
            catch {
                return null;
            }
        },
    });
}
/**
 * `bundledSkillDirs()` 的判据（纯逻辑，注入 IO 以便单测）：
 * 逐个锚点解析 → 目录必须存在 → 解析到的包版本必须等于宿主版本（宿主版本未知时**放行**，
 * 因为"读不到宿主版本"不该连技能也一起丢掉）。
 * @returns `[skillsDir]`，或 null（解析不到/身份不符）
 */
export function pickBundledSkillDir({ anchors = [], hostVersion = null, resolvePkg, isDir, readVersion } = {}) {
    for (const anchor of anchors) {
        const pkg = resolvePkg(anchor);
        if (!pkg)
            continue;
        const dir = path.join(path.dirname(pkg), 'skills');
        if (!isDir(dir))
            continue;
        const got = readVersion(pkg);
        if (hostVersion && got && got !== hostVersion)
            continue; // 别处的副本：不是这台宿主的
        return [dir];
    }
    return null;
}
/**
 * 宿主 dsh 版本（`resources/runtime/primary-runtime/runtime.json` 的 `desktopVersion`）；读不到 ⇒ null。
 * 复用 `version.ts` 的候选链（与 `wsl_status` 报的版本是同一来源），不另造一条真相。
 */
function hostDshVersion() {
    try {
        const candidates = desktopRuntimeCandidates({
            env: process.env,
            execPath: process.execPath,
            existsSync: fs.existsSync,
        });
        return pickDesktopVersion({ candidates, readFileSync: fs.readFileSync }).version;
    }
    catch {
        return null;
    }
}
// 2026-10-24：preset 行名必须用**包内子路径**，不能用绝对文件路径。
// 实测（隔离实例 `/api/agentPresets/list`）：绝对路径 `D:/.../src/fs-provider.ts` 在 preset 的
// EntryTree 里 import 失败，两行都显示 "never started" ⇒ preset 标记 broken、UI 下拉里看不到。
// 包内子路径由 profile 的模块解析器按 node_modules 解析，和宿主平面加载 `dsh-remote-wsl` 同一条路。
const PROVIDER_PATH = 'dsh-remote-wsl/fs-provider';
const SEARCH_TOOL_PATH = 'dsh-remote-wsl/search-tool';
// 原生 shell（P0）：组内 `ctx.shell` 换成 WSL 执行器，`tool-bash` 因此在 win32 也可用（见 shell-provider.ts）。
const SHELL_PROVIDER_PATH = 'dsh-remote-wsl/shell-provider';
/**
 * 造 `wsl` preset 的子插件列表（标准 preset 的静态拷贝 + WSL 世界组）。
 * @param cfg - 插件的 distro/daemonPort 等配置
 * @returns `agentPresets.register()` 用的 plugins 数组
 */
export function buildWslPresetPlugins(cfg, opts = {}) {
    const wslCfg = normalizeConfig(cfg);
    const skillDirs = opts.skillDirs === undefined ? bundledSkillDirs() : opts.skillDirs;
    return [
        {
            id: 'persona',
            name: '@deepseek-ai/dsh-persona',
            config: { prefix: 'You are a coding agent powered by the {{model}} model.' },
        },
        { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
        { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
        {
            // WSL 执行世界：`fs` 与 `shell` 都在这个隔离组里被换掉（组外宿主平面不受影响）。
            // 2026-10-29（P0）：`tool-bash` 从宿主平面挪进来 —— 它注入的 `shell` 必须是组内的 WSL 执行器；
            // `tool-pwsh` 不再挂（它同样走 `ctx.shell`，在 WSL 世界里会变成"叫 PowerShell 却跑 bash"的谎话）。
            id: 'wsl-world',
            name: 'cordis:group',
            group: true,
            isolate: { fs: true, shell: true },
            config: [
                {
                    id: 'fs-wsl',
                    name: PROVIDER_PATH,
                    // 换角度评审第 3 条：**全量转发**（旧实现只转 4 个键 ⇒ readTextMaxBytes 等配置到不了子插件）。
                    config: { ...wslCfg },
                },
                // 0.3.0-alpha.1：`applyPatch` 的默认值改成跟随 `edit`，standard 不再显式写 ⇒ 这里也不写。
                // （旧拷贝写死 false 会让 WSL preset 比标准模式少一个 apply_patch；provider 的 patchText 已可用。）
                { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
                // WSL 内搜索：grep/glob 由 daemon 在发行版里执行（Windows ripgrep 对 Linux 路径不成立）。
                {
                    id: 'search-wsl',
                    name: SEARCH_TOOL_PATH,
                    // 换角度评审第 3 条：**全量转发**（旧实现只转 4 个键 ⇒ readTextMaxBytes 等配置到不了子插件）。
                    config: { ...wslCfg },
                },
                // 原生 bash：执行发生在 WSL 里（每条命令一次 wsl.exe；进程组回收见 shell-provider.ts 文件头）。
                {
                    id: 'shell-wsl',
                    name: SHELL_PROVIDER_PATH,
                    config: { ...wslCfg },
                },
                { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' },
                // 2026-10-30 吸收 dsh-ssh-ops：WSL preset 内的 bash 危险命令也要宿主审批。
                // 只在 WSL 组内挂载，标准 preset 的本地 bash 不受影响。
                {
                    id: 'wsl-command-policy',
                    name: 'dsh-remote-wsl/command-policy',
                    config: { toolNames: ['bash'], commandPolicy: wslCfg.commandPolicy },
                },
            ],
        },
        // 注意：官方右侧栏 Terminal 不用 `terminals` 注册表，而是用会话的 `subprocess`
        // （`dsh-api-terminal-controller` → `agent.ctx.get("subprocess").spawnTerminal(...)`）。
        // preset 里的 isolate provider 覆盖不到 controller 读的宿主服务；真正的 WSL 终端由
        // 根插件 `src/subprocess-bridge.ts` 包装宿主 spawnTerminal（按 UNC cwd 分派）实现。
        { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
        { id: 'tool-schedule', name: '@deepseek-ai/dsh-tool-schedule' },
        // 0.3.0-alpha.1 的 standard 显式指内置技能目录（`dsh-doc` / `dsh-upgrade-plugin`）；
        // 解析不到时退回"不写 config"，并让 `wsl_status` 的 preset 行把原因说出来（见 presetState）。
        skillDirs
            ? { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem', config: { customSkillDirs: skillDirs } }
            : { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
        { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
        { id: 'command-goal', name: '@deepseek-ai/dsh-command-goal' },
        { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
        {
            id: 'planning',
            name: 'cordis:group',
            group: true,
            isolate: { planMode: true },
            config: [
                {
                    id: 'plan-mode',
                    name: '@deepseek-ai/dsh-plan-mode',
                    config: {
                        // 与 0.2.2-rc.1 的 standard.patch.yml 逐字一致（plan-mode 在 0.2.2 会校验 section 非空）。
                        section: [
                            'You are in plan mode. Stay in plan mode until the user approves your plan through exit_plan_mode or switches the session mode. Imperative language to implement changes means plan the implementation, not execute it. A user\'s conversational agreement — including an answer confirming something you asked — approves nothing and does not end plan mode; fold the confirmed decision into the plan and submit it through exit_plan_mode.',
                            'Explore first. Use non-mutating reads, searches, static analysis, and checks to ground the plan in the actual repository. Do not edit or write files, change configuration, run formatters or code generation that rewrites tracked files, commit, or otherwise carry out the plan. Prefer existing functions and patterns over new machinery.',
                            'The tool catalog stays the same across modes for request-cache stability. These plan-mode rules override any later tool description or guidance that suggests using mutation tools; those tools remain listed to keep the tool catalog unchanged. Do not use todo_write to track this planning phase: it tracks implementation after an approved plan, while the plan itself belongs in exit_plan_mode.',
                            'Resolve discoverable facts by inspection. Use ask_user_question only for user-owned choices or material ambiguity that inspection cannot answer. Do not ask the user where code lives or how current behavior works when you can find out.',
                            'Make the plan decision-complete: state the goal and success criteria; group implementation changes by subsystem; identify public API, schema, and data-flow changes; cover edge cases, failure modes, tests, acceptance criteria, and explicit assumptions. Keep it concise enough to review but detailed enough that another engineer can implement it without making design decisions.',
                            'When ready, call exit_plan_mode with the complete plan markdown, starting with a # title. Make exit_plan_mode the only and final tool call in that assistant response: it presents the plan for approval, and implementation begins only in a later step after approval. Do not paste the final plan as a plain reply or ask "should I proceed?" through prose or ask_user_question. If review rejects it, incorporate the feedback and present again. If the review channel is unavailable or aborted, stay in plan mode and ask the user to switch modes manually; do not proceed with implementation.',
                        ].join('\n\n'),
                    },
                },
            ],
        },
        {
            id: 'compaction',
            name: 'cordis:group',
            group: true,
            isolate: { compaction: true, toolResultPruner: true },
            config: [
                { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
                { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
                {
                    id: 'tool-result-pruner',
                    name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
                    config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
                },
            ],
        },
        {
            id: 'delegation',
            name: 'cordis:group',
            group: true,
            isolate: { workflowEngine: true },
            config: [
                // 0.2.2：list_agents 已并入 dsh-tool-subagent-control 主包，`/list-agents` 子路径被删除。
                // 0.3.0-alpha.1：`interrupt` 默认 true（注册 `interrupt_agent`），standard 显式关掉 ⇒ 跟随，
                // 否则 WSL 会话比标准模式**多**一个工具（工具目录不一致 = 模型看到的世界不一致）。
                { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control', config: { interrupt: false } },
                // 0.2.2：`modelSelectionSettings` → `modelSelection` + `modelDiscovery`（前者已不被识别）。
                { id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true } },
                { id: 'tool-subagent-fork', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'fork', toolName: 'subagent_fork' } },
                { id: 'workflow-ptc', name: '@deepseek-ai/dsh-workflow-ptc', config: { provider: 'spawn' } },
                { id: 'tool-workflow', name: '@deepseek-ai/dsh-tool-workflow' },
            ],
        },
        { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
        { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
        { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, searchTimeoutMs: 60000 } },
        // 0.3.0-alpha.1 新增/缺行的补齐：cordis_inspect 与 document_*。
        // 两者都在**宿主进程**里跑（tool-document 走 subprocess，本组的 isolate 只有 fs/shell），
        // 所以在 WSL 世界里与在标准模式里是同一条执行路径。
        { id: 'tool-cordis', name: '@deepseek-ai/dsh-tool-cordis' },
        { id: 'present', name: '@deepseek-ai/dsh-tool-present' },
        { id: 'tool-document', name: '@deepseek-ai/dsh-tool-document' },
        // standard 写的是 `disabled: !!js "!ctx.get('profileContext')"`；运行期注册把等价表达式交给
        // 宿主 loader 求值（与 variant-register 搬 `!!js` 行是同一条路）。服务不存在时结果为 true
        // ⇒ 与旧行为（写死 disabled）一致，不会因为这一行让 preset 变 broken。
        {
            id: 'tool-plugin-manager',
            name: '@deepseek-ai/dsh-plugin-manager/tools',
            disabled: { __jsExpr: "!ctx.get('profileContext')" },
        },
        { id: 'tool-plugin-market', name: '@deepseek-ai/dsh-plugin-market/tools', disabled: true },
    ];
}
/**
 * 注册 preset；服务不在（老版本 DSH）时**明确打一行**，不静默跳过。
 * 同时把结论追加到 `~/.dsh/remote-wsl/startup.log`：桌面 GUI 没有 stderr 日志，
 * 落文件后「运行中的 host 到底加载了哪版代码、preset 注册成没成」才能被离线验证。
 * @param ctx - cordis 上下文（注入 `agentPresets`）
 * @param rawConfig - 插件配置
 */
/**
 * 注册状态（内存态，供 `wsl_status` 这类宿主工具读取；不影响行为）。
 * `skills` = 解析到的内置技能目录（null = 解析不到，WSL preset 少 `dsh-doc` / `dsh-upgrade-plugin`）。
 */
export const presetState = {
    phase: 'idle',
    plugins: 0,
    broken: null,
    skills: null,
    drift: null,
    /** `drift` 是否到了"值得告警"的级别（缺行/包名不同）；多行/顺序只记录。 */
    driftSevere: false,
    driftChecked: false,
    /** 没自检/自检失败时的**具体原因**（不许让"没跑过"与"宿主不支持"共用一个说法）。 */
    driftReason: null,
};
/** @returns 当前 preset 注册状态快照。 */
export function presetStatus() {
    return { ...presetState };
}
/** 自检允许等多久（有界，避免诊断把状态行拖成"永远未执行"）。 */
const DRIFT_TIMEOUT_MS = 10000;
/**
 * 运行时反向断言：读回宿主 **standard preset** 的 composition，与本次注册的 plugins 比一次行集。
 *
 * 为什么放在运行时：静态拷贝的真值只存在于宿主里（`readDocument('standard')` 给的就是标准 preset
 * 当前的 entry-list）。发布前的门禁（`scripts/check-preset-parity.ts`）需要有人指路 yml；这里不需要，
 * 但它**只报告、不改行为**——自动"跟上上游"等于让 WSL preset 的形状随宿主升级静默变化，那是另一种
 * 不可预期。
 * @param presets - 宿主的 `agentPresets` 服务
 * @param plugins - 本次注册的 plugins
 * @returns `{ checked, summary, reason }`：`checked=false` 表示**没自检**（不是"一致"），
 *          `summary` 非 null 才是真漂移 —— 三者必须在日志/状态里可区分，否则"没跑"会被读成"通过"。
 */
async function checkStandardDrift(presets, plugins) {
    if (typeof presets?.readDocument !== 'function') {
        return { checked: false, summary: null, severe: false, reason: '宿主不提供 agentPresets.readDocument' };
    }
    // 有界等待：readDocument 挂住时不能让"自检"永远停在未执行 —— 那样状态行看起来像"宿主不支持"，
    // 而真实原因是"它没回来"。超时也带原因下去（见 reason）。
    let timer;
    const doc = await Promise.race([
        Promise.resolve(presets.readDocument('standard')),
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`readDocument 超过 ${DRIFT_TIMEOUT_MS}ms 未返回`)), DRIFT_TIMEOUT_MS);
            if (typeof timer?.unref === 'function')
                timer.unref();
        }),
    ]).finally(() => clearTimeout(timer));
    const text = typeof doc === 'string' ? doc : doc?.content;
    if (typeof text !== 'string' || text.trim() === '') {
        return { checked: false, summary: null, severe: false, reason: 'standard 的 composition 读不到内容' };
    }
    const drift = presetDrift(await parseEntryList(text), plugins);
    return { checked: true, summary: presetDriftSummary(drift), severe: presetDriftSevere(drift), reason: null };
}
export function apply(ctx, rawConfig = {}) {
    const cfg = normalizeConfig(rawConfig);
    const skillDirs = bundledSkillDirs();
    const plugins = buildWslPresetPlugins(cfg, { skillDirs });
    presetState.phase = 'registering';
    presetState.plugins = plugins.length;
    presetState.skills = skillDirs;
    logStartup(`apply 进入（codeTag=preset-log-v2，plugins=${plugins.length}，内置技能=${skillDirs ? skillDirs.join(',') : '未解析到（跳过 customSkillDirs）'}）`);
    ctx.inject(['agentPresets'], (child) => {
        const presets = typeof child.get === 'function' ? child.get('agentPresets') : undefined;
        if (!presets || typeof presets.register !== 'function') {
            presetState.phase = 'unavailable';
            logStartup('agentPresets 服务不可用（该 DSH 版本不支持运行时注册 preset），WSL preset 未注册');
            return;
        }
        let disposed = false;
        let unregister = null;
        let disposeVariants = null;
        child.effect(() => {
            presets
                .register({
                id: WSL_PRESET_ID,
                name: 'WSL（远程执行世界）',
                description: '文件工具、grep/glob 与 bash 都在 WSL 发行版内原生执行（不经过 \\\\wsl.localhost 的 9P 共享）；终端（PTY）仍由宿主提供。',
                order: 9,
                plugins,
            })
                .then(async (un) => {
                unregister = un;
                if (disposed) {
                    void un();
                    return;
                }
                // 注册成功 ≠ 可用：mount 失败会记在 list() 的 `broken` 字段里（UI 会隐藏该 preset）。
                // 启动日志必须把这一点写出来，否则"已注册"会掩盖"点不到"。
                let broken;
                try {
                    const rows = typeof presets.list === 'function' ? await presets.list() : [];
                    broken = Array.isArray(rows) ? rows.find((row) => row && row.id === 'wsl')?.broken : undefined;
                }
                catch {
                    broken = undefined;
                }
                logStartup(broken
                    ? 'WSL preset 注册但有 broken（id=wsl，plugins=' + plugins.length + '）：' + String(broken).replace(/\n/g, ' | ')
                    : 'WSL preset 已注册（id=wsl，plugins=' + plugins.length + '）');
                presetState.phase = 'registered';
                presetState.broken = broken ?? null;
                // 运行时反向断言：宿主能读回标准 preset 的 composition 时，逐行比一次漂移。
                // 只写日志/状态、**不改行为**（改行为要发布一个新版本）：门禁在
                // `scripts/check-preset-parity.ts`（发布前跑，能红）。这里保证"漂移在用户那里可见"，
                // 而不是等用户发现"WSL 里怎么没有 apply_patch / document_*"。
                void checkStandardDrift(presets, plugins)
                    .then((r) => {
                    presetState.driftChecked = r.checked;
                    presetState.drift = r.summary;
                    presetState.driftSevere = r.severe;
                    presetState.driftReason = r.reason;
                    // 三种结局都要各写一行：没自检 ≠ 一致，一致 ≠ 不同。只有"不同"才需要动作，但只有
                    // "写了一行"才能事后证明这条断言这一版到底跑没跑过。
                    logStartup(r.checked
                        ? r.summary
                            ? `WSL preset 与 standard 行集不同${r.severe ? '' : '（仅多行/顺序，可能来自用户自定义 standard）'}：${r.summary}`
                            : 'WSL preset 与 standard 行集一致（自检通过）'
                        : `WSL preset 漂移自检未执行：${r.reason}`);
                })
                    .catch((e) => {
                    // 自检失败**必须**和"宿主不支持"分开：否则用户看到"未执行（宿主不提供 readDocument）"，
                    // 而真实原因是它抛了/超时了 —— 那是把根因藏起来的写法。
                    presetState.driftChecked = false;
                    presetState.driftReason = `自检失败：${e?.message ?? e}`;
                    logStartup(`WSL preset 漂移自检失败（不影响注册）：${e?.message ?? e}`);
                });
                // 2026-10-30：为 roster 中健康的基础模式生成 wsl-<mode> 变体。失败只记录，不影响
                // 现有 `wsl` preset（用户仍可用标准 WSL 世界）。
                void registerWslVariants(presets, logStartup).then((result) => {
                    if (disposed) {
                        void result.dispose();
                        return;
                    }
                    disposeVariants = result.dispose;
                    if (result.registered.length)
                        logStartup(`WSL 模式变体已注册：${result.registered.join(', ')}`);
                    if (result.failures.length)
                        logStartup(`WSL 模式变体失败：${result.failures.join(' | ')}`);
                }).catch((e) => logStartup(`WSL 模式变体异常：${e?.message ?? e}`));
            })
                .catch((e) => {
                presetState.phase = 'failed';
                presetState.broken = e && e.message ? e.message : String(e);
                logStartup('WSL preset 注册失败：' + (e && e.message ? e.message : String(e)));
            });
            return () => {
                disposed = true;
                if (unregister)
                    void unregister();
                if (disposeVariants)
                    void disposeVariants();
            };
        });
    });
}
/** 追加一行启动诊断到 `~/.dsh/remote-wsl/startup.log`（stderr 在桌面 GUI 里看不到）。 */
function logStartup(line) {
    try {
        const dir = path.join(process.env.USERPROFILE ?? os.homedir(), '.dsh', 'remote-wsl');
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(path.join(dir, 'startup.log'), `${new Date().toISOString()} ${line}\n`);
    }
    catch {
        /* 日志写不进去不影响注册 */
    }
    try {
        process.stderr.write(`remote-wsl: ${line}\n`);
    }
    catch {
        /* stderr 可能已关闭 */
    }
}
