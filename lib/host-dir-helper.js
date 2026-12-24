/**
 * 目录选择器的 WSL 列目录通道。
 *
 * 为什么不是每次 spawn 一次 `wsl.exe + bash + node`：实测单次 640–840ms（Windows 上每次都要重新
 * 起 WSL 进程和 Node），而官方 DirectoryBrowser 每进一层还要顺序列两次（目标 + 父级），一次点击
 * 就 1.3–1.7s。这里为该发行版保留一个常驻 Node helper（wsl.exe 内的 stdin/stdout JSON 行协议），
 * 首次冷启动后每次列目录只需几十毫秒；空闲 30s 自动退出，不长期占用 WSL 资源。
 *
 * 失败透明：helper 起不来/中途退出时本次请求返回 `reason:'helper'`，由 explorer.ts 回退到原有
 * 单次 `runWslListDir` 路径（那条路有完整超时/错误文案/abort 语义）。不写临时脚本文件。
 * @module dsh-remote-wsl/host-dir-helper
 */
import { spawn } from 'node:child_process';
/** 官方目录对话框一页最多返回 1000 个目录（与官方 host directory picker 的预算一致）。 */
export const HOST_DIR_MAX_ENTRIES = 1000;
/** 宿主侧单次列目录预算（也控制首次冷启动预算）。 */
export const HOST_DIR_TIMEOUT_MS = 20000;
const HOST_DIR_HELPER_IDLE_MS = 30000;
/**
 * WSL 内常驻的只读目录扫描 helper。stdin 每行一个 `{id, path, limit}`（`{type:"exit"}` 退出），
 * stdout 每行一个 `{id, ok, path, home, entries, truncated}` 或 `{id, ok:false, code, message}`。
 * 只用 Node 内置 fs/path/os/readline；跟随目录符号链接（坏链跳过）。
 */
export const HOST_DIR_HELPER_SCRIPT = [
    "const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),readline=require('node:readline');",
    'const home=os.homedir();',
    'const rl=readline.createInterface({input:process.stdin,crlfDelay:Infinity});',
    'async function scan(req){',
    ' const p=path.resolve(String(req.path||"."));',
    ' const limit=Math.max(1,Number(req.limit)||1000);',
    ' let st;try{st=await fs.promises.stat(p)}catch(e){return {id:req.id,ok:false,code:(e&&e.code)||"ENOENT"}}',
    ' if(!st.isDirectory())return {id:req.id,ok:false,code:"ENOTDIR"};',
    ' let dirents;try{dirents=await fs.promises.readdir(p,{withFileTypes:true})}catch(e){return {id:req.id,ok:false,code:(e&&e.code)||"EIO",message:String((e&&e.message)||e)}}',
    ' const names=[];',
    ' for(const e of dirents){',
    '  let ok=e.isDirectory();',
    '  if(!ok&&e.isSymbolicLink()){try{ok=(await fs.promises.stat(path.join(p,e.name))).isDirectory()}catch{}}',
    '  if(ok)names.push(e.name);',
    ' }',
    ' names.sort((a,b)=>a<b?-1:a>b?1:0);',
    ' const truncated=names.length>limit;',
    ' const entries=names.slice(0,limit).map(name=>({name,path:path.join(p,name),hidden:name.startsWith(".")}));',
    ' return {id:req.id,ok:true,path:p,home,entries,truncated};',
    '}',
    'rl.on("line",line=>{',
    ' let req;try{req=JSON.parse(line)}catch{return}',
    ' if(!req||req.type==="exit"){process.exit(0);return}',
    ' scan(req).then(res=>{process.stdout.write(JSON.stringify(res)+"\\n")},e=>{process.stdout.write(JSON.stringify({id:req.id,ok:false,code:"EIO",message:String((e&&e.message)||e)})+"\\n")});',
    '});',
    'process.stdin.on("end",()=>process.exit(0));',
].join('');
const HOST_DIR_HELPER_BASH = 'export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"; exec "$1" -e "$2"';
/** 构造常驻 helper 的 wsl.exe argv（node 路径与脚本文本都是独立 argv，不拼 shell）。 */
export function buildHostDirHelperArgv(cfg) {
    const distro = String(cfg && cfg.distro != null ? cfg.distro : '').trim();
    if (!distro)
        throw new Error('remote-wsl: listHostDir 未解析到发行版');
    const nodeCmd = typeof cfg.execHostNode === 'string' && cfg.execHostNode.trim() ? cfg.execHostNode.trim() : 'node';
    return {
        command: 'wsl.exe',
        args: ['-d', distro, '--exec', 'bash', '-c', HOST_DIR_HELPER_BASH, 'dsh-rw-list-host-dir', nodeCmd, HOST_DIR_HELPER_SCRIPT],
    };
}
const errorText = (error) => String(error && error.message ? error.message : error);
/**
 * 创建按发行版复用的列目录 helper 池。
 * @param {object} [options] 测试缝
 * @param {Function} [options.spawnImpl] child_process.spawn 替身
 * @param {number} [options.timeoutMs] 单次请求默认预算
 * @param {number} [options.idleMs] 无请求后自动退出时间
 * @param {Function} [options.track] 生命周期跟踪（ActiveLifecycle.track）
 */
