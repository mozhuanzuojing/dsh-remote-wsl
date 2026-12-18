/**
 * dsh-remote-wsl / search-tool —— 插件自有工具 wsl_grep / wsl_glob 的 WSL 守护搜索后端。
 *
 * 模型在 exec-host 会话里的 grep/glob 已由官方 dsh-tool-fs-search 走 exec-host-wsl 执行；
 * 这里只为 wsl_grep / wsl_glob（host: independent 的显式逃生口/本地会话工具）保留搜索实现。
 * 搜索在 WSL 常驻守护内执行（{op:'search'}），/mnt/<drive> 优先走 Windows 原生 ripgrep。
 *
 * @module dsh-remote-wsl/search-tool
 */
import { parseUnc, createWslRpc } from './wsl-rpc.js';
import { targetProblem } from './config.js';
import { isNativeMountPath, windowsDriveForMount } from './native-mount.js';
import { nativeGrep, nativeGlob } from './native-search.js';
/**
 * `/mnt` 目标优先用 Windows rg 原生搜索。
 *
 * 返回 `{ result }`（成功，可能带 warnings —— exit 2 但有输出也算部分成功）或 `{ reason }`（原生不可用/失败）；
 * 非 `/mnt/<盘符>` 目标返回 `{ skipped: true }`（不尝试、不算失败）。
 * 失败**原因必须带出去**：2026-12-15 实测，`/mnt` 搜索走了原生但 rg exit 2 → 旧实现 catch→null → 静默回退
 * 到 WSL 的 9P 扫描（33.6s 后报错）。调用方据此附提示，别让慢回退无声发生。
 */
async function tryNativeSearch(kind, path, config, args, exec) {
    if (!isNativeCandidatePath(path))
        return { skipped: true };
    try {
        if (!(await isNativeMountPath(path, config.distro)))
            return { reason: `挂载校验未通过（${path} 不是可原生映射的 /mnt/<盘符>）` };
        const r = kind === 'grep'
            ? await nativeGrep({
                pattern: String(args.pattern ?? ''),
                rootLinux: path,
                fixedString: args.fixed_string === true,
                ignoreCase: args.ignore_case === true,
                maxMatches: args.max_matches,
                signal: exec?.signal,
            })
            : await nativeGlob({ pattern: String(args.pattern ?? ''), rootLinux: path, maxResults: args.max_results, signal: exec?.signal });
        if (!r)
            return { reason: 'Windows ripgrep(rg.exe) 不可用，或该路径无法映射到盘符' };
        return { result: r };
    }
    catch (e) {
        if (e && e.code === 'E_CANCELLED')
            throw e;
        return { reason: `原生 ripgrep 失败：${e && e.message ? e.message : String(e)}` };
    }
}
/** 只有 Windows 上的 `/mnt/<盘符>` 目标才「本该」走原生；判据复用 native-mount 的盘符解析（不另写一份正则）。 */
function isNativeCandidatePath(path) {
    return process.platform === 'win32' && windowsDriveForMount(path) !== null;
}
/** 原生不可用、已回退到 WSL 搜索时的一行提示（非原生目标没有 reason，自然不出现）。 */
function fallbackHint(native) {
    if (!native || native.result || !native.reason)
        return '';
    return `\n[search backend] 原生搜索不可用（${native.reason}）；已回退到 WSL 内搜索（/mnt 经 9P，较慢）`;
}
/**
 * 回退到 WSL 搜索；若它也失败，把 native.reason 一并挂进错误。
 * 2026-12-15 评审：原生原因此前只拼在「回退成功」的结果上，回退本身抛错时又丢了。
 */
export async function wslFallback(run, native) {
    try {
        return await run();
    }
    catch (e) {
        if (!native || !native.reason)
            throw e;
        const suffix = `\n[search backend] 原生搜索不可用（${native.reason}）；回退到 WSL 内搜索也失败了`;
        // 能改 message 就改**原对象**再抛：name / code / cause / stack 全保留。
        // （createWslRpc 的 AbortError 是 DOMException：name='AbortError'、数值 code=20，重建 Error 会把这些丢掉。）
        if (e && typeof e === 'object' && typeof e.message === 'string') {
            let ok = false;
            try {
                e.message = `${e.message}${suffix}`;
                ok = typeof e.message === 'string' && e.message.includes(suffix);
            }
            catch {
                ok = false; // message 只读（如 DOMException）→ 下面重建并尽量复制 name / code / cause
            }
            if (ok)
                throw e;
        }
        const err = new Error(`${e && e.message ? e.message : String(e)}${suffix}`, { cause: e });
        if (e && typeof e === 'object') {
            if (typeof e.name === 'string')
                err.name = e.name;
            if ('code' in e)
                err.code = e.code;
        }
        throw err;
    }
}
/**
 * 把模型给的路径解析成发行版内绝对路径：优先走 realm 的 ctx.fs，其次按 UNC/cwd 推导。
 */
