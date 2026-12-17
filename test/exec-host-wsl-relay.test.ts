/**
 * exec-host-wsl-relay 单元：带标签 JSON 值编解码的往返 + 帧转码两条 Transform 的拼接。
 * 这里只验证「本进程 V8 → JSON → 本进程 V8」；真正的 Electron V8 ↔ WSL Node 跨版本往返由
 * `_tmp/exec-host-wsl-harness.mjs` 真机跑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { serialize, deserialize } from 'node:v8';
import {
  encodeWireValue,
  decodeWireValue,
  createV8ToNeutralFrames,
  createNeutralToV8Frames,
} from '../src/exec-host-wsl-relay.ts';

function frame(payload) {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function parseFrames(buffer) {
  const out = [];
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    const len = buffer.readUInt32BE(offset);
    out.push(buffer.subarray(offset + 4, offset + 4 + len));
    offset += 4 + len;
  }
  assert.equal(offset, buffer.length, 'no trailing partial frame');
  return out;
}

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

test('encodeWireValue/decodeWireValue：结构化克隆常见类型往返', () => {
  const protoNull = Object.create(null);
  protoNull.a = 1;
  const holey = [1, , 3]; // eslint-disable-line no-sparse-arrays
  const view = new Uint8Array(new ArrayBuffer(8), 2, 4);
  view.set([9, 8, 7, 6]);
  const err = new Error('boom');
  err.name = 'MyError';
  err.code = 'E_BOOM';
  const cases = [
    undefined, null, true, false, '', 'hello 世界', 0, 42, -3.5, -0, NaN, Infinity, -Infinity,
    12345678901234567890n,
    Buffer.from([0, 1, 2, 255]),
    new Uint8Array([1, 2, 3]),
    view,
    new Float64Array([1.5, -2.25]),
    Buffer.from('abcdef').buffer.slice(1, 4), // ArrayBuffer
    new Date('2026-12-17T03:04:05.000Z'),
    new Date(NaN),
    /a+b/gim,
    new Map([['a', 1], [{ k: 1 }, new Set([2, 'x'])]]),
    new Set([1, 'two', null]),
    err,
    new URL('https://example.com/a?b=1#c'),
    holey,
    protoNull,
    { a: 1, nested: { arr: [true, 'x', undefined, null], buf: Buffer.from('zz') }, n: -0 },
  ];
  for (const value of cases) {
    const json = JSON.stringify(encodeWireValue(value)); // 必须是 JSON 安全
    const decoded = decodeWireValue(JSON.parse(json));
    // 逐类型断言（assert.deepEqual 对 -0/NaN/Buffer 等语义足够；Date 比较时间值）
    assert.deepEqual(decoded, value, `roundtrip: ${Object.prototype.toString.call(value)}`);
  }
  // 单独钉住几个 deepEqual 可能不敏感的点
  assert.equal(Object.is(decodeWireValue(encodeWireValue(-0)), -0), true);
  assert.equal(Number.isNaN(decodeWireValue(encodeWireValue(NaN))), true);
  assert.equal(Array.isArray(holey) && !(1 in decodeWireValue(encodeWireValue(holey))), true, 'hole preserved');
  assert.equal(Object.getPrototypeOf(decodeWireValue(encodeWireValue(protoNull))), null, 'null prototype preserved');
  const decErr = decodeWireValue(encodeWireValue(err));
  assert.equal(decErr.name, 'MyError');
  assert.equal(decErr.code, 'E_BOOM');
  assert.equal(decErr.message, 'boom');
  assert.equal(decodeWireValue(encodeWireValue(view)).byteOffset, 0, 'typed view round-trips as its own bytes');
});

test('encodeWireValue：循环引用与未知原型明确失败（不静默丢字段）', () => {
  const a = {};
  a.self = a;
  assert.throws(() => encodeWireValue(a), /cyclic value/);
  class Weird { constructor() { this.x = 1; } }
  assert.throws(() => encodeWireValue(new Weird()), /unsupported object prototype/);
  assert.throws(() => encodeWireValue(() => 1), /cannot encode function/);
  assert.throws(() => decodeWireValue(['?']), /unknown neutral tag/);
});

test('帧转码 Transform：V8→JSON→V8 往返，且任意分片/合并都按长度前缀重组', async () => {
  const values = [
    { jsonrpc: '2.0', id: 1, method: 'auth', params: { mechanism: 'transport', protocol: { major: 1, minor: 0 } } },
    { text: 'x'.repeat(200000) + '中文', buf: Buffer.from([1, 2, 3]), n: 1.5, flags: [true, false, null] },
    { bytes: new Uint8Array([9, 8, 7, 6]), date: new Date('2026-01-02T03:04:05.000Z'), undef: undefined },
  ];
  const raw = Buffer.concat(values.map((v) => frame(serialize(v))));
  // 切成奇怪的碎片（1、7、3…字节），覆盖跨多个数据块的半帧
  const chunks = [];
  for (let i = 0; i < raw.length;) {
    const n = [1, 7, 3, 64, 1024][chunks.length % 5];
    chunks.push(raw.subarray(i, Math.min(raw.length, i + n)));
    i += n;
  }
  const round = await collect(
    Readable.from(chunks).pipe(createV8ToNeutralFrames()).pipe(createNeutralToV8Frames()),
  );
  const out = parseFrames(round).map((p) => deserialize(p));
  assert.equal(out.length, values.length);
  assert.deepEqual(out[0], values[0]);
  assert.equal(out[1].text, values[1].text);
  assert.deepEqual(out[1].buf, values[1].buf);
  assert.equal(out[1].n, 1.5);
  assert.deepEqual(out[1].flags, values[1].flags);
  assert.deepEqual(out[2].bytes, values[2].bytes);
  assert.equal(out[2].date.toISOString(), '2026-01-02T03:04:05.000Z');
  assert.equal('undef' in out[2], true, 'undefined property preserved');
  assert.equal(out[2].undef, undefined);

  // 中性帧中间产物确实是 JSON（可读，不是 V8 二进制）
  const neutral = await collect(Readable.from([raw]).pipe(createV8ToNeutralFrames()));
  const neutralPayload = parseFrames(neutral)[0];
  assert.deepEqual(JSON.parse(neutralPayload.toString('utf8'))[0], 'o');
});
