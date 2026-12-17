/**
 * dsh-remote-wsl / exec-host-wsl-relay —— WSL 侧的小型 stdio 中继 + **V8 帧兼容转码**。
 *
 * ## 为什么需要它（2026-12-17 实测的硬阻塞）
 * DSH 0.3.0-rc.3 的 `dsh-exec-host` 协议帧是 `4 字节大端长度 + node:v8 serialize`（`RpcPeer`）。
 * V8 的序列化格式**不是跨引擎版本稳定的**：
 *   · DSH Desktop 的宿主进程是 Electron 的 Node 24.22.3（V8 15.2.x-electron）；
 *   · WSL 里当前符合插件 engines 的 Node 26.13.1 是 V8 14.6；
 *   · 实测 Electron 的 `v8.serialize` 产物，用 WSL Node 24.22.3 / 26.13.1 都 `deserialize` 失败
 *     （`Unable to deserialize cloned data due to invalid or unsupported version`），
 *     反方向（标准 Node → Electron）可以。官方 SSH provider 也一样会撞上——除非两端 V8 同代。
 *
 * 所以本插件在 **host ↔ daemon** 之间加了一层与业务语义无关的转码：
 *   宿主（Electron V8）──v8帧──▶ v8→JSON 中性帧 ──wsl.exe stdout──▶ WSL relay
 *   WSL relay ──JSON 解析→`v8.serialize`（WSL 的 V8）──▶ daemon.js 的 stdin
 *   反向同理。每个协议帧里的**值**被无损地转成带类型标签的 JSON 树（支持 plain object / array /
 *   Buffer / TypedArray / ArrayBuffer / Date / RegExp / Map / Set / Error 等结构化克隆类型）。
 *   传输层的长度前缀只在这里被解析和重写；协议语义一个字都不改。
 *
 * ## 边界
 * · 值必须无环（协议消息本来就是；有环会明确报错，不会静默丢字段）。
 * · 大字符串会经过 JSON 转义，内存/CPU 有额外成本；这是为「Desktop 官方 exec-host 本来跑不了」
 *   付的兼容代价。上游若改用跨版本线格式，或两端 V8 对齐，可整文件删除。
 * · 同一个文件既是 host 的转码库（被 exec-host-wsl.ts import），也是上传到 WSL 后由 Node 直接
 *   执行的 relay 入口（`process.argv[1] === 本文件` 时运行 main）。因此本文件不使用任何 TS 专属
 *   语法（上传时按 .js 执行，src 测试时 Node 的 strip-types 也能直接读）。
 *
 * @module dsh-remote-wsl/exec-host-wsl-relay
 */
import { spawn } from 'node:child_process';
import { Transform } from 'node:stream';
import { serialize, deserialize } from 'node:v8';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
/** 单帧上限（协议自身 maxFrameBytes 默认 1MiB；这是防坏帧/内存爆炸的硬上限）。 */
const MAX_FRAME_BYTES = 256 * 1024 * 1024;
function isPlainPrototype(proto) {
    return proto === null || proto === Object.prototype;
}
/**
 * 把一个 V8 结构化克隆值编码成 JSON 安全的带标签树。纯函数、可离线断言。
 * 标签：z=nil u=undefined b=bool s=string n=number N=NaN I=±Infinity M=-0 B=bigint
 * a=array h=hole o=object O=null-proto d=Buffer f=ArrayBuffer t=TypedArray/DV D=Date r=RegExp
 * m=Map e=Set x=Error U=URL
 */