export async function resolveLinuxPath(ctx, config, rawPath, exec) {
    // 2026-10-28（零配置）：目标未确定时先给根因 —— 否则 UNC 路径会先撞上「只服务 ""」的伪错误。
    const issue = targetProblem(config);
    if (issue)
        throw new Error(issue);
    const cwd = exec?.agent?.session?.header?.cwd ?? config.cwd;
    const fsSvc = typeof ctx?.get === 'function' ? ctx.get('fs') : undefined;
    if (fsSvc && typeof fsSvc.resolve === 'function') {
        const target = await fsSvc.resolve(rawPath ?? cwd, { cwd });
        return String(target.targetKey);
    }
    return resolveSearchRoot(config, rawPath, cwd);
}
/**
 * 无 ctx 版本的路径解析（宿主平面工具用）：UNC / POSIX 绝对 / 相对 cwd。
 *
 * 与 {@link resolveLinuxPath} 的区别只在于**不做 realpath**（宿主平面的 `wsl_grep`/`wsl_glob`
 * 直接吃 Linux 路径，与 WSL 世界的 `grep`/`glob` 语义一致：daemon 侧自己按真实路径遍历）。
 *
 * @param config - 插件配置（只用来校验发行版归属）
 * @param rawPath - 模型给的路径（UNC / POSIX 绝对 / 相对）
 * @param cwd - 会话 cwd（缺省 config.cwd）
 * @returns 发行版内绝对路径
 */
export function resolveSearchRoot(config, rawPath, cwd) {
    const issue = targetProblem(config);
    if (issue)
        throw new Error(issue);
    const base = cwd ?? config.cwd;
    const raw = String(rawPath ?? base ?? '/').trim();
    const unc = parseUnc(raw);
    if (unc !== null) {
        if (unc.distro !== config.distro)
            throw new Error(`remote-wsl search: 路径属于发行版 "${unc.distro}"，只服务 "${config.distro}"`);
        return unc.linuxPath;
    }
    if (raw.startsWith('/'))
        return raw;
    const baseUnc = parseUnc(String(base ?? ''));
    if (baseUnc !== null)
        return `${baseUnc.linuxPath.replace(/\/$/, '')}/${raw}`;
    const basePosix = String(base ?? '');
    if (basePosix.startsWith('/'))
        return `${basePosix.replace(/\/$/, '')}/${raw}`;
    throw new Error(`remote-wsl search: 无法解析相对路径 "${raw}"（cwd=${String(base)} 不是 WSL 路径）`);
}
/**
 * 一次 grep（daemon 侧 `{op:'search', method:'grep'}`），返回**给模型看的文本**。
 *
 * 抽成导出函数是为了让两个入口共用同一条实现：WSL 世界里的 `grep` 工具（preset 内），
 * 以及宿主平面的 `wsl_grep`（标准 preset 会话的逃生口，见 register-tools.ts）。
 */
export async function searchGrep(config, { pattern, path, fixedString = false, ignoreCase = false, maxMatches, signal } = {}) {
    const config_ = config;
    const args = { pattern, fixed_string: fixedString, ignore_case: ignoreCase, max_matches: maxMatches };
    const native = await tryNativeSearch('grep', path, config_, args, { signal });
    const r = native.result ??
        (await wslFallback(() => createWslRpc(config_).call('search', 'grep', {
            pattern: String(pattern ?? ''),
            path,
            fixedString: fixedString === true,
            ignoreCase: ignoreCase === true,
            maxMatches,
            autoInstall: config_.searchAutoInstall !== false,
        }, signal), native));
    const matches = Array.isArray(r?.matches) ? r.matches : [];
    const hints = hintsOf(r);
    const fb = fallbackHint(native);
    if (matches.length === 0)
        return `no matches for ${JSON.stringify(String(pattern ?? ''))} in ${path}${hints}${fb}`;
    // 单行预览裁剪（2026-11-24 实测）：压缩过的 .js 一行就有 35KB，原样回给模型会把一条匹配撑成整段
    // 泄洪（上游 `GREP_MAX_LINE_BYTES` 也是这个意图，只是它按字节裁）。行号与路径仍逐条保留。
    const MAX_LINE_CHARS = 500;
    const clip = (text) => {
        const s = String(text ?? '');
        return s.length > MAX_LINE_CHARS ? `${s.slice(0, MAX_LINE_CHARS)}…` : s;
    };
    const lines = matches.map((m) => `${m.path}:${m.line}: ${clip(m.text)}`);
    const via = r?.backend ? ` via ${r.backend}` : '';
    const head = `${matches.length} match(es) in ${path}${via}${r?.truncated ? ' (truncated)' : ''}`;
    return `${head}\n${lines.join('\n')}${hints}${fb}`;
}
/** 一次 glob（daemon 侧 `{op:'search', method:'glob'}`），返回给模型看的文本。 */
export async function searchGlob(config, { pattern, path, maxResults, signal } = {}) {
    const config_ = config;
    const args = { pattern, max_results: maxResults };
    const native = await tryNativeSearch('glob', path, config_, args, { signal });
    const r = native.result ??
        (await wslFallback(() => createWslRpc(config_).call('search', 'glob', { pattern: String(pattern ?? ''), path, maxResults, autoInstall: config_.searchAutoInstall !== false }, signal), native));
    const files = Array.isArray(r?.files) ? r.files : [];
    const hint = `${provisionHint(r?.provision)}${warningHint(r)}${fallbackHint(native)}`;
    if (files.length === 0)
        return `no files match ${JSON.stringify(String(pattern ?? ''))} under ${path}${hint}`;
    const via = r?.backend ? ` via ${r.backend}` : '';
    return `${files.length} file(s) under ${path}${via}${r?.truncated ? ' (truncated)' : ''}\n${files.join('\n')}${hint}`;
}
/**
 * daemon 返回的 provision 状态 → 给模型的提示（F-12）。
 * 兼容两种形状：
 *   · 新：`{rg:{status,path,source,error?,manual?}, fd:{...}, installing:[...], notes:[...]}`
 *   · 旧：`{rg:'path'|'missing', fd:'...', notes:['已自动安装 …']}`
 */
