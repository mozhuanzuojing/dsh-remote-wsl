/**
 * dsh-remote-wsl / remote-changes —— 让官方 `workspaceChanges` 的 whole-file file-capture
 * 也能记录 WSL 执行主机上的文件编辑（非 git 项目 / 被 ignore 的文件没有 git 快照时的兜底）。
 *
 * ## 根因
 * 官方 `dsh-workspace-changes` 的 `tools/pre-execute` 监听器只在 `exec.host === undefined`
 * 时把该次调用登记进 mutation recorder；它对 WSL 主机上的 write/edit 工具调用直接跳过。
 * 而它在 `fs/write-intent` 等事件里 `capture(target, actor)` 时，用根 `ctx.fs.processPath(target)`
 * 作为要读取的绝对路径 —— 对 ExecHostFiles 的 target，这个值是 `handle\0/home/g/...`，
 * 宿主 node:fs 读不了，也不是一个合法的文件路径。
 *
 * ## 做法（不复制官方比较/渲染逻辑，仍由官方 recorder 产出 summary/diff）
 * 1. 包装根 `fs.processPath`：当 target.targetKey 以本插件 handle + NUL 开头时，把 Linux 真实路径
 *    映射为 `\\wsl.localhost\<distro>\...` UNC 路径。宿主 node:fs 能直接读，官方 captureFile
 *    据此保存 before/after 内容；其它 target 原样走原方法。
 * 2. 在根 `tools/pre-execute` 上以 `prepend: true` 抢在官方监听器之前：若 `exec.host.id` 正是
 *    本插件 handle，临时把 `exec.host` 置为 undefined（让官方监听器把这次调用登记进 recorder），
 *    等 `next()` 返回后立即恢复。`next()` 内部只跑后续 pre-execute 插件；工具真正执行时
 *    `exec.host` 已恢复（tool-exec-host 的 host 分派、tool-fs 的 sandbox policy 不受影响）。
 *    官方监听器只读取一次 `exec.host`；当前 DSH 中没有其它 pre-execute 插件按它分支。
 *
 * 边界：只有经过官方 `fs/write-intent` / `fs/edit-intent` / `fs/delete-intent` 的文件工具
 * 才会被捕获；bash 命令里的改动仍只由 git 快照覆盖（与官方本机行为一致）。插件卸载时删除
 * 两处包装。如果宿主版本改变了上述内部形态（找不到 `workspaceChanges` / `processPath`），
 * 只写 startup.log 并跳过，不伪装成功。
 *
 * @module dsh-remote-wsl/remote-changes
 */
