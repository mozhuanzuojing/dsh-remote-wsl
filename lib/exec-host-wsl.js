/**
 * dsh-remote-wsl / exec-host-wsl —— 把本机 WSL 发行版注册为 DSH **官方执行主机**
 * （`ctx.execHosts`，DSH 0.3.0-rc.3+ 的实验能力）。
 *
 * ## 为什么要有它（0.15 起是唯一 WSL 执行路径）
 * 本插件过去为了让桌面会话的文件/命令落到 WSL，自己在 preset 的 isolate realm 里替换
 * `ctx.fs` / `ctx.shell`，再给标准 preset 的 UNC 工作区打 `fs-unc-bridge` 补丁。0.15 起这些旧路线
 * 已整体删除：文件/搜索/bash 只由本模块注册的官方执行主机路由；插件只保留 WSL 特有能力与控制面。
 *
 * DSH 0.3 起有了官方的「执行主机」：`dsh-tool-fs` / `dsh-tool-fs-search` / `dsh-tool-bash`
 * 都支持把一次调用路由到被选中的执行主机（`ctx.execHosts`），主机是会话/调用的一等选择。
 * 本模块只做**传输提供方**：把 `wsl.exe` 的 stdio 接到 DSH 自带的
 * `@deepseek-ai/dsh-exec-host/daemon.js serve --stdio`，再 `ctx.execHosts.register(...)`。
 * 文件规则、沙箱围栏、搜索、bash、进程回收都留在官方实现里，不在这里重写。
 *
 * ## 与 SSH provider 的区别
 * 不需要 sshd / 密钥 / 主机指纹 / 端口转发：`wsl.exe` 本身就是本机到该发行版的可信通道。
 * daemon.js 用 DSH 已安装的那一份（从 `@deepseek-ai/dsh-exec-host/daemon.js` 解析），
 * 上传到 WSL 的 `~/.cache/dsh/remote-wsl/exec-host/daemon-<major>-<digest>.js`，先校验
 * sha256 再原子替换；每次连接启动一个新的 `serve --stdio` 进程（与 SSH provider 同语义）。
 * 中间还经过本插件的 `exec-host-wsl-relay.ts`（WSL 侧）：因为 DSH Desktop 的 Electron V8 与
 * WSL 标准 Node 的 `node:v8` 帧格式互不兼容（实测，见 relay 模块头），relay 负责把每帧值
 * 转成带标签的 JSON 再在 WSL 侧重新 `v8.serialize`；协议语义与长度前缀都由 relay 原样处理。
 *
 * ## 边界（照抄官方限制，不藏起来）
 * · 需要 WSL 里有 Node（`engines` 既有要求；默认 `node` 由 mise/shims 提供，可配
 *   `execHostNode` 绝对路径）；ripgrep 缺失时 grep/glob 在主机上明确失败（启动前探一次
 *   `~/.local/bin/rg` 或 PATH 上的 POSIX rg）。
 * · 大结果受 exec-host 的 `maxMessageBytes` 限制，超出会 `FS_TOO_LARGE` / `streamText`
 *   单块；这是 DSH 0.3.0-rc.3 的现状，不是本提供方引入的。
 * · `execHost` 配置（默认 true）为 false 时不注册；没有 `execHosts` 服务（未启用
 *   exec-host bundle）时 `ctx.inject` 不会触发，这次不安装任何东西。
 * · 选中该主机的会话里，只有声明支持 exec-host 的工具会运行在 WSL；其余工具会由官方
 *   `HOST_UNSUPPORTED` 拒绝。客户端文件树 / 终端 / diff 仍留在 Windows 宿主。
 *
 * @module dsh-remote-wsl/exec-host-wsl
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createV8ToNeutralFrames, createNeutralToV8Frames } from './exec-host-wsl-relay.js';
import { logStartup } from './startup-log.js';
/** Cordis 插件名（仅用于诊断；本模块由 index.ts 显式调用，不是独立插件行）。 */
export const name = 'dsh-remote-wsl-exec-host';
/** daemon.js 第一行的元数据前缀（与官方 SSH provider 的解析保持一致）。 */
export const DAEMON_PREFIX = '// dsh-exec-host-daemon ';
/** WSL 侧 daemon 缓存目录（相对 `$HOME`；与远程常驻守护的 `~/.dsh/remote-wsl` 分开）。 */
export const CACHE_REL = '.cache/dsh/remote-wsl/exec-host';
/** 与 exec-host-wsl-relay.ts 同目录的候选文件：lib 用 .js，src 测试用 .ts（同一份纯 JS 语法）。 */
const RELAY_SIBLINGS = ['./exec-host-wsl-relay.js', './exec-host-wsl-relay.ts'];
/** 传给 wsl.exe 的 bash 位置参数占位（不是 shell 变量；只为了让 `$1` 从这里开始）。 */
const SCRIPT_TAG = 'dsh-remote-wsl-exec-host';
/** 当前插件在 WSL 侧 launch 时补的 PATH：非登录 shell 默认不含 `~/.local/bin` 与 mise shims。 */
const PATH_EXPORT = 'export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"';
/** 一次 wsl.exe 辅助调用的输出上限（上传/探测都不是大输出）。 */
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
/** 终止 wsl.exe 的宽限（与官方 SSH provider 默认一致）。 */
const GRACE_MS = 2000;
/** sha256 hex。 */
function sha256(text) {
    return createHash('sha256').update(text).digest('hex');
}
function messageOf(error) {
    return error && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error);
}
function wslError(message, code = 'EXEC_HOST_WSL_ERROR') {
    const e = new Error(message);
    e.code = code;
    return e;
}
/**
 * 解析 daemon.js 第一行元数据并算摘要。纯函数，方便离线断言。
 * @param {string} source daemon.js 全文
 * @returns {{source:string,digest:string,version:string,protocolMajor:number,protocolMinor:number,metadata:any}}
 * @throws 当第一行不是 `// dsh-exec-host-daemon {…}` 或缺少 version/protocol 时
 */