export function provisionHint(provision) {
    if (!provision || typeof provision !== 'object')
        return '';
    const lines = [];
    const installing = Array.isArray(provision.installing) ? provision.installing.filter((id) => typeof id === 'string') : [];
    const isNewShape = Array.isArray(provision.installing) || ['rg', 'fd'].some((id) => provision[id] && typeof provision[id] === 'object');
    if (isNewShape) {
        for (const id of ['rg', 'fd']) {
            const st = provision[id];
            if (!st || typeof st !== 'object')
                continue;
            if (st.status === 'failed') {
                lines.push(`[search tools] ${id} auto-install failed: ${String(st.error ?? 'unknown error')}${st.manual ? ` — manual install: ${st.manual}` : ''}`);
            }
            else if (st.status === 'missing' && st.manual) {
                lines.push(`[search tools] ${id} is not installed and auto-install is disabled — manual install: ${st.manual}`);
            }
        }
        if (installing.length > 0) {
            lines.push(`[search tools] installing ${installing.join(', ')} in the background; this search used the slower fallback backend. Re-run in ~30s for faster, tool-consistent results.`);
        }
        return lines.length ? `\n${lines.join('\n')}` : '';
    }
    // 兼容 daemon 的 `kickSearchProvision` 形状（daemon.ts 2026-10-27）：
    //   安装中：{installing:true, rg:'installing', fd:'installing', notes:[]}
    //   完成后：{installing:true, rg:'path'|'installed'|'installed-dir'|'missing'|'failed', fd:…, notes:[…]}
    // 注意 `installing` 布尔只表示"这次调用顺手 kick 了一次"，不能据此报"正在安装"（就绪时也会是 true）。
    const pending = ['rg', 'fd'].filter((id) => provision[id] === 'installing');
    if (pending.length > 0) {
        lines.push(`[search tools] installing ${pending.join(', ')} in the background; this search used the slower fallback backend. Re-run in ~30s for faster, tool-consistent results.`);
    }
    const notes = Array.isArray(provision.notes) ? provision.notes.filter((n) => typeof n === 'string' && n) : [];
    if (notes.length > 0)
        lines.push(`[search tools] ${notes.join(' | ')}`);
    return lines.length ? `\n${lines.join('\n')}` : '';
}
/** 后端 stderr / 模式归一化警告（F-13）：显式告诉模型"结果可能不完整"，别让它从空结果里猜。 */
export function warningHint(result) {
    const warnings = Array.isArray(result?.warnings) ? result.warnings.filter((w) => typeof w === 'string' && w.trim()) : [];
    if (warnings.length === 0)
        return '';
    return `\n[search warnings] backend/pattern warnings — results may be incomplete (simplify the pattern or use fixed_string if unsure):\n${warnings
        .map((w) => `- ${w}`)
        .join('\n')}`;
}
/** 模式被归一化（`\d`→`[0-9]`、前置 `(?i)`→ `-i`）时说明一下，便于模型理解行为差异（F-13）。 */
function normalizedHint(result) {
    const normalized = result?.normalized;
    if (typeof normalized !== 'string' || !normalized)
        return '';
    return `\n[grep] pattern translated for backend portability: ${normalized}`;
}
const hintsOf = (result) => `${provisionHint(result?.provision)}${normalizedHint(result)}${warningHint(result)}`;
