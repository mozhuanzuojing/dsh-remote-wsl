import { warmScript } from './version.js';
import { ensureDaemon, readDaemonMeta, } from './daemon-client.js';
import { isRecoverableDaemonTransport } from './daemon-protocol.js';
import { registerExplorer, withModulePrefix } from './explorer.js';
import { activeLifecycle, adoptPreviousLifecycle, createLifecycle } from './lifecycle.js';
import { resolveVersion, writePin, runWsl, sweepOwnTempFiles, shellPreamble } from './wsl-io.js';
import { createInHostPool } from './in-host-runtime.js';
import { registerTools, sweepStaleRuntimes } from './register-tools.js';
import { apply as applyHostRoute } from './host-route.js';
import { apply as applyPresetAliases } from './preset-alias.js';
import { installSubprocessBridgeFromContext } from './subprocess-bridge.js';
import { execHostRegistrationsOf, installExecHostWsl } from './exec-host-wsl.js';
import { applyOfficialBash } from './official-bash.js';
import { installHostToolMask } from './host-tool-mask.js';
import { installClientHostAware } from './client-host-aware.js';
import { installTerminalHostAware } from './terminal-host-aware.js';
import { installRemoteFileCapture } from './remote-changes.js';
import { normalizeConfig, configDetection } from './config.js';
import { cfgForDistro, cfgForDistroAsync, distroRegistrationsFor, listDistrosCached, listDistrosLive, resolveTargetDistro } from './distros.js';
/** Stable Loader identity. */
export const name = 'dsh-remote-wsl';
/** 服务依赖由 `apply` 内显式 `ctx.inject(['tools'], …)` 处理，故为空（同 dsh-shadow）。 */
export const inject = [];
// ── 插件本体 ─────────────────────────────────────────────────────────────────
/**
 * Mount the remote-WSL surface.
 * @param ctx agent-scoped services（只需 `tools`）
 * @param rawConfig 插件行的 config（未经 schema 归一，缺失键在此补默认值）
 */