export function parseDaemonArtifact(source) {
    if (typeof source !== 'string' || source.length === 0)
        throw wslError('dsh-exec-host daemon artifact is empty', 'EXEC_HOST_WSL_DAEMON_INVALID');
    const newline = source.indexOf('\n');
    const line = newline < 0 ? source : source.slice(0, newline);
    if (!line.startsWith(DAEMON_PREFIX))
        throw wslError('dsh-exec-host daemon artifact has no metadata banner', 'EXEC_HOST_WSL_DAEMON_INVALID');
    let metadata;
    try {
        metadata = JSON.parse(line.slice(DAEMON_PREFIX.length));
    }
    catch (e) {
        throw wslError(`dsh-exec-host daemon metadata is not JSON: ${messageOf(e)}`, 'EXEC_HOST_WSL_DAEMON_INVALID');
    }
    if (!metadata || typeof metadata.version !== 'string' || metadata.version.length === 0) {
        throw wslError('dsh-exec-host daemon metadata has no version', 'EXEC_HOST_WSL_DAEMON_INVALID');
    }
    const major = metadata.protocol && metadata.protocol.major;
    const minor = metadata.protocol && metadata.protocol.minor;
    if (!Number.isInteger(major) || major < 0 || !Number.isInteger(minor) || minor < 0) {
        throw wslError('dsh-exec-host daemon metadata has no valid protocol', 'EXEC_HOST_WSL_DAEMON_INVALID');
    }
    return { source, digest: sha256(source), version: metadata.version, protocolMajor: major, protocolMinor: minor, metadata };
}
/**
 * 默认的模块解析锚点：先本模块，再宿主安装布局（app.asar 内），最后 cwd。
 * 与 preset.ts 的 bundledSkillDirs 同一套理由：link: 安装时本模块解析不到 app.asar 里的包，
 * Electron 的 fs 补丁能读 asar，所以 execPath / cwd 两条锚点是生产路径的关键。
 */
export function defaultExecHostAnchors({ execPath = process.execPath, cwd = process.cwd(), moduleUrl = import.meta.url, installDir = process.env.DSH_INSTALL_DIR } = {}) {
    const dir = path.dirname(String(execPath));
    const out = [
        moduleUrl,
        path.join(dir, 'resources', 'app.asar', 'dsh', 'noop.js'),
        path.join(dir, 'resources', 'app.asar', 'noop.js'),
    ];
    // DSH 桌面/CLI 会给出安装目录；从那里解析官方包，不依赖 Electron cwd 或 asar 是否仍存在。
    if (typeof installDir === 'string' && installDir.trim())
        out.push(path.join(installDir.trim(), 'noop.js'));
    out.push(path.join(String(cwd), 'noop.js'));
    return [...new Set(out)];
}
/**
 * 找到当前宿主安装的 `@deepseek-ai/dsh-exec-host/daemon.js` 并读出元数据。
 * 依赖注入只用于单测；生产不传。
 * @returns 解析结果；所有锚点都解析/读取/校验失败时为 null（调用方给出可诊错误）
 */