export function createHostDirLister(options = {}) {
    const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
    const timeoutDefault = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : HOST_DIR_TIMEOUT_MS;
    const idleMs = Number(options.idleMs) > 0 ? Number(options.idleMs) : HOST_DIR_HELPER_IDLE_MS;
    const track = typeof options.track === 'function' ? options.track : null;
    /** @type {Map<string, any>} */
    const helpers = new Map();
    const keyOf = (cfg) => `${String(cfg.distro)}`;
    const stop = (state) => {
        try {
            state.child.kill();
        }
        catch { /* ignore */ }
        if (helpers.get(state.key) === state)
            helpers.delete(state.key);
    };
    const armIdle = (state) => {
        if (state.dead)
            return;
        if (state.idleTimer !== null)
            clearTimeout(state.idleTimer);
        state.idleTimer = setTimeout(() => {
            state.idleTimer = null;
            if (state.dead || state.pending.size > 0)
                return;
            // 先礼后兵：发退出命令让 wsl.exe 自己结束；1s 还没退就杀进程。
            try {
                state.child.stdin.write('{"type":"exit"}\n');
            }
            catch { /* ignore */ }
            const force = setTimeout(() => stop(state), 1000);
            if (typeof force.unref === 'function')
                force.unref();
            if (helpers.get(state.key) === state)
                helpers.delete(state.key);
        }, idleMs);
        if (typeof state.idleTimer.unref === 'function')
            state.idleTimer.unref();
    };
    const spawnHelper = (key, cfg) => {
        const { command, args } = buildHostDirHelperArgv(cfg);
        const child = spawnImpl(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        const state = {
            key, child, nextId: 0, pending: new Map(), dead: false, idleTimer: null, stderr: '',
        };
        try {
            if (track)
                track(child);
        }
        catch { /* tracking is optional */ }
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        if (child.stdin && typeof child.stdin.on === 'function')
            child.stdin.on('error', () => { });
        let buffer = '';
        child.stdout.on('data', (chunk) => {
            buffer += chunk;
            let index;
            while ((index = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, index).trim();
                buffer = buffer.slice(index + 1);
                if (!line)
                    continue;
                let message;
                try {
                    message = JSON.parse(line);
                }
                catch {
                    continue;
                }
                if (!message || typeof message.id !== 'number')
                    continue;
                const finish = state.pending.get(message.id);
                if (!finish)
                    continue;
                state.pending.delete(message.id);
                finish(message);
            }
        });
        if (child.stderr && typeof child.stderr.on === 'function') {
            child.stderr.on('data', (chunk) => { state.stderr = (state.stderr + String(chunk)).slice(-8192); });
        }
        const shutdown = (reason) => {
            if (state.dead)
                return;
            state.dead = true;
            if (state.idleTimer !== null) {
                clearTimeout(state.idleTimer);
                state.idleTimer = null;
            }
            if (helpers.get(key) === state)
                helpers.delete(key);
            const detail = `${reason}${state.stderr.trim() ? ` · ${state.stderr.trim().slice(-500)}` : ''}`;
            for (const finish of [...state.pending.values()])
                finish({ ok: false, reason: 'helper', detail });
            state.pending.clear();
        };
        child.on('error', (error) => shutdown(`helper 启动失败：${errorText(error)}`));
        child.on('exit', (code, signal) => shutdown(`helper 退出（code=${String(code)} signal=${String(signal)}）`));
        helpers.set(key, state);
        return state;
    };
    const helperFor = (cfg) => {
        const key = keyOf(cfg);
        const existing = helpers.get(key);
        if (existing && !existing.dead && existing.child.exitCode === null)
            return existing;
        if (existing)
            helpers.delete(key);
        return spawnHelper(key, cfg);
    };
    /**
     * 列一层目录。
     * @param {object} cfg 已解析的配置（含 distro / execHostNode）
     * @param {string} requested WSL 内绝对路径
     * @param {{signal?: AbortSignal, timeoutMs?: number, limit?: number}} [opts]
     * @returns {Promise<{ok:true, raw:object}|{ok:false, reason:'aborted'|'timeout'|'notfound'|'error'|'helper', detail?:string}>}
     */
    const list = (cfg, requested, opts = {}) => {
        const signal = opts.signal;
        if (signal && signal.aborted)
            return Promise.resolve({ ok: false, reason: 'aborted' });
        let state;
        try {
            state = helperFor(cfg);
        }
        catch (error) {
            return Promise.resolve({ ok: false, reason: 'helper', detail: `helper 启动失败：${errorText(error)}` });
        }
        return new Promise((resolve) => {
            const id = ++state.nextId;
            let done = false;
            const cleanup = () => {
                if (signal && typeof signal.removeEventListener === 'function')
                    signal.removeEventListener('abort', onAbort);
            };
            const finish = (result) => {
                if (done)
                    return;
                done = true;
                clearTimeout(timer);
                cleanup();
                state.pending.delete(id);
                armIdle(state);
                if (result && result.ok === true) {
                    resolve({ ok: true, raw: result });
                }
                else if (result && result.reason === 'helper') {
                    resolve(result);
                }
                else if (result && (result.code === 'ENOENT' || result.code === 'ENOTDIR')) {
                    resolve({ ok: false, reason: 'notfound', detail: String(result.code) });
                }
                else {
                    resolve({ ok: false, reason: 'error', detail: String((result && (result.message || result.code)) || '未知错误') });
                }
            };
            const onAbort = () => {
                if (done)
                    return;
                done = true;
                clearTimeout(timer);
                cleanup();
                state.pending.delete(id);
                armIdle(state);
                resolve({ ok: false, reason: 'aborted' });
            };
            const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : timeoutDefault;
            const timer = setTimeout(() => {
                if (done)
                    return;
                done = true;
                cleanup();
                state.pending.delete(id);
                // 卡死的 helper 直接杀掉，下次请求会重新拉起。
                try {
                    state.child.kill();
                }
                catch { /* ignore */ }
                resolve({ ok: false, reason: 'timeout' });
            }, timeoutMs);
            if (typeof timer.unref === 'function')
                timer.unref();
            if (signal && typeof signal.addEventListener === 'function')
                signal.addEventListener('abort', onAbort, { once: true });
            state.pending.set(id, finish);
            if (state.idleTimer !== null) {
                clearTimeout(state.idleTimer);
                state.idleTimer = null;
            }
            const limit = Math.max(1, Number(opts.limit) || HOST_DIR_MAX_ENTRIES);
            try {
                state.child.stdin.write(`${JSON.stringify({ id, path: requested, limit })}\n`);
            }
            catch (error) {
                finish({ ok: false, reason: 'helper', detail: `helper 写入失败：${errorText(error)}` });
            }
        });
    };
    const dispose = () => {
        for (const state of [...helpers.values()])
            stop(state);
        helpers.clear();
    };
    return { list, dispose };
}
