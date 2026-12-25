/**
 * dsh-remote-wsl / distros —— 多发行版目标注册表（单一来源）。
 *
 * 插件不再只有"配置里那一个发行版"：
 *   · `listDistrosCached()` 枚举本机 `wsl -l -q`（排除 Docker Desktop 自带发行版，除非只有它们）；
 *   · `cfgForDistro()` 换发行版跑同一套逻辑：只换 `distro` / `wslHome` / `cwd`；
 *   · `distroRegistrationsFor()` 为每台发行版生成官方执行主机注册（handle / displayName），
 *     并附带延迟解析 `wslHome` 的 `resolveCfg`（连接时才探测，不在启动期拉起所有发行版）。
 *
 * 为什么独立成模块：执行主机注册、会话路由、宿主感知层、工具层、面板都要同一份
 * 「有哪些发行版 / 某发行版的家目录是什么 / handle 对应哪台发行版」的答案；各处自己写
 * 必然漂移（本仓已经踩过 decodeWslOutput 各写一份的坑，见 wsl-output.ts）。
 *
 * @module dsh-remote-wsl/distros
 */
import { execFile, spawnSync } from 'node:child_process';
import { WSL_EXEC_MAX_BUFFER, readWslOutput } from './wsl-output.js';
import { detectDistroHomeCached, pickHome, peekDistroHomeCached, rememberDistroHome, HOME_PROBE_TIMEOUT_MS, } from './target-detect.js';
import { execHostRegistrationsOf } from './exec-host-wsl.js';
/** Docker Desktop 自带发行版：面板默认过滤（除非它是唯一的）。 */
const DOCKER_DISTRO = /^docker-desktop(-data)?$/;
let distroListMemo = null;
/**
 * `wsl -l -q`（同步、进程内缓存）。失败返回 `[]`（不抛：调用方把空列表当"读不到"）。
 * @returns 发行版名列表（去空白、去空行）
 */
export function listDistrosCached() {
    if (distroListMemo !== null)
        return distroListMemo;
    let names = [];
    try {
        const res = spawnSync('wsl.exe', ['-l', '-q'], {
            encoding: 'buffer',
            maxBuffer: WSL_EXEC_MAX_BUFFER,
            windowsHide: true,
            timeout: 8000,
        });
        if (!res.error) {
            names = readWslOutput(res.stdout ?? Buffer.alloc(0))
                .split('\n')
                .map((s) => s.trim())
                .filter(Boolean);
        }
    }
    catch {
        names = [];
    }
    distroListMemo = names;
    return distroListMemo;
}
/** 丢掉枚举缓存（测试与显式重探用）。 */
export function resetDistroListCache() {
    distroListMemo = null;
}
/**
 * `wsl -l -q`（异步版；面板/工具用，不阻塞宿主事件循环）。失败返回 `[]`。
 * @returns 发行版名列表
 */
export function listDistrosLive() {
    return new Promise((resolve) => {
        try {
            execFile('wsl.exe', ['-l', '-q'], { encoding: 'buffer', maxBuffer: WSL_EXEC_MAX_BUFFER, windowsHide: true, timeout: 8000 }, (error, stdout) => {
                if (error) {
                    resolve([]);
                    return;
                }
                const names = readWslOutput(stdout ?? Buffer.alloc(0))
                    .split('\n')
                    .map((name) => name.trim())
                    .filter(Boolean);
                // 成功结果顺手写入同步缓存：后续同步校验/面板回退不必再起一次 wsl.exe；失败不覆盖。
                if (names.length > 0)
                    distroListMemo = names;
                resolve(names);
            });
        }
        catch {
            resolve([]);
        }
    });
}
/**
 * 可供选择/注册的发行版：过滤 Docker Desktop 自带发行版；若只剩它们则原样返回（不把列表清空）。
 * @param names `wsl -l -q` 的名字列表
 */
export function selectableDistros(names) {
    const list = Array.isArray(names)
        ? names
            .map((name) => (typeof name === 'string' ? name.trim() : ''))
            .filter(Boolean)
        : [];
    const nonDocker = list.filter((name) => !DOCKER_DISTRO.test(name));
    return nonDocker.length > 0 ? nonDocker : list;
}
/** 某发行版的家目录（同步；缓存；默认发行版直接用已归一配置的 wslHome）。失败返回 `''`。 */
export function resolveDistroHome(distro, baseConfig) {
    const name = String(distro ?? '').trim();
    if (!name)
        return '';
    if (baseConfig && name === baseConfig.distro && baseConfig.wslHome)
        return String(baseConfig.wslHome);
    try {
        return detectDistroHomeCached(name).home || '';
    }
    catch {
        return '';
    }
}
const homeAsyncInflight = new Map();
/**
 * 某发行版的家目录（异步；连接执行主机/面板请求时才调用，不阻塞事件循环）。
 * 与同步探测共用 target-detect 的进程缓存（唯一真源）：命中缓存直接返回；成功后写回缓存；
 * 失败不缓存（下次可重试）。
 * @param distro 发行版名
 * @param baseConfig 已归一配置（默认发行版直接复用其 wslHome）
 */
