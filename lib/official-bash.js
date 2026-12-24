var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
/**
 * dsh-remote-wsl / official-bash —— 在 Windows 宿主上把官方 `dsh-tool-bash` 挂到根工具层。
 *
 * 背景（2026-12-18 实测）：DSH 的官方 standard preset 在 win32 上把 `tool-bash` 禁用、
 * 只挂 `tool-pwsh`；而 `tool-pwsh` 不支持 exec-host，在 `WSL · <distro>` 主机会话里会
 * `HOST_UNSUPPORTED`。于是选中 WSL 主机后没有任何官方 shell 工具——模型只能退回插件的
 * `wsl_exec`（非官方沙箱路径）。这不是 remote-wsl 自研 provider 的问题，而是标准 preset 的
 * 平台条件在 Windows→WSL 场景下漏了 bash。
 *
 * 做法：**复用官方 @deepseek-ai/dsh-tool-bash**（从当前 DSH 安装动态解析，不复制实现），
 * 在 Windows 根作用域挂载；再加一层 guard：
 *   · 选中本插件的 WSL 执行主机 → 官方 bash 正常走 exec-host（沙箱/bwrap、升权、后台任务不变）；
 *   · 本机 Windows（exec.host 未设置）→ guard 明确拒绝，避免 bash 名义下跑成 PowerShell；
 *   · 同时注入一段 system prompt 上下文，告诉模型本会话的 shell 工具应选 bash 而不是 pwsh。
 *
 * 官方 standard preset 有 `tool-bash` 时（其它平台/未来版本）本插件不运行（process.platform）。
 *
 * @module dsh-remote-wsl/official-bash
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { defaultExecHostAnchors, execHostRegistrationOf } from './exec-host-wsl.js';
import { logStartup } from './startup-log.js';
export const name = 'dsh-remote-wsl-official-bash';
export const inject = [];
/** 解析官方 tool-bash 的锚点：宿主 DSH_INSTALL_DIR、app.asar 安装布局，最后 cwd。 */
export function officialBashAnchors({ execPath = process.execPath, cwd = process.cwd(), moduleUrl = import.meta.url, installDir = process.env.DSH_INSTALL_DIR } = {}) {
    const out = [];
    if (typeof installDir === 'string' && installDir.trim())
        out.push(path.join(installDir.trim(), 'noop.js'));
    out.push(...defaultExecHostAnchors({ execPath, cwd, moduleUrl }));
    return [...new Set(out)];
}
/**
 * 找到当前安装里的官方 `@deepseek-ai/dsh-tool-bash` 入口。
 * @returns 绝对路径，或 null（找不到时由调用方记日志，不破坏插件加载）
 */
export function findOfficialBashModule({ anchors, resolveModule } = {}) {
    const list = Array.isArray(anchors) ? anchors : officialBashAnchors();
    const resolve = typeof resolveModule === 'function'
        ? resolveModule
        : (anchor) => createRequire(anchor).resolve('@deepseek-ai/dsh-tool-bash');
    for (const anchor of list) {
        try {
            const found = resolve(anchor);
            if (typeof found === 'string' && found.length > 0)
                return found;
        }
        catch {
            /* 下一个锚点 */
        }
    }
    return null;
}
/**
 * 根工具层的 guard：本机 Windows 不允许通过我们挂载的官方 bash 调用（exec.host 未设置）。
 * 在 WSL 主机会话里 exec.host 已设置，直接放行。
 */
export function localBashDenial(exec) {
    if (!exec || exec.name !== 'bash')
        return undefined;
    if (exec.host !== undefined)
        return undefined;
    return {
        reason: 'The bash tool only runs on a selected WSL execution host. This session is on the local Windows host: use pwsh instead, or select the WSL · <distro> execution host for this session.',
    };
}
/**
 * 生成给模型的 shell 工具提示（纯函数，便于单测）。
 * @param selection - 由 execHostPolicy.currentHost(session) 的 `{kind:'exec-host', id, cwd}` 适配出的 `{host, cwd}`
 * @param handle - 本插件的 WSL 执行主机 handle
 * @param displayName - 显示名
 */
export function bashToolGuidance(selection, handle, displayName) {
    if (selection && selection.host === handle) {
        return (`Tool calls in this session run on WSL execution host "${handle}" (${displayName || handle}), ` +
            `in directory ${JSON.stringify(selection.cwd)}. For shell commands use the official bash tool (it is routed here by exec-host). ` +
            'Do not use pwsh for WSL commands: pwsh is local to Windows and fails here. Use wsl_exec only for plugin-specific WSL control commands.');
    }
    return 'The bash tool is available only after this session selects a WSL execution host. On the local Windows host, use pwsh for shell commands.';
}
/**
 * 挂载官方 bash（仅 Windows）。异步执行，不阻塞插件启动；所有失败写 startup.log，不抛出。
 * @param ctx Cordis 上下文（根插件）
 * @param rawConfig remote-wsl 配置
 * @param options 测试缝（anchors/resolveModule/loadModule/log/platform）
 */