export function findExecHostDaemon({ anchors, resolveModule, readFile } = {}) {
    const list = Array.isArray(anchors) ? anchors : defaultExecHostAnchors();
    const resolve = typeof resolveModule === 'function'
        ? resolveModule
        : (anchor) => createRequire(anchor).resolve('@deepseek-ai/dsh-exec-host/daemon.js');
    const read = typeof readFile === 'function' ? readFile : (p) => fs.readFileSync(p, 'utf8');
    for (const anchor of list) {
        try {
            const artifactPath = resolve(anchor);
            if (!artifactPath)
                continue;
            const artifact = parseDaemonArtifact(read(artifactPath));
            return { artifactPath, ...artifact };
        }
        catch {
            // 下一个锚点；全部失败由调用方报「找不到与当前 DSH 匹配的 daemon」
        }
    }
    return null;
}
/** `wsl.exe` 的公共前缀：`-d <distro> [--cd <linux home>]`（`--exec` 由调用方追加）。 */
export function wslInvocationPrefix(cfg) {
    const distro = String(cfg && cfg.distro ? cfg.distro : '').trim();
    if (!distro)
        throw wslError('exec-host-wsl: distro 未解析，无法构造 wsl.exe 调用', 'EXEC_HOST_WSL_NO_DISTRO');
    const args = ['-d', distro];
    const home = typeof cfg.wslHome === 'string' ? cfg.wslHome.trim() : '';
    if (home.startsWith('/'))
        args.push('--cd', home); // 让 daemon 的初始 cwd 落在 WSL 家目录（不要落在 /mnt/... 的 9P 上）
    return args;
}
function cacheDirOf(cfg) {
    const home = String(cfg && cfg.wslHome ? cfg.wslHome : '').trim().replace(/\/+$/, '');
    if (!home.startsWith('/'))
        throw wslError('exec-host-wsl: 需要已知的 WSL 家目录（wslHome 应为绝对 POSIX 路径）', 'EXEC_HOST_WSL_NO_HOME');
    return `${home}/${CACHE_REL}`;
}
/** WSL 侧 daemon 缓存文件：`<wslHome>/.cache/dsh/remote-wsl/exec-host/daemon-<major>-<digest16>.js`。 */
export function daemonTargetPath(cfg, artifact) {
    const major = artifact.protocolMajor;
    if (!Number.isInteger(major))
        throw wslError('exec-host-wsl: daemon protocol major 无效', 'EXEC_HOST_WSL_DAEMON_INVALID');
    return `${cacheDirOf(cfg)}/daemon-${major}-${String(artifact.digest).slice(0, 16)}.js`;
}
/** WSL 侧 relay 缓存文件：`…/relay-<digest16>.js`（内容 = 本插件的 exec-host-wsl-relay 构建产物）。 */
export function relayTargetPath(cfg, digest) {
    return `${cacheDirOf(cfg)}/relay-${String(digest).slice(0, 16)}.js`;
}
/**
 * 读本插件自带的 relay 脚本。生产从 `lib/` 读构建产物 `.js`；src 测试/开发直接读 `.ts`
 * （该文件不含 TS 专属语法，可作为普通 JS 上传到 WSL 执行）。找不到返回 null（调用方明确报错）。
 */
export function loadRelaySource(moduleUrl = import.meta.url) {
    for (const rel of RELAY_SIBLINGS) {
        try {
            return fs.readFileSync(new URL(rel, moduleUrl), 'utf8');
        }
        catch {
            /* 试下一个候选 */
        }
    }
    return null;
}
/**
 * 把 daemon.js 从 stdin 写入 WSL 的缓存文件：先写临时文件、校验 sha256、再原子 mv。
 * 不调用任何外来路径拼接；目标与摘要都通过 `$1`/`$2` 位置参数传入。
 * `printf` 的路径是给宿主的成功回执。
 */
export const UPLOAD_SCRIPT = [
    'set -eu',
    'umask 077',
    'dir=$(dirname -- "$2")',
    'mkdir -p -- "$dir"',
    'tmp="$dir/.daemon.$$.tmp"',
    `trap 'rm -f -- "$tmp"' EXIT HUP INT TERM`,
    'cat > "$tmp"',
    'got=$(sha256sum -- "$tmp" | cut -d" " -f1)',
    'if [ "$got" != "$1" ]; then echo "dsh-exec-host-wsl: daemon digest mismatch: got $got, want $1" >&2; exit 3; fi',
    'mv -f -- "$tmp" "$2"',
    'trap - EXIT HUP INT TERM',
    `printf '%s\\n' "$2"`,
].join('\n');
/** 上传命令 argv（`--exec bash -c <刚才那个脚本>`；stdin 传 daemon 源码）。 */
export function buildUploadArgv(cfg, digest, targetPath) {
    return [...wslInvocationPrefix(cfg), '--exec', 'bash', '-c', UPLOAD_SCRIPT, SCRIPT_TAG, String(digest), String(targetPath)];
}
/**
 * 启动脚本：`$1` = relay 路径，`$2` = node 命令（默认 `node`），`$3` = daemon 路径，
 * `$4` = ripgrep 路径（可选）。`exec "$2" "$1" "$3" serve --stdio …` 在 WSL 里跑 relay，
 * relay 用同一个 `process.execPath` 起 daemon（见 exec-host-wsl-relay.ts）。
 */
