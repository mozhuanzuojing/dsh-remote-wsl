/**
 * 目录选择器快路径（2026-12-24）：常驻 WSL 列目录 helper。
 *  - argv 仍是 wsl.exe 直接 argv，不写临时脚本；
 *  - 多个请求复用同一个 helper 进程（不每次重起 wsl.exe+node）；
 *  - ENOENT/ENOTDIR 映射为 notfound；进程异常退出返回 helper 让上层回退单次路径；
 *  - abort 不挂死。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { buildHostDirHelperArgv, createHostDirLister, HOST_DIR_HELPER_SCRIPT } from '../src/host-dir-helper.ts';

const CFG = { distro: 'debian-u8-1', execHostNode: '' };

function fakeChild() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.stdin = new EventEmitter();
  child.written = [];
  child.stdin.write = (line) => { child.written.push(line); return true; };
  child.kill = () => { child.exitCode = 1; };
  return child;
}

test('buildHostDirHelperArgv：wsl.exe 直接 argv，node 与脚本文本独立传参', () => {
  const nodeCmd = '/opt/node with space/bin/node';
  const built = buildHostDirHelperArgv({ distro: 'debian-u8-1', execHostNode: nodeCmd });
  assert.equal(built.command, 'wsl.exe');
  assert.deepEqual(built.args.slice(0, 5), ['-d', 'debian-u8-1', '--exec', 'bash', '-c']);
  assert.equal(built.args[5], 'export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"; exec "$1" -e "$2"');
  assert.equal(built.args.includes(nodeCmd), true);
  assert.equal(built.args.includes(HOST_DIR_HELPER_SCRIPT), true);
  assert.equal(built.args.some((arg) => arg.includes('/tmp/dsh-rwsl')), false, '不写临时脚本');
});

test('createHostDirLister：多个请求复用同一 helper 进程，按 id 配对响应', async () => {
  const child = fakeChild();
  let spawns = 0;
  const lister = createHostDirLister({ spawnImpl: () => { spawns += 1; return child; }, idleMs: 60000 });
  const p1 = lister.list(CFG, '/home/g/project', {});
  const p2 = lister.list(CFG, '/home/g', {});
  assert.equal(spawns, 1, '只起一个 wsl.exe');
  assert.equal(child.written.length, 2);
  const r1 = JSON.parse(child.written[0]);
  const r2 = JSON.parse(child.written[1]);
  assert.equal(r1.path, '/home/g/project');
  assert.equal(r2.path, '/home/g');
  child.stdout.emit('data', `${JSON.stringify({ id: r2.id, ok: true, path: '/home/g', home: '/home/g', entries: [], truncated: false })}\n`);
  child.stdout.emit('data', `${JSON.stringify({ id: r1.id, ok: true, path: '/home/g/project', home: '/home/g', entries: [{ name: 'dsh1', path: '/home/g/project/dsh1', hidden: false }], truncated: false })}\n`);
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(a.ok, true);
  assert.equal(a.raw.path, '/home/g/project');
  assert.equal(a.raw.entries[0].name, 'dsh1');
  assert.equal(b.ok, true);
  assert.equal(b.raw.path, '/home/g');
  lister.dispose();
});

test('createHostDirLister：ENOENT/ENOTDIR 映射 notfound；其它错误映射 error', async () => {
  const child = fakeChild();
  const lister = createHostDirLister({ spawnImpl: () => child, idleMs: 60000 });
  const p1 = lister.list(CFG, '/nope', {});
  const p2 = lister.list(CFG, '/file', {});
  const p3 = lister.list(CFG, '/forbidden', {});
  const ids = child.written.map((line) => JSON.parse(line).id);
  child.stdout.emit('data', `${JSON.stringify({ id: ids[0], ok: false, code: 'ENOENT' })}\n`);
  child.stdout.emit('data', `${JSON.stringify({ id: ids[1], ok: false, code: 'ENOTDIR' })}\n`);
  child.stdout.emit('data', `${JSON.stringify({ id: ids[2], ok: false, code: 'EACCES', message: 'permission denied' })}\n`);
  const [a, b, c] = await Promise.all([p1, p2, p3]);
  assert.deepEqual(a, { ok: false, reason: 'notfound', detail: 'ENOENT' });
  assert.deepEqual(b, { ok: false, reason: 'notfound', detail: 'ENOTDIR' });
  assert.equal(c.ok, false);
  assert.equal(c.reason, 'error');
  assert.match(c.detail, /permission denied/);
  lister.dispose();
});

test('createHostDirLister：helper 启动失败/中途退出 ⇒ reason=helper（上层回退单次路径）', async () => {
  const child = fakeChild();
  const lister = createHostDirLister({ spawnImpl: () => child, idleMs: 60000 });
  const p = lister.list(CFG, '/home/g', {});
  child.emit('exit', 1, null);
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'helper');
  assert.match(r.detail, /helper 退出/);
  lister.dispose();
});

test('createHostDirLister：abort 立即返回 aborted，不留下挂起请求', async () => {
  const child = fakeChild();
  const lister = createHostDirLister({ spawnImpl: () => child, idleMs: 60000 });
  const c = new AbortController();
  const p = lister.list(CFG, '/home/g', { signal: c.signal });
  c.abort();
  const r = await p;
  assert.deepEqual(r, { ok: false, reason: 'aborted' });
  lister.dispose();
});