export function encodeWireValue(value) {
    return encodeInner(value, new Set());
}
function encodeInner(value, seen) {
    if (value === null)
        return ['z'];
    const t = typeof value;
    if (t === 'undefined')
        return ['u'];
    if (t === 'boolean')
        return ['b', value];
    if (t === 'string')
        return ['s', value];
    if (t === 'number') {
        if (Number.isNaN(value))
            return ['N'];
        if (value === Infinity)
            return ['I', 1];
        if (value === -Infinity)
            return ['I', -1];
        if (Object.is(value, -0))
            return ['M'];
        return ['n', value];
    }
    if (t === 'bigint')
        return ['B', value.toString()];
    if (t !== 'object')
        throw new Error(`dsh-exec-host-wsl relay: cannot encode ${t}`);
    if (seen.has(value))
        throw new Error('dsh-exec-host-wsl relay: cyclic value is not supported');
    seen.add(value);
    try {
        if (Buffer.isBuffer(value))
            return ['d', value.toString('base64')];
        if (value instanceof ArrayBuffer)
            return ['f', Buffer.from(value).toString('base64')];
        if (ArrayBuffer.isView(value)) {
            const ctorName = value.constructor && value.constructor.name ? value.constructor.name : 'Uint8Array';
            const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            return ['t', ctorName, bytes.toString('base64')];
        }
        if (Array.isArray(value)) {
            const out = new Array(value.length);
            for (let i = 0; i < value.length; i += 1)
                out[i] = i in value ? encodeInner(value[i], seen) : ['h'];
            return ['a', out];
        }
        if (value instanceof Date)
            return ['D', Number.isNaN(value.getTime()) ? null : value.toISOString()];
        if (value instanceof RegExp)
            return ['r', value.source, value.flags];
        if (value instanceof Map) {
            return ['m', [...value.entries()].map(([k, v]) => [encodeInner(k, seen), encodeInner(v, seen)])];
        }
        if (value instanceof Set)
            return ['e', [...value].map((v) => encodeInner(v, seen))];
        if (value instanceof Error) {
            return ['x', String(value.name || 'Error'), String(value.message || ''), typeof value.code === 'string' ? value.code : null, typeof value.stack === 'string' ? value.stack : null];
        }
        if (value instanceof URL)
            return ['U', value.href];
        const proto = Object.getPrototypeOf(value);
        const entries = [];
        for (const k of Object.keys(value))
            entries.push([k, encodeInner(value[k], seen)]);
        // 有自定义原型的对象（协议里不该出现；Date/RegExp/Buffer/… 上面都拦了）会被降级成 plain object，
        // 但保留 null 原型与普通原型之别；未知原型直接拒绝，避免静默改变语义。
        if (proto !== null && proto !== Object.prototype && !isPlainPrototype(proto)) {
            throw new Error(`dsh-exec-host-wsl relay: unsupported object prototype ${Object.prototype.toString.call(value)}`);
        }
        return [proto === null ? 'O' : 'o', entries];
    }
    finally {
        seen.delete(value);
    }
}
/** 把带标签树还原成普通 JS 值。与 encodeWireValue 成对。 */
export function decodeWireValue(encoded) {
    if (!Array.isArray(encoded) || encoded.length === 0)
        throw new Error('dsh-exec-host-wsl relay: malformed neutral value');
    const tag = encoded[0];
    switch (tag) {
        case 'z': return null;
        case 'u': return undefined;
        case 'b': return encoded[1] === true;
        case 's': return String(encoded[1]);
        case 'n': return Number(encoded[1]);
        case 'N': return NaN;
        case 'I': return encoded[1] < 0 ? -Infinity : Infinity;
        case 'M': return -0;
        case 'B': return BigInt(String(encoded[1]));
        case 'd': return Buffer.from(String(encoded[1]), 'base64');
        case 'f': {
            const b = Buffer.from(String(encoded[1]), 'base64');
            return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        }
        case 't': {
            const name = String(encoded[1]);
            const b = Buffer.from(String(encoded[2]), 'base64');
            const copy = new Uint8Array(b.length);
            copy.set(b);
            if (name === 'DataView')
                return new DataView(copy.buffer);
            const Ctor = typeof globalThis[name] === 'function' ? globalThis[name] : Uint8Array;
            try {
                return new Ctor(copy.buffer);
            }
            catch {
                return copy;
            }
        }
        case 'D': return encoded[1] === null ? new Date(NaN) : new Date(String(encoded[1]));
        case 'r': return new RegExp(String(encoded[1]), String(encoded[2] || ''));
        case 'm': return new Map((encoded[1] || []).map(([k, v]) => [decodeWireValue(k), decodeWireValue(v)]));
        case 'e': return new Set((encoded[1] || []).map((v) => decodeWireValue(v)));
        case 'x': {
            const err = new Error(String(encoded[2] || ''));
            if (typeof encoded[1] === 'string')
                err.name = encoded[1];
            if (typeof encoded[3] === 'string')
                err.code = encoded[3];
            if (typeof encoded[4] === 'string')
                err.stack = encoded[4];
            return err;
        }
        case 'U': return new URL(String(encoded[1]));
        case 'a': {
            const arr = new Array((encoded[1] || []).length);
            const items = encoded[1] || [];
            for (let i = 0; i < items.length; i += 1) {
                if (items[i] && items[i][0] === 'h')
                    continue;
                arr[i] = decodeWireValue(items[i]);
            }
            return arr;
        }
        case 'o': {
            const obj = {};
            for (const [k, v] of encoded[1] || [])
                obj[String(k)] = decodeWireValue(v);
            return obj;
        }
        case 'O': {
            const obj = Object.create(null);
            for (const [k, v] of encoded[1] || [])
                obj[String(k)] = decodeWireValue(v);
            return obj;
        }
        default: throw new Error(`dsh-exec-host-wsl relay: unknown neutral tag ${String(tag)}`);
    }
}
function frameBytes(payload) {
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(payload.length, 0);
    return [header, payload];
}
/**
 * 通用帧转码 Transform：输入 `4B BE len + source(payload)`，输出 `4B BE len + convert(payload)`。
 * 一次 _transform 可能包含多帧（网络合并）或半帧（分片），用 buf 累加。
 */