export function launchScript(hasRipgrep) {
    return [
        PATH_EXPORT,
        `exec "$2" "$1" "$3" serve --stdio${hasRipgrep ? ' --ripgrep "$4"' : ''}`,
    ].join('\n');
}
/** 启动 relay（relay 再起 daemon.js serve --stdio）的 wsl.exe argv。 */
export function buildLaunchArgv(cfg, { relayPath, daemonPath, ripgrep } = {}) {
    if (!relayPath || !daemonPath)
        throw wslError('exec-host-wsl: relayPath/daemonPath 为空', 'EXEC_HOST_WSL_DAEMON_INVALID');
    const nodeCmd = typeof cfg.execHostNode === 'string' && cfg.execHostNode.trim() ? cfg.execHostNode.trim() : 'node';
    const rg = typeof ripgrep === 'string' && ripgrep.length > 0 ? ripgrep : '';
    return [
        ...wslInvocationPrefix(cfg),
        '--exec',
        'bash',
        '-c',
        launchScript(rg !== ''),
        SCRIPT_TAG,
        String(relayPath),
        nodeCmd,
        String(daemonPath),
        ...(rg ? [rg] : []),
    ];
}
/** 探一次 WSL 里可用的 POSIX ripgrep：先 `~/.local/bin/rg`（插件既有安装位置），再 PATH。 */
export function buildProbeRipgrepArgv(cfg) {
    const script = [
        PATH_EXPORT,
        `if [ -x "$HOME/.local/bin/rg" ]; then printf '%s\\n' "$HOME/.local/bin/rg"; elif command -v rg >/dev/null 2>&1; then command -v rg; fi`,
    ].join('\n');
    return [...wslInvocationPrefix(cfg), '--exec', 'bash', '-c', script, SCRIPT_TAG];
}
/** 从探测输出里取第一个 POSIX 绝对路径（忽略 Windows `.exe` 路径与空行）。 */
export function pickPosixRipgrep(stdout) {
    for (const raw of String(stdout ?? '').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line.startsWith('/'))
            continue;
        if (line.toLowerCase().endsWith('.exe'))
            continue;
        return line;
    }
    return '';
}
function readCollected(handle, stream) {
    try {
        const chunk = handle?.collected?.[stream]?.readFrom?.(0);
        return chunk && typeof chunk.text === 'string' ? chunk.text : '';
    }
    catch {
        return '';
    }
}
function safeCwd() {
    return process.env.SystemRoot || os.tmpdir();
}
/**
 * 给一次连接构造「怎么结束、结束时报什么」的 promise。与官方 SSH provider 的 describeEnd
 * 同义：**resolve 成 Error**（不是 reject），因为 registry 用 `channel.ended.then(...)` 取原因。
 */
function endedFor(handle) {
    return Promise.resolve(handle?.done).then((outcome) => {
        const stderr = readCollected(handle, 'stderr').trim();
        const how = outcome && outcome.signal ? String(outcome.signal) : `code ${outcome ? outcome.exitCode : 'unknown'}`;
        return new Error(`dsh-exec-host-wsl: wsl.exe exited with ${how}${stderr ? `: ${stderr}` : ''}`);
    }, (error) => {
        const stderr = readCollected(handle, 'stderr').trim();
        return new Error(`dsh-exec-host-wsl: wsl.exe failed: ${messageOf(error)}${stderr ? `: ${stderr}` : ''}`);
    });
}
/**
 * 构造一个 `ExecHostTransport`（鸭子类型，不 import `@deepseek-ai/dsh-exec-host`）：
 *   open(context) -> Promise<{ input, output, security:{kind:'authenticated-transport'}, ended, close }>
 *   copy 不提供：registry 会走 daemon 自带的文件复制通道。
 *
 * @param {object} options
 * @param {object} options.cfg 已 normalize 的配置（distro/wslHome/execHostNode/execHostRipgrep…）
 * @param {object} options.subprocess 宿主 subprocess 服务（resolveExecutable/spawn）
 * @param {{source:string}} [options.bundle] 测试缝：直接给 daemon 源码，不解析安装包
 * @param {string} [options.relaySource] 测试缝：直接给 relay 源码（默认读同目录构建产物）
 * @param {string[]} [options.anchors] 测试缝：模块解析锚点
 * @param {(line:string)=>void} [options.log]
 * @param {()=>string} [options.cwdFactory]
 */