import { execHostRegistrationsOf } from './exec-host-wsl.js';
import { logStartup } from './startup-log.js';
/** 把 ExecHostFiles target 的 targetKey 映射成宿主可读的 UNC 路径；不匹配返回 undefined。 */
export function remoteTargetUnc(target, handle, distro) {
    if (!target || typeof target !== 'object')
        return undefined;
    const key = target.targetKey;
    if (typeof key !== 'string')
        return undefined;
    const prefix = `${handle}\0`;
    if (!key.startsWith(prefix))
        return undefined;
    const real = key.slice(prefix.length);
    if (!real.startsWith('/'))
        return undefined;
    const d = String(distro ?? '').trim();
    if (!d)
        return undefined;
    const tail = real.replace(/\//g, '\\');
    return `\\\\wsl.localhost\\${d}${tail}`;
}
/**
 * 包装根 fs 服务的 `processPath`：仅对本插件 exec-host 的 targetKey 返回 UNC；其它 target
 * 原样走原方法。返回 restore。
 */
export function wrapRemoteProcessPath(service, { handle, distro, registrations, log } = {}) {
    if (!service || typeof service.processPath !== 'function')
        return () => { };
    // registrations 是共享数组（异步发现会追加新发行版）：查询时现查，不在安装时拍快照。
    const distroOfHandle = (id) => {
        if (Array.isArray(registrations)) {
            const reg = registrations.find((r) => r && String(r.handle) === String(id));
            return reg ? String(reg.distro ?? '') : undefined;
        }
        return handle && String(id) === String(handle) ? String(distro ?? '') : undefined;
    };
    if (!Array.isArray(registrations) && !handle)
        return () => { };
    const fn = service.processPath;
    const own = Object.prototype.hasOwnProperty.call(service, 'processPath')
        ? Object.getOwnPropertyDescriptor(service, 'processPath')
        : undefined;
    const wrapped = function hostAwareProcessPath(target) {
        const key = target && typeof target === 'object' ? target.targetKey : undefined;
        if (typeof key === 'string') {
            const nul = key.indexOf('\0');
            if (nul > 0) {
                const d = distroOfHandle(key.slice(0, nul));
                if (d !== undefined) {
                    const unc = remoteTargetUnc(target, key.slice(0, nul), d);
                    if (unc !== undefined)
                        return unc;
                }
            }
        }
        return fn.apply(this, arguments);
    };
    service.processPath = wrapped;
    let restored = false;
    return () => {
        if (restored)
            return;
        restored = true;
        try {
            if (own)
                Object.defineProperty(service, 'processPath', own);
            else
                delete service.processPath;
        }
        catch (e) {
            log?.(`client UI host-aware：还原 fs.processPath 失败（${e?.message ?? e}）`);
        }
    };
}
/**
 * 让官方 workspaceChanges 的 file-capture 接纳 WSL host 的文件工具调用。
 * 返回 disposer（同步）。
 */
export function installRemoteFileCapture(ctx, rawConfig = {}, options = {}) {
    if (!ctx || typeof ctx.inject !== 'function' || typeof ctx.on !== 'function')
        return () => { };
    const config = rawConfig ?? {};
    const externalRegistrations = Array.isArray(options.registrations);
    const registrations = externalRegistrations ? options.registrations : execHostRegistrationsOf(config, []);
    if (!externalRegistrations && registrations.length === 0)
        return () => { };
    const distroOfHandle = (id) => {
        const reg = registrations.find((r) => r && String(r.handle) === String(id));
        return reg ? String(reg.distro ?? '') : '';
    };
    const log = typeof options.log === 'function' ? options.log : logStartup;
    let active = false;
    let restoreFs;
    // 每个 exec.host 对象在 pre-execute 期间临时置空，next() 返回即恢复。
    const handler = async function hostAwarePreExecute(exec, next) {
        if (!active)
            return next();
        const host = exec?.host;
        if (!host || !distroOfHandle(host.id ?? ''))
            return next();
        let cleared = false;
        try {
            exec.host = undefined;
            cleared = exec.host === undefined;
        }
        catch (e) {
            log(`client UI host-aware：无法为 file-capture 暂存 exec.host（${e?.message ?? e}）`);
        }
        if (!cleared)
            return next();
        try {
            return await next();
        }
        finally {
            exec.host = host;
        }
    };
    const off = ctx.on('tools/pre-execute', handler, { prepend: true });
    ctx.inject(['fs', 'workspaceChanges'], (child) => {
        const get = (k) => (typeof child.get === 'function' ? child.get(k) : undefined);
        const fsService = get('fs');
        const changes = get('workspaceChanges');
        if (!fsService || !changes)
            return;
        try {
            restoreFs = wrapRemoteProcessPath(fsService, { registrations, log });
            active = true;
            if (typeof child.effect === 'function')
                child.effect(() => restoreFs);
            log('client UI host-aware：官方 workspaceChanges 的 remote file-capture 已启用（exec.host 文件工具经 UNC 捕获）');
        }
        catch (e) {
            active = false;
            log(`client UI host-aware：启用 remote file-capture 失败（${e?.message ?? e}）`);
        }
    });
    return () => {
        active = false;
        try {
            restoreFs?.();
        }
        catch { /* restore 自身已记录失败 */ }
        restoreFs = undefined;
        if (typeof off === 'function') {
            try {
                off();
            }
            catch (e) {
                log(`client UI host-aware：移除 remote file-capture 监听失败（${e?.message ?? e}）`);
            }
        }
    };
}