export function resolveDistroHomeAsync(distro, baseConfig) {
    const name = String(distro ?? '').trim();
    if (!name)
        return Promise.resolve('');
    if (baseConfig && name === baseConfig.distro && baseConfig.wslHome)
        return Promise.resolve(String(baseConfig.wslHome));
    // 先查共享同步缓存：已经解析过（或异步刚写回）就不再探测。
    const known = peekDistroHomeCached(name);
    if (known)
        return Promise.resolve(known);
    const inflight = homeAsyncInflight.get(name);
    if (inflight)
        return inflight;
    const run = (async () => {
        for (const shell of ['sh', 'bash']) {
            const out = await new Promise((resolve) => {
                try {
                    execFile('wsl.exe', ['-d', name, '--exec', shell, '-c', 'printf %s "$HOME"'], { encoding: 'buffer', maxBuffer: WSL_EXEC_MAX_BUFFER, windowsHide: true, timeout: HOME_PROBE_TIMEOUT_MS }, (error, stdout) => resolve({ ok: !error, stdout: stdout ?? Buffer.alloc(0) }));
                }
                catch {
                    resolve({ ok: false, stdout: Buffer.alloc(0) });
                }
            });
            if (!out.ok)
                break; // wsl.exe 起不来/超时：换 shell 不会变好
            const home = pickHome(readWslOutput(out.stdout));
            if (home) {
                rememberDistroHome(name, home); // 写回共享缓存，同步入口立即可见
                homeAsyncInflight.delete(name);
                return home;
            }
        }
        homeAsyncInflight.delete(name);
        return '';
    })();
    homeAsyncInflight.set(name, run);
    return run;
}
/**
 * 读已缓存的家目录（不探测、不阻塞）；未知返回 `''`。
 * 会话允许列表/默认 cwd 用它决定是否已有更友好的落点。
 */
export function peekDistroHome(distro) {
    return peekDistroHomeCached(distro);
}
/**
 * 换一个发行版跑同一套逻辑：只换 `distro` / `wslHome` / `cwd`。
 * 家目录解析失败时 `wslHome` 为空（由 `targetProblem()` 给出可操作报错），**不回落**到别的发行版的家目录。
 * @param baseConfig 已归一配置
 * @param distro 目标发行版（空 ⇒ 默认配置）
 */
export function cfgForDistro(baseConfig, distro) {
    const name = String(distro ?? '').trim() || String(baseConfig?.distro ?? '').trim();
    if (!name || name === baseConfig?.distro)
        return baseConfig;
    const home = resolveDistroHome(name, baseConfig);
    return { ...baseConfig, distro: name, wslHome: home, cwd: home };
}
/** 异步版 `cfgForDistro`（执行主机 transport 在首次连接时用）。 */
export async function cfgForDistroAsync(baseConfig, distro) {
    const name = String(distro ?? '').trim() || String(baseConfig?.distro ?? '').trim();
    if (!name || name === baseConfig?.distro)
        return baseConfig;
    const home = await resolveDistroHomeAsync(name, baseConfig);
    return { ...baseConfig, distro: name, wslHome: home, cwd: home };
}
/**
 * 把工具参数里的 `distro` 解析成配置：空 ⇒ 默认配置；显式发行版必须在当前枚举里
 * （枚举为空时放行，让 WSL 自己给出可读错误）；名字写错**不回落**到默认发行版。
 * @param baseConfig 已归一配置
 * @param distro 调用方给的发行版名（可空）
 * @param knownOverride 测试缝：显式给已知发行版列表；缺省用 `listDistrosCached()`
 */
export function resolveTargetDistro(baseConfig, distro, knownOverride) {
    const name = String(distro ?? '').trim();
    if (!name)
        return baseConfig;
    if (baseConfig?.distro && name.toLowerCase() === String(baseConfig.distro).toLowerCase()) {
        return name === baseConfig.distro ? baseConfig : cfgForDistro(baseConfig, baseConfig.distro);
    }
    const known = selectableDistros(Array.isArray(knownOverride) ? knownOverride : listDistrosCached());
    if (known.length > 0) {
        const canonical = known.find((item) => item.toLowerCase() === name.toLowerCase());
        if (!canonical) {
            throw new Error(`remote-wsl: 未知发行版 "${name}"（本机 wsl -l -q：${known.join('、')}）`);
        }
        return cfgForDistro(baseConfig, canonical);
    }
    return cfgForDistro(baseConfig, name);
}
/**
 * 本插件的执行主机注册列表：默认配置的发行版 + 本机枚举到的全部发行版（去重）。
 * 每项附带 `resolveCfg`（首次连接时才探测该发行版的家目录）。
 * @param baseConfig 已归一配置
 * @param options.distros 测试缝：显式给发行版列表；缺省用 `listDistrosCached()`
 */
export function distroRegistrationsFor(baseConfig, options = {}) {
    const names = Array.isArray(options.distros)
        ? selectableDistros(options.distros)
        : selectableDistros(listDistrosCached());
    return execHostRegistrationsOf(baseConfig, names).map((reg) => ({
        ...reg,
        resolveCfg: () => cfgForDistroAsync(baseConfig, reg.distro),
    }));
}
/**
 * handle → 发行版的索引（宿主感知层按会话当前主机 handle 找回发行版）。
 * @param registrations `execHostRegistrationsOf` 的结果
 */
export function registrationIndex(registrations) {
    const map = new Map();
    for (const reg of Array.isArray(registrations) ? registrations : []) {
        if (reg && typeof reg.handle === 'string' && reg.handle)
            map.set(reg.handle, reg);
    }
    return map;
}