function createFrameTranscoder(convert, sameTag) {
    let buf = Buffer.alloc(0);
    return new Transform({
        transform(chunk, _enc, cb) {
            try {
                buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk]);
                let offset = 0;
                const outputs = [];
                while (buf.length - offset >= 4) {
                    const len = buf.readUInt32BE(offset);
                    if (len > MAX_FRAME_BYTES)
                        throw new Error(`dsh-exec-host-wsl relay: frame too large (${len} > ${MAX_FRAME_BYTES})`);
                    if (buf.length - offset - 4 < len)
                        break;
                    const payload = buf.subarray(offset + 4, offset + 4 + len);
                    const converted = convert(payload);
                    if (sameTag)
                        outputs.push(converted);
                    else
                        outputs.push(...frameBytes(converted));
                    offset += 4 + len;
                }
                if (offset > 0)
                    buf = Buffer.from(buf.subarray(offset));
                for (const out of outputs)
                    this.push(out);
                cb();
            }
            catch (e) {
                cb(e);
            }
        },
    });
}
/** 宿主侧（或 relay 的 daemon 出口）：V8 帧 → 中性 JSON 帧。 */
export function createV8ToNeutralFrames() {
    return createFrameTranscoder((payload) => {
        const value = deserialize(payload);
        return Buffer.from(JSON.stringify(encodeWireValue(value)), 'utf8');
    }, false);
}
/** 宿主侧（或 relay 的 daemon 入口）：中性 JSON 帧 → 本进程 V8 的 V8 帧。 */
export function createNeutralToV8Frames() {
    return createFrameTranscoder((payload) => {
        const value = decodeWireValue(JSON.parse(payload.toString('utf8')));
        return serialize(value);
    }, false);
}
/**
 * WSL 侧 relay 主入口：`node relay.js <daemon.js> serve --stdio [--ripgrep <abs>]`。
 * 以同一 `process.execPath` 启动 daemon；stdin/stdout 做中性帧 ↔ V8 帧转码；stderr 直通。
 * 退出码跟随 daemon；信号跟随。只在被直接执行时运行（被 host import 时为 no-op）。
 */
function runRelayMain() {
    const daemonArgs = process.argv.slice(2);
    if (daemonArgs.length === 0) {
        process.stderr.write('dsh-exec-host-wsl relay: usage: relay.js <daemon.js> serve --stdio [--ripgrep <path>]\n');
        process.exit(2);
    }
    const child = spawn(process.execPath, daemonArgs, { stdio: ['pipe', 'pipe', 'inherit'] });
    const toChild = createNeutralToV8Frames();
    const toStdout = createV8ToNeutralFrames();
    const fail = (error) => {
        try {
            process.stderr.write(`dsh-exec-host-wsl relay: ${error && error.stack ? error.stack : String(error)}\n`);
        }
        catch {
            /* ignore */
        }
        try {
            child.kill();
        }
        catch {
            /* ignore */
        }
        process.exitCode = 1;
    };
    process.stdin.on('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    toChild.on('error', fail);
    toStdout.on('error', fail);
    process.stdout.on('error', fail);
    child.on('error', fail);
    process.stdin.pipe(toChild).pipe(child.stdin);
    child.stdout.pipe(toStdout).pipe(process.stdout);
    let exitCode = 1;
    let exitSignal = null;
    child.on('close', (code, signal) => {
        exitCode = code === null ? 1 : code;
        exitSignal = signal;
        try {
            process.stdin.destroy();
        }
        catch {
            /* ignore */
        }
        // process.stdout.write 的回调在本进程此前排队的 stdout 写入全部 flush 后触发。
        process.stdout.write('', () => {
            if (exitSignal) {
                try {
                    process.kill(process.pid, exitSignal);
                }
                catch {
                    process.exit(exitCode);
                }
            }
            else {
                process.exit(exitCode);
            }
        });
    });
}
// 直接执行（argv[1] 就是本文件）时进入 relay 主循环；被 host import 时什么都不做。
try {
    if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
        runRelayMain();
}
catch {
    /* argv[1] 不存在等极端情况：不启动 relay */
}