export function apply(ctx, rawConfig = {}) {
    const config = normalizeConfig(rawConfig);
    // 多发行版：启动期**不做同步枚举**（不阻塞宿主启动）。先用已归一配置的默认发行版立即注册；
    // 其余发行版在后台异步枚举后追加进同一个 registrations 数组（各消费方读同一引用）并补注册执行主机。
    const registrations = execHostRegistrationsOf(config, []).map((reg) => ({
        ...reg,
        resolveCfg: () => cfgForDistroAsync(config, reg.distro),
    }));
    const hadInitialRegistration = registrations.length > 0;
    // 2026-10-28（零配置）：目标（distro / wslHome）现在可以是"自动探测"的结果。探测失败时**仍然**
    // 挂载插件（`wsl_status` 要能报出全部细节），但桌面 GUI 看不见工具返回值之前，stderr 是唯一
    // 能落进启动日志的地方 —— 所以这里必须先把"探测到了什么 / 为什么没探到"写出来。
    // 读的是**本份配置自带**的结论（不是模块级"最近一次探测"）：热重载/多份配置时不会张冠李戴。
    const detection = configDetection(config);
    if (detection) {
        process.stderr.write(detection.problem
            ? `${detection.problem}\n`
            : `remote-wsl: 目标自动探测 distro=${config.distro} wslHome=${config.wslHome}（${detection.notes.join('；')}）\n`);
    }
    // 防御性判断：缺任一框架接口则整个插件无从工作（同 dsh-shadow 的前置判据）
    if (typeof ctx?.inject !== 'function' || typeof ctx?.get !== 'function') {
        throw new Error('remote-wsl: 宿主缺少 ctx.inject / ctx.get，插件无法挂载');
    }
    const webHosts = new Map(); // port -> WebHost
    const version = resolveVersion(config);
    let swept = null; // 孤儿清理只做一次（懒触发，不给宿主启动加成本）
    // 真实桌面里插件 ctx 受注入约束：直接 ctx.get('execHosts') 取不到未声明服务。
    // 用可选子注入持有官方服务引用，服务上线/重载后自动更新，不要求插件启动时全部就绪。
    const svc = {
        workspaceRegistry: { current: null },
        sessionController: { current: null },
        execHostPolicy: { current: null },
        execHosts: { current: null },
    };
    for (const name of ['workspaceRegistry', 'sessionController', 'execHostPolicy', 'execHosts']) {
        const holder = svc[name];
        try {
            ctx.inject([name], (child) => {
                let resolved = null;
                try {
                    resolved = child[name];
                }
                catch (_error) {
                    resolved = null;
                }
                if (!resolved && typeof child.get === 'function') {
                    try {
                        resolved = child.get(name);
                    }
                    catch (_error) {
                        resolved = null;
                    }
                }
                if (!resolved && typeof child.get === 'function') {
                    try {
                        resolved = child.get(name, false);
                    }
                    catch (_error) {
                        resolved = null;
                    }
                }
                holder.current = resolved || null;
                return () => { if (holder.current === resolved)
                    holder.current = null; };
            });
        }
        catch (_error) {
            holder.current = null;
        }
    }
    /** 兼容旧宿主：子注入尚未落定时仍按原路径尝试 ctx.get（取不到返回 undefined）。 */
    const hostService = (name) => {
        try {
            return typeof ctx?.get === 'function' ? ctx.get(name) : undefined;
        }
        catch (_error) {
            return undefined;
        }
    };
    /** 首次工具调用时清一次孤儿运行时；失败不影响主流程。 */
    const ensureSwept = async () => {
        if (!swept)
            swept = sweepStaleRuntimes(config).catch(() => 0);
        await swept;
    };
    /** 已发起过后台预热的版本（同一版本只发起一次）。 */
    const warmed = new Set();
    /**
     * 版本漂移时**后台**预热 WSL 侧该版本 —— fire-and-forget：不 await、不抛、失败只打一行 stderr。
     *
     * 为什么必须是 fire-and-forget：预热是"为下一次调用省冷启"的优化，代价（pnpm dlx 冷启 5-7s、
     * 依赖网络/代理）本来就不该记在**当前**这次调用上；一旦 await，优化失败还会连带把工具调用
     * 变成失败（GAP-AUDIT §7 修正 #3：drift 自动 warm **不得**阻塞）。所以：
     *  · 触发点只放在**会用到该版本**的工具里（wsl_agent / wsl_open_ui / wsl_sync_version）；
     *    `wsl_status` 声明为只读、便宜，不在这里触发（读一次状态不该偷偷下载东西）。
     *  · 同一版本只发起一次：先同步入 Set 再起异步任务 ⇒ 并发调用也不会重复起；失败也不重试
     *    （否则每次调用都要白白打一次网络）。
     *  · 结果无论成败都落一行 stderr（可观测，且不进 stdout 以免污染工具返回值）。
     */
    const warmInBackground = (v, cfg = config) => {
        if (!cfg.backgroundWarm || !v || !v.drift || !v.version)
            return;
        const warmKey = `${String(cfg.distro ?? '')}\u0000${v.version}`;
        if (warmed.has(warmKey))
            return;
        warmed.add(warmKey); // 同步占位：并发调用不会重复起
        void (async () => {
            try {
                const res = await runWsl(cfg, `${shellPreamble(cfg)}${warmScript({ cfg, version: v.version })}`, {
                    timeoutMs: 300000,
                });
                // F-33（2026-10-27 第三轮）：`exit 124` 既可能是"我们超时杀了它"，也可能是命令自己的退出码；
                // 只有 `killedBy` 能区分。后台预热失败要能一眼看出是不是被墙钟上限掐掉的（那通常是网络慢，值得重试）。
                const term = res.killedBy && res.killedBy !== 'exit'
                    ? `${res.killedBy}${res.killedBySignal ? `(${res.killedBySignal})` : ''}`
                    : `exit ${res.exitCode}`;
                process.stderr.write(`remote-wsl: 后台预热 dsh@${v.version} ${res.stdout.includes('WARM-OK') ? 'ok' : `失败（${term}）`}\n`);
            }
            catch (e) {
                // 到这一步已经是"没人 await 的分支"：连异常都不能漏出去（预热失败绝不能影响工具）
                process.stderr.write(`remote-wsl: 后台预热 dsh@${v.version} 失败: ${e?.message ?? String(e)}\n`);
            }
        })();
    };
    // ── 守护形态（默认）：运行时由 **WSL 侧常驻守护**持有 ──────────────────────────
    //
    // 语义 #1：关客户端 ≠ 会话结束。会话只在三种情况结束 —— 显式 stop（wsl_daemon action=stop）、
    // 空闲超时（daemonIdleMs，到期即丢上下文）、守护或运行时死亡。所以这里**不持有** runtimes，
    // 也不在 dispose 里杀守护（语义 #4）。
    const daemonStates = new Map();
    const daemonStateFor = (cfg) => {
        const key = String(cfg?.distro ?? '');
        let state = daemonStates.get(key);
        if (!state) {
            state = { info: null, port: null, notes: [], collisions: [], lastSessionByKey: new Map() };
            daemonStates.set(key, state);
        }
        return state;
    };
    const daemonState = daemonStateFor(config);
    const logDaemon = (m) => process.stderr.write(`remote-wsl: ${m}\n`);
    /**
     * 机器可读行（F3）：四种动作（`start` / `restart` / `status` / `stop` / `stop --all`）**同一套字段**，
     * 缺项统一写 `-`。以前字段语义随动作变（`daemon=<pid>@<port>` vs `daemon=<slot>@<port>`、`version=-`），
     * 同一个 key 在不同动作里含义不同 ⇒ 脚本化会静默解析错。
     */
    const machineLine = (o = {}) => `machine: slot=${o.slot ?? '-'} pid=${o.pid ?? '-'} port=${o.port ?? '-'} version=${o.version ?? '-'}` +
        (o.extra ? ` ${o.extra}` : '');
    /**
     * 确保"Windows 侧真实可达"的守护存在（幂等：已有就复用，绝不每次调用都起一个）。
     * 就绪判据来自 daemon-client 的 hello+token —— 守护自己打印的 `listening` 不算数（缺陷 #11）。
     *
     * F-05（2026-10-27 审查）：**同进程内必须单飞**。旧实现每次工具调用都直接 `await ensureDaemon`，
     * 同一轮的两个并行调用会同时进入"没有守护 ⇒ 启动"分支、各自起一个（跨进程那侧由
     * daemon-lifecycle 的启动锁兜住）。`restart` 不走单飞：先等在飞的那次结束，再显式重启。
     */
    const ensureInFlight = new Map();
    async function ensureDaemonReady(cfg = config, { restart = false } = {}) {
        const key = String(cfg?.distro ?? '');
        const state = daemonStateFor(cfg);
        const prior = ensureInFlight.get(key);
        if (restart) {
            ensureInFlight.delete(key);
            if (prior) {
                try {
                    await prior;
                }
                catch {
                    /* 旧的那次失败与本次 restart 无关 */
                }
            }
        }
        else if (prior) {
            return prior;
        }
        const run = (async () => {
            const v = resolveVersion(cfg);
            if (!v.version) {
                throw new Error('remote-wsl: 无法确定 dsh 版本（桌面 runtime.json 不可读且未配 dshVersion）');
            }
            warmInBackground(v, cfg); // 漂移时后台预热，不阻塞本次启动
            const r = await ensureDaemon(cfg, { version: v.version, restart, log: logDaemon });
            state.notes = r.notes ?? [];
            if (state.notes.some((n) => /未通过|影子|占用|被拒|超时/.test(n)))
                state.collisions = state.notes;
            // task-22：上游 `r.error` 在组合条件下已含 `remote-wsl:`（落在句中）⇒ 用 `withModulePrefix` 守卫，
            // 不再无条件拼前缀（否则会得到两份 `remote-wsl:`）。非标记文案仍会被补上恰好一份。
            if (!r.ok)
                throw new Error(withModulePrefix(r.error));
            state.info = r.info;
            state.port = r.port;
            return r;
        })();
        ensureInFlight.set(key, run);
        try {
            return await run;
        }
        finally {
            if (ensureInFlight.get(key) === run)
                ensureInFlight.delete(key);
        }
    }
    /**
     * 传输层失败（守护不在 / 半死不活）—— 与"op 返回 ok:false"必须分开：
     * 后者运行时还活着，语义 #6 明令**不许**重启（重启 = 换 sessionId = 毁上下文）。
     *
     * F-10（2026-10-27 审查）：`timeout` **不算**传输失败。请求可能已经送达并在守护里跑（单轮上限
     * 300s、排队更久），此时"自动重发同一个 prompt"会**重复执行**同一个有副作用的操作，而守护
     * 没有幂等键。只有"连不上 / 连接在拿到应答前就断了"才重试一次（此时请求大概率没被处理）。
     */
    function isTransportFailure(r) {
        return !r?.ok && !r?.queueFull && isRecoverableDaemonTransport(r?.kind);
    }
    /**
     * 这一次调用**之前**已知的 sessionId：先看本进程记忆，再看守护陈元数据（跨宿主进程时靠它）。
     * P1：身份是 **key+cwd**（守护按 cwd 分条目）—— 不按 cwd 匹配会把"另一个 cwd 的会话"误当成自己的。
     */
    const priorSessionFor = (cfg, key, cwd) => {
        const effCwd = cwd ?? cfg.cwd;
        const state = daemonStateFor(cfg);
        const mem = state.lastSessionByKey.get(`${key}\u0000${effCwd}`);
        if (mem)
            return mem;
        const meta = readDaemonMeta(cfg);
        const rec = (meta?.keys ?? []).find((k) => k.key === key && (k.cwd ?? cfg.cwd) === effCwd);
        if (rec?.sessionId)
            return rec.sessionId;
        // F-17（2026-10-27 审查）：条目已经被 idle 回收/运行时死亡清掉 ⇒ 读守护留下的「退役记录」，
        // 让调用方能识别出"本来有会话、现在没了"，从而打印 contextReset，而不是静默开一个新会话。
        const dead = (meta?.retired ?? []).find((r) => r.key === key && (r.cwd ?? cfg.cwd) === effCwd);
        return dead?.sessionId ?? null;
    };
    // ── 拆分接线（架构债 T5/task-44）────────────────────────────────────────────
    // 状态与判定**只在这里**创建（单一来源）；register-tools.ts 只拿注册面。
    // 关停屏障（参考 ZCode 的 Remote Host dispose 纪律）：dispose 开始后拒绝新建运行时，并等自己 spawn 的包装层退出。
    // 2026-10-23 review ⑥：热重载时旧实例可能留下没人等的包装层（旧 disposer 没跑完/没跑）⇒ 新建前
    // 先把上一份屏障认领掉（幂等；只结算它自己登记的子进程）。
    const previousLifecycle = activeLifecycle();
    const lifecycle = createLifecycle();
    if (previousLifecycle) {
        const adopted = adoptPreviousLifecycle(previousLifecycle);
        if (adopted) {
            adopted.catch((error) => {
                process.stderr.write('remote-wsl: 认领旧关停屏障失败（忽略）: ' + (error && error.message ? error.message : String(error)) + '\n');
            });
        }
    }
    const inHost = createInHostPool({ config, version, warmInBackground, lifecycle });
    const runtimes = inHost.runtimes; // 宿主逃生舱持有的运行时（dispose 时回收；**不含守护**）
    // 发行版枚举唯一来源见 distros.ts：同步版按进程缓存，异步版实时（面板数据面用）。
    const listDistros = () => listDistrosCached();
    const listDistrosAsync = () => listDistrosLive();
    registerTools({
        ctx, config, version, resolveVersion, daemonState, daemonStateFor, logDaemon, machineLine, ensureDaemonReady,
        isTransportFailure, priorSessionFor, listDistros, listDistrosAsync, getRuntime: inHost.getRuntime, runtimes, webHosts,
        ensureSwept, warmInBackground, lifecycle,
        cfgFor: (distro) => resolveTargetDistro(config, distro),
        registrations,
    });
    // ── 人面（面板）host 数据面 ─────────────────────────────────────────────────
    // 数据面 = explorer.ts 的四个方法（名字见 EXPLORER_METHODS），传输层 = 它注册的
    // `POST/GET /remote-wsl/api`（同源 + 硬白名单；为什么不是设计稿 §4 的 `host.call` 见 explorer.ts 头部）。
    // 注入的全部是上面已有的实现，**没有新增扫描/判定逻辑**（daemon 段仍只来自 daemonSnapshot）。
    registerExplorer(ctx, {
        config,
        listDistros,
        listDistrosAsync,
        resolveVersion,
        writePin,
        webHosts,
        // A1（task-23）：`explorer.addWorkspace` 要调 host 的 `workspaceRegistry`（T11 实测的服务名）。
        // 这里只给一个**取服务**的闭包：服务没挂上时返回 undefined，由 explorer.ts 侧给可读 503 + 一行降级日志。
        workspaceRegistry: () => svc.workspaceRegistry.current || hostService('workspaceRegistry'),
        // 2026-10-22：面板「在此目录新建会话」= 真正的 DSH 会话（sessionController.create({cwd})）。
        sessionController: () => svc.sessionController.current || hostService('sessionController'),
        // 0.4.0-alpha.1+：先记录会话允许的主机，再选当前主机（execHostPolicy），并在 execHosts 确认已注册。
        execHostPolicy: () => svc.execHostPolicy.current || hostService('execHostPolicy'),
        execHosts: () => svc.execHosts.current || hostService('execHosts'),
    });
    // 0.15：WSL 执行世界（agent preset + 自研 fs/shell/search provider + UNC 写桥）全部移除。
    // 新的唯一执行路径是官方 exec-host（installExecHostWsl）；这里只保留启动会话的自动主机选择：
    // cwd 是本发行版 UNC 的新建空白会话，用 execHostPolicy 选中 WSL 主机。
    applyHostRoute(ctx, config, { registrations });
    // 旧 wsl / wsl-<mode> preset 已删除；为历史会话里记录的这些 preset id 注册与基础 preset
    // 同构的兼容别名（标准工具 + host 选择，不是旧执行世界）。host-route 会在恢复时自动选 WSL 主机。
    applyPresetAliases(ctx);
    // 2026-10-30：官方右侧栏 Terminal 读宿主 `subprocess`（不是 preset 的 isolate provider）。
    // WSL 会话的 cwd 是 UNC；在这里把 spawnTerminal 桥到 wsl.exe，否则会起 cmd.exe 并拒绝 UNC。
    installSubprocessBridgeFromContext(ctx, config, { registrations });
    // 0.14（DSH 0.3.0-rc.3+）：把本发行版注册为官方执行主机（ctx.execHosts）；只有
    // 启用 exec-host bundle 且 `execHost !== false` 时才会出现，注册失败只记 startup.log。
    let execHostInstall = installExecHostWsl(ctx, config, { registrations });
    // 后台枚举其余发行版（不阻塞启动）：新发现的发行版追加进共享数组，并通知执行主机补注册。
    // 失败/空列表不覆盖已有注册；若启动时连默认发行版都未解析出来，枚举成功后再安装一次。
    void listDistrosLive()
        .then((names) => {
        if (!Array.isArray(names) || names.length === 0)
            return;
        const all = distroRegistrationsFor(config, { distros: names });
        let added = false;
        for (const reg of all) {
            if (!registrations.some((r) => String(r.handle).toLowerCase() === String(reg.handle).toLowerCase())) {
                registrations.push(reg);
                added = true;
            }
        }
        if (!hadInitialRegistration) {
            execHostInstall = installExecHostWsl(ctx, config, { registrations });
        }
        else if (added) {
            execHostInstall.sync();
        }
    })
        .catch(() => {
        /* 后台枚举失败：保持已有注册（默认发行版），不阻塞也不冒泡 */
    });
    // Windows 的官方 standard preset 只有 pwsh（不支持 exec-host）。复用官方 dsh-tool-bash 挂到根工具层：
    // WSL 主机会话真正有官方 bash（沙箱/bwrap 由官方实现）；本机 Windows 由 guard 明确拒绝。
    applyOfficialBash(ctx, config, { registrations });
    // WSL 主机会话里把本地限定工具（pwsh、Windows 侧 MCP 工具等）从模型工具清单隐藏：否则模型会照常
    // 选中它们，直到调用时才被核心以 HOST_UNSUPPORTED 拒绝；错误文案还建议切回本机，单机会话无法照做。
    installHostToolMask(ctx, config, { registrations });
    // 客户端 UI：官方 workspaceFiles（文件树/预览/搜索/刷新）与会话已选 WSL 主机对齐；走官方
    // ExecHostFiles（与模型文件工具同一 exec-host 文件面），不改 DSH 客户端 bundle。
    installClientHostAware(ctx, config, { registrations });
    // 官方右侧栏 Terminal 的 cwd/shell 列表/标题也跟随 WSL 主机；实际进程路由见 subprocess-bridge。
    installTerminalHostAware(ctx, config, { registrations });
    // 官方 workspaceChanges 的 whole-file file-capture：让 WSL exec-host 的文件工具也被捕获，
    // 仍由官方 recorder 产出 summary/diff（非 git 项目/被 ignore 文件的 diff 兜底）。
    installRemoteFileCapture(ctx, config, { registrations });
    // 插件卸载时回收常驻进程（idle 定时器之外的第二道保险）。
    // ⚠️ disposer 必须**可等待**：早前写成 `void rt.close()`（不 await），宿主/测试一退出就把清理
    // 截断，WSL 侧会留下 .sh/.pid（2026-10-10 实测）。
    if (typeof ctx.effect === 'function') {
        ctx.effect(() => async () => {
            // 语义 #4：**不杀守护** —— 守护持有的就是"远端会话"，杀掉它等于把跨宿主复用一起杀掉。
            // 这里只回收**本宿主进程**持有的东西：in-host 逃生舱的运行时 + web host。
            // 要显式结束远端会话，请用 wsl_daemon action=stop（唯一有意的停止入口）。
            lifecycle.beginShutdown();
            await Promise.allSettled([...runtimes.values()].map((rt) => rt.close()));
            await Promise.allSettled([...webHosts.values()].map((h) => h.stop()));
            // 等本插件 spawn 的 wsl.exe 包装层退出；超时只 kill 自己记录的（绝不动发行版）
            const trackedAtDispose = lifecycle.size();
            const settled = await lifecycle.settle(5000);
            // 诊断行（2026-10-23 宿主退出 e2e 探针要的证据面）：settle 的五个字段只有 in-process 才看得见，
            // 而"真宿主 dispose 有没有误判超时/有没有等到自己的包装层"必须能从进程外部（stderr）判定。
            // 只在显式打开时输出：正常用户不该看到这行噪音；探针用 DSH_REMOTE_WSL_DIAG=1 起隔离实例。
            if (process.env.DSH_REMOTE_WSL_DIAG === '1') {
                process.stderr.write('remote-wsl: 关停结算 tracked=' +
                    trackedAtDispose +
                    ' waitedMs=' +
                    settled.waitedMs +
                    ' killed=' +
                    settled.killed +
                    ' remaining=' +
                    settled.remaining +
                    ' timedOut=' +
                    settled.timedOut +
                    ' forced=' +
                    settled.forced +
                    '\n');
            }
            if (settled.timedOut) {
                process.stderr.write('remote-wsl: 关停超时；已 kill 自己 spawn 的包装层 ' +
                    settled.killed +
                    ' 个（发行版与守护不动，剩余 ' +
                    settled.remaining +
                    '）\n');
            }
            // 自有 /tmp 一次性文件（按 winpid）——不碰别人的；每台已注册发行版各扫一次。
            await Promise.allSettled(registrations.map((r) => sweepOwnTempFiles(r.distro === config.distro ? config : cfgForDistro(config, r.distro))));
            if (config.backend !== 'in-host') {
                process.stderr.write('remote-wsl: 宿主退出；WSL 侧守护保持运行（关客户端 ≠ 会话结束）\n');
            }
        });
    }
}