export function createExecHostWslTransport(options = {}) {
    const { subprocess } = options;
    let cfg = options.cfg;
    if (!cfg || !subprocess || typeof subprocess.spawn !== 'function' || typeof subprocess.resolveExecutable !== 'function') {
        throw wslError('exec-host-wsl: 需要 subprocess 服务（resolveExecutable + spawn）', 'EXEC_HOST_WSL_UNAVAILABLE');
    }
    const log = typeof options.log === 'function' ? options.log : () => { };
    const cwdFactory = typeof options.cwdFactory === 'function' ? options.cwdFactory : safeCwd;
    /** daemon 元数据在第一次 open 时解析（显式 bundle 优先，测试用）；不在构造时碰宿主文件系统。 */
    let daemon = null;
    if (options.bundle && typeof options.bundle.source === 'string')
        daemon = parseDaemonArtifact(options.bundle.source);
    let prepared = null; // Promise<{daemonPath, ripgrep}>；失败会清空以便下次重试
    async function resolveWsl(signal) {
        try {
            return await subprocess.resolveExecutable('wsl.exe', undefined, signal);
        }
        catch (cause) {
            throw wslError(`exec-host-wsl: 本机找不到 wsl.exe（${messageOf(cause)}）。WSL2 是此执行主机的前提。`, 'EXEC_HOST_WSL_DEPENDENCY_MISSING');
        }
    }
    /** 跑一次一次性的 wsl.exe 命令，回 stdout/stderr；非 0 退出直接抛（带 stderr）。 */
    async function runOnce(argv, { input, signal, what } = {}) {
        const executable = await resolveWsl(signal);
        let handle;
        try {
            handle = subprocess.spawn({
                argv: [executable, ...argv],
                cwd: cwdFactory(),
                graceMs: GRACE_MS,
                ...(signal ? { signal } : {}),
                stdio: {
                    stdin: input === undefined ? 'ignore' : 'pipe',
                    stdout: { maxBytes: MAX_STDOUT_BYTES },
                    stderr: { maxBytes: MAX_STDERR_BYTES },
                },
            });
        }
        catch (cause) {
            throw wslError(`exec-host-wsl: 无法启动 wsl.exe（${what ?? ''}）：${messageOf(cause)}`, 'EXEC_HOST_WSL_DEPENDENCY_MISSING');
        }
        if (input !== undefined) {
            if (!handle?.stdin)
                throw wslError('exec-host-wsl: subprocess 没有提供 stdin 管道', 'EXEC_HOST_WSL_UNAVAILABLE');
            handle.stdin.on('error', () => { });
            handle.stdin.end(input);
        }
        let outcome;
        try {
            outcome = await handle.done;
        }
        catch (cause) {
            const stderr = readCollected(handle, 'stderr').trim();
            throw wslError(`exec-host-wsl: wsl.exe ${what ?? ''} 失败：${messageOf(cause)}${stderr ? `：${stderr}` : ''}`, 'EXEC_HOST_WSL_BOOTSTRAP_FAILED');
        }
        const stdout = readCollected(handle, 'stdout');
        const stderr = readCollected(handle, 'stderr').trim();
        if (!outcome || outcome.exitCode !== 0) {
            throw wslError(`exec-host-wsl: wsl.exe ${what ?? ''} 退出（${outcome?.signal ? `signal ${outcome.signal}` : `code ${outcome ? outcome.exitCode : 'unknown'}`}）${stderr ? `：${stderr}` : ''}`, 'EXEC_HOST_WSL_BOOTSTRAP_FAILED');
        }
        return { stdout, stderr };
    }
    async function prepare(signal) {
        // 多发行版：注册时可能还不知道非默认发行版的 `wslHome`（探测会拉起发行版），
        // 所以在首次连接（open）时才解析；resolveCfg 抛错/返回空家目录都让这次连接明确失败。
        if (typeof options.resolveCfg === 'function') {
            const resolved = await options.resolveCfg(signal);
            if (resolved)
                cfg = resolved;
        }
        if (!daemon) {
            daemon = findExecHostDaemon({ anchors: options.anchors });
            if (!daemon) {
                throw wslError('exec-host-wsl: 找不到与当前 DSH 匹配的 @deepseek-ai/dsh-exec-host/daemon.js（需要 DSH 0.3.0-rc.3+ 且 exec-host 已安装）。', 'EXEC_HOST_WSL_DAEMON_MISSING');
            }
        }
        const target = daemonTargetPath(cfg, daemon);
        const relaySource = typeof options.relaySource === 'string' ? options.relaySource : loadRelaySource();
        if (!relaySource) {
            throw wslError('exec-host-wsl: 找不到 exec-host-wsl-relay 脚本（安装不完整：lib/exec-host-wsl-relay.js 缺失）。', 'EXEC_HOST_WSL_RELAY_MISSING');
        }
        const relayDigest = sha256(relaySource);
        const relayTarget = relayTargetPath(cfg, relayDigest);
        // 每次连接都上传一次是浪费；但 daemon 只有 333KB，而且上传脚本是幂等+摘要校验的。
        // 缓存只在本 transport 实例（一次插件加载）内有效；WSL 重启/文件被删时第一次 open 会失败，
        // 失败后 prepared 清空，下一次 open 自动重传。
        const up = await runOnce(buildUploadArgv(cfg, daemon.digest, target), { input: Buffer.from(daemon.source, 'utf8'), signal, what: '上传 exec-host daemon' });
        const printed = String(up.stdout ?? '').trim().split(/\r?\n/).pop();
        if (printed !== target) {
            throw wslError(`exec-host-wsl: daemon 上传回执不符（期望 ${target}，得到 ${printed || '空'}）`, 'EXEC_HOST_WSL_BOOTSTRAP_FAILED');
        }
        const relayUp = await runOnce(buildUploadArgv(cfg, relayDigest, relayTarget), { input: Buffer.from(relaySource, 'utf8'), signal, what: '上传 exec-host relay' });
        const relayPrinted = String(relayUp.stdout ?? '').trim().split(/\r?\n/).pop();
        if (relayPrinted !== relayTarget) {
            throw wslError(`exec-host-wsl: relay 上传回执不符（期望 ${relayTarget}，得到 ${relayPrinted || '空'}）`, 'EXEC_HOST_WSL_BOOTSTRAP_FAILED');
        }
        let ripgrep = typeof cfg.execHostRipgrep === 'string' ? cfg.execHostRipgrep.trim() : '';
        if (!ripgrep) {
            const probe = await runOnce(buildProbeRipgrepArgv(cfg), { signal, what: '探测 ripgrep' });
            ripgrep = pickPosixRipgrep(probe.stdout);
        }
        log(`exec-host-wsl 已准备：daemon=${target}${ripgrep ? ` ripgrep=${ripgrep}` : ' ripgrep=（未找到，grep/glob 会明确失败）'}`);
        return { daemonPath: target, relayPath: relayTarget, ripgrep };
    }
    return {
        /** 打开一条到该发行版执行守护的 stdio 通道（每次 open 都是一个新守护进程）。 */
        async open(context = {}) {
            context?.signal?.throwIfAborted?.();
            if (!prepared) {
                prepared = prepare(context?.signal).catch((error) => {
                    prepared = null; // 失败不缓存，下一次连接可重试（例如 WSL 刚启动/文件被删）
                    throw error;
                });
            }
            const ready = await prepared;
            const executable = await resolveWsl(context?.signal);
            let handle;
            try {
                handle = subprocess.spawn({
                    argv: [executable, ...buildLaunchArgv(cfg, { relayPath: ready.relayPath, daemonPath: ready.daemonPath, ripgrep: ready.ripgrep })],
                    cwd: cwdFactory(),
                    graceMs: GRACE_MS,
                    stdio: {
                        stdin: 'pipe',
                        stdout: 'pipe',
                        stderr: { maxBytes: MAX_STDERR_BYTES },
                    },
                });
            }
            catch (cause) {
                throw wslError(`exec-host-wsl: 无法启动 WSL 执行守护：${messageOf(cause)}`, 'EXEC_HOST_WSL_DEPENDENCY_MISSING');
            }
            if (!handle?.stdout || !handle?.stdin) {
                try {
                    handle?.terminate?.();
                }
                catch {
                    /* ignore */
                }
                throw wslError('exec-host-wsl: subprocess 没有提供 stdio 管道，无法承载执行协议', 'EXEC_HOST_WSL_UNAVAILABLE');
            }
            const ended = endedFor(handle);
            // 帧转码：host（Electron V8）↔ WSL relay（WSL Node 的 V8）。见 exec-host-wsl-relay.ts 头。
            // registry 写入 channel.output（host V8 帧）→ toWsl 转成 JSON 帧 → wsl.exe stdin；
            // daemon → wsl.exe stdout（JSON 帧）→ fromWsl 转回 host V8 帧 → registry 读 channel.input。
            const toWsl = createV8ToNeutralFrames();
            const fromWsl = createNeutralToV8Frames();
            const stop = (error) => {
                try {
                    handle.terminate();
                }
                catch {
                    /* ignore */
                }
                if (error) {
                    try {
                        fromWsl.destroy(error);
                    }
                    catch {
                        /* ignore */
                    }
                }
            };
            toWsl.on('error', stop);
            handle.stdin.on('error', stop);
            handle.stdout.on('error', (e) => {
                try {
                    fromWsl.destroy(e);
                }
                catch {
                    /* ignore */
                }
                stop();
            });
            fromWsl.on('error', () => {
                /* registry 会因读端关闭而拒绝；这里只防止未处理 'error' 事件终止宿主进程 */
            });
            toWsl.pipe(handle.stdin);
            handle.stdout.pipe(fromWsl);
            return {
                input: fromWsl,
                output: toWsl,
                security: { kind: 'authenticated-transport' },
                ended,
                close() {
                    try {
                        toWsl.destroy();
                        fromWsl.destroy();
                    }
                    catch {
                        /* ignore */
                    }
                    try {
                        handle.terminate();
                    }
                    catch {
                        /* 已退出时忽略 */
                    }
                },
            };
        },
    };
}
/** 该配置是否派生出一个执行主机；纯函数，单测/诊断共用。 */
export function execHostRegistrationOf(cfg) {
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    if (c.execHost === false)
        return null;
    const distro = typeof c.distro === 'string' ? c.distro.trim() : '';
    if (!distro)
        return null;
    const handle = typeof c.execHostHandle === 'string' && c.execHostHandle.trim() ? c.execHostHandle.trim() : `wsl-${distro}`;
    const displayName = typeof c.execHostDisplayName === 'string' && c.execHostDisplayName.trim() ? c.execHostDisplayName.trim() : `WSL · ${distro}`;
    return { handle, displayName, distro };
}
/**
 * 为指定发行版派生一个执行主机注册。
 * `execHostHandle` / `execHostDisplayName` 只作用于配置的默认发行版；其它发行版固定
 * `wsl-<distro>` / `WSL · <distro>`（否则多台会撞同一个 handle）。
 */