export function applyOfficialBash(ctx, rawConfig = {}, options = {}) {
    const platform = options.platform ?? process.platform;
    if (platform !== 'win32')
        return;
    if (!ctx || typeof ctx.inject !== 'function')
        return;
    const log = typeof options.log === 'function' ? options.log : logStartup;
    const registration = execHostRegistrationOf(rawConfig);
    if (!registration)
        return; // execHost 关闭 / 发行版未配置 ⇒ 没有 WSL 主机可路由，不挂空壳 bash
    let disposed = false;
    if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
            disposed = true;
        });
    }
    void (async () => {
        let resolved;
        try {
            resolved = findOfficialBashModule({ anchors: options.anchors, resolveModule: options.resolveModule });
        }
        catch (e) {
            log(`official bash：解析失败（${e?.message ?? e}）`);
            return;
        }
        if (!resolved) {
            log('official bash：当前 DSH 安装里找不到 @deepseek-ai/dsh-tool-bash（不会挂 bash；wsl_exec 仍可用）');
            return;
        }
        let mod;
        try {
            const load = typeof options.loadModule === 'function' ? options.loadModule : (p) => import(__rewriteRelativeImportExtension(pathToFileURL(p).href));
            mod = await load(resolved);
        }
        catch (e) {
            log(`official bash：加载失败（${e?.message ?? e}）`);
            return;
        }
        if (disposed)
            return;
        if (!mod || typeof mod.apply !== 'function') {
            log('official bash：官方 @deepseek-ai/dsh-tool-bash 未导出 apply；跳过挂载（wsl_exec 仍可用）');
            return;
        }
        const baseDeps = Array.isArray(mod.inject) ? [...mod.inject] : ['tools', 'shell', 'systemPrompt', 'shellEnv', 'workingDirectory'];
        const deps = [...new Set([...baseDeps, 'execHostPolicy'])];
        const missing = typeof ctx.get === 'function'
            ? deps.filter((key) => {
                try {
                    return ctx.get(key) === undefined;
                }
                catch {
                    return false;
                }
            })
            : [];
        if (missing.length) {
            log(`official bash：等待依赖服务（${missing.join(', ')}）；若缺少 execHostPolicy，请确认已启用 @deepseek-ai/dsh-client-ui-exec-host bundle`);
        }
        ctx.inject(deps, (child) => {
            if (disposed)
                return;
            try {
                mod.apply(child, {});
            }
            catch (e) {
                log(`official bash：挂载失败（${e?.message ?? e}）`);
                return;
            }
            const get = (k) => {
                try {
                    const value = typeof child.get === 'function' ? child.get(k) : undefined;
                    if (value !== undefined)
                        return value;
                }
                catch {
                    /* 退回属性访问 */
                }
                try {
                    return child[k];
                }
                catch {
                    return undefined;
                }
            };
            const tools = get('tools');
            if (tools && typeof tools.guard === 'function') {
                try {
                    tools.guard(localBashDenial);
                }
                catch (e) {
                    log(`official bash：本地 guard 安装失败（${e?.message ?? e}）`);
                }
            }
            const sp = get('systemPrompt');
            const policy = get('execHostPolicy');
            if (registration && sp && typeof sp.context === 'function' && policy && typeof policy.currentHost === 'function') {
                try {
                    const base = typeof sp.getContextOrder === 'function' ? sp.getContextOrder('WORKING_DIRECTORY') : 100;
                    sp.context({
                        name: 'remote-wsl:official-bash-guidance',
                        order: (Number.isFinite(base) ? base : 100) + 1,
                        required: true,
                        interpolate: false,
                        text: ({ agent } = {}) => {
                            try {
                                const current = agent && agent.session ? policy.currentHost(agent.session) : undefined;
                                const selected = current && current.kind === 'exec-host' ? { host: current.id, cwd: current.cwd } : undefined;
                                return bashToolGuidance(selected, registration.handle, registration.displayName);
                            }
                            catch {
                                return '';
                            }
                        },
                    });
                }
                catch (e) {
                    log(`official bash：提示上下文安装失败（${e?.message ?? e}）`);
                }
            }
            log('official bash 已挂载到根工具层（仅 WSL 执行主机可用；本机 Windows 由 guard 拒绝）');
        });
    })();
}