export function execHostRegistrationFor(cfg, distro) {
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    if (c.execHost === false)
        return null;
    const base = typeof c.distro === 'string' ? c.distro.trim() : '';
    const name = typeof distro === 'string' && distro.trim() ? distro.trim() : base;
    if (!name)
        return null;
    if (name === base)
        return execHostRegistrationOf(c);
    return { handle: `wsl-${name}`, displayName: `WSL · ${name}`, distro: name };
}
/**
 * 本插件的全部执行主机注册：配置的默认发行版 + `distros` 里枚举到的发行版（去重、保序）。
 * @param cfg 已归一配置
 * @param distros 本机发现的发行版列表（由调用方枚举/测试注入）
 */
export function execHostRegistrationsOf(cfg, distros) {
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    if (c.execHost === false)
        return [];
    const names = [];
    const push = (value) => {
        const name = typeof value === 'string' ? value.trim() : '';
        // WSL 发行版名大小写不敏感：大小写不同的同名发行版只能注册一次，否则会撞出两个 handle。
        if (!name || names.some((existing) => existing.toLowerCase() === name.toLowerCase()))
            return;
        names.push(name);
    };
    push(c.distro);
    if (Array.isArray(distros))
        for (const d of distros)
            push(d);
    const out = [];
    for (const name of names) {
        const reg = execHostRegistrationFor(c, name);
        if (reg)
            out.push(reg);
    }
    return out;
}
/**
 * 根插件 `apply` 调用：在 `execHosts` 与 `subprocess` 两个服务可用时注册一个 WSL 执行主机。
 * 服务不存在（未启用 exec-host bundle）时静默不安装；注册失败写 startup.log，不冒泡破坏插件加载。
 * @param {object} ctx Cordis 上下文（根的或 isolate 的）
 * @param {object} config 已 normalize 的插件配置
 * @param {{log?:(line:string)=>void}} [options] 测试缝：日志（默认写 startup.log）
 */
export function installExecHostWsl(ctx, config = {}, options = {}) {
    const log = typeof options.log === 'function' ? options.log : logStartup;
    // 启动期异步发现新发行版后，index 会把它们追加进同一个 registrations 数组再调 sync() 补注册。
    let syncImpl = null;
    const api = { sync: () => { try {
            syncImpl?.();
        }
        catch { /* 补注册失败不冒泡 */ } } };
    log(`exec-host-wsl：开始安装（platform=${process.platform}，execHost=${String(config?.execHost)}，` +
        `distro=${String(config?.distro ?? '')}，hasInject=${typeof ctx?.inject === 'function'}）`);
    if (process.platform !== 'win32') {
        log('exec-host-wsl 跳过注册：非 win32 平台');
        return api;
    }
    if (!ctx || typeof ctx.inject !== 'function') {
        log('exec-host-wsl 跳过注册：ctx.inject 不可用');
        return api;
    }
    const registrations = Array.isArray(options.registrations)
        ? options.registrations
        : execHostRegistrationsOf(config, Array.isArray(options.distros) ? options.distros : []);
    if (registrations.length === 0) {
        log('exec-host-wsl 跳过注册：execHost 已关闭或 distro 为空（没有可派生的 WSL 主机 handle）');
        return api;
    }
    // 服务可能在属性上、也可能走 get()；两路都试，避免静默跳过注册。
    const serviceOf = (source, key) => {
        try {
            const value = source?.[key];
            if (value !== undefined)
                return value;
        }
        catch {
            /* 尝试 get */
        }
        try {
            return typeof source?.get === 'function' ? source.get(key) : undefined;
        }
        catch {
            return undefined;
        }
    };
    // 先只等 execHosts（它是注册宿主的核心依赖），再单独等 subprocess：两个服务分别注入更稳，
    // 不会因为其中一个上线时序导致整对依赖的注入回调永远不执行。
    ctx.inject(['execHosts'], (child) => {
        log(`exec-host-wsl：execHosts 注入回调触发（handles=${registrations.map((r) => r.handle).join(', ')}）`);
        const execHosts = serviceOf(child, 'execHosts') ?? serviceOf(ctx, 'execHosts');
        if (!execHosts || typeof execHosts.register !== 'function' || typeof execHosts.handle !== 'function') {
            log(`exec-host-wsl 跳过注册（handles=${registrations.map((r) => r.handle).join(', ')}）：execHosts 服务不可用或版本不匹配`);
            return;
        }
        const registered = new Set();
        const disposers = [];
        let waitingSubprocess = false;
        let effectInstalled = false;
        const install = (source) => {
            if (registered.size >= registrations.length)
                return true;
            const subprocess = serviceOf(source, 'subprocess') ?? serviceOf(child, 'subprocess') ?? serviceOf(ctx, 'subprocess');
            if (!subprocess) {
                if (!waitingSubprocess) {
                    waitingSubprocess = true;
                    log(`exec-host-wsl 等待 subprocess 服务（handles=${registrations.map((r) => r.handle).join(', ')}）`);
                }
                return false;
            }
            for (const registration of registrations) {
                if (!registration || typeof registration.handle !== 'string' || !registration.handle)
                    continue;
                if (registered.has(registration.handle))
                    continue;
                registered.add(registration.handle); // 先占位：构造/注册失败都是终态，不重复尝试
                // 非默认发行版的家目录在注册时未知（不能为了拿 $HOME 在启动期把所有发行版拉起来）：
                // transport 在首次 open 时经 resolveCfg 异步解析；默认发行版直接用已归一配置。
                const cfg = registration.distro === config.distro
                    ? { ...config, distro: registration.distro }
                    : { ...config, distro: registration.distro, wslHome: '' };
                let transport;
                try {
                    transport = createExecHostWslTransport({
                        cfg,
                        subprocess,
                        log,
                        ...(typeof registration.resolveCfg === 'function' ? { resolveCfg: registration.resolveCfg } : {}),
                    });
                }
                catch (e) {
                    log(`exec-host-wsl 构造失败（handle=${registration.handle}）：${messageOf(e)}`);
                    continue;
                }
                let dispose;
                try {
                    dispose = execHosts.register({ handle: execHosts.handle(registration.handle), displayName: registration.displayName }, transport);
                }
                catch (e) {
                    // handle 已被别的提供方占用 / 服务版本不匹配：明确记日志，用户可在配置里换 execHostHandle。
                    log(`exec-host-wsl 注册失败（handle=${registration.handle}）：${messageOf(e)}`);
                    continue;
                }
                if (typeof dispose === 'function')
                    disposers.push(dispose);
                log(`exec-host-wsl 已注册：handle=${registration.handle} displayName=${registration.displayName}`);
            }
            if (disposers.length > 0 && !effectInstalled && typeof child.effect === 'function') {
                effectInstalled = true;
                child.effect(() => () => {
                    for (const dispose of disposers.splice(0)) {
                        try {
                            dispose?.();
                        }
                        catch {
                            /* ignore */
                        }
                    }
                });
            }
            return true;
        };
        // 补注册：只处理追加进 registrations 的新 handle；已注册过的跳过。
        syncImpl = () => {
            if (registered.size < registrations.length)
                install(child);
        };
        if (install(child))
            return;
        ctx.inject(['subprocess'], (subChild) => {
            waitingSubprocess = false;
            if (!install(subChild)) {
                log(`exec-host-wsl 跳过注册（handles=${registrations.map((r) => r.handle).join(', ')}）：subprocess 服务不可用`);
            }
        });
    });
    return api;
}
