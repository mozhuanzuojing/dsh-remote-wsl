/**
 * client-host-aware：可见路径 ↔ WSL 主机路径映射、远端 FileSystem 适配、changes 轮询、
 * workspaceFiles 包装（代理 this）与搜索子进程改写。不启动真实 DSH/WSL。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  createRemoteWorkspaceFs,
  createWslRipgrepSubprocess,
  findOfficialCordisModule,
  findOfficialFsHostModule,
  isNotFoundFsError,
  isTooLargeFsError,
  mapVisiblePathToHost,
  relativeUnderVisible,
  remoteWorkspaceChanges,
  resolveRemoteWorkspace,
  visiblePathFromHost,
  wrapWorkspaceFilesService,
} from '../src/client-host-aware.ts';

const UNC_ROOT = '\\\\wsl.localhost\\Debian\\home\\g\\project';
const HOST_ROOT = '/home/g/project';

test('path mapping：UNC/混合斜杠/可见本地根都映射到 hostRoot', () => {
  const base = { visibleRoot: UNC_ROOT, hostRoot: HOST_ROOT, distro: 'Debian' };
  assert.equal(mapVisiblePathToHost('\\\\wsl.localhost\\Debian\\home\\g\\project\\src\\a.ts', base), '/home/g/project/src/a.ts');
  assert.equal(mapVisiblePathToHost('\\\\wsl.localhost\\Debian\\home\\g\\project/src/a.ts', base), '/home/g/project/src/a.ts');
  assert.equal(mapVisiblePathToHost('src/a.ts', base), 'src/a.ts');
  assert.equal(mapVisiblePathToHost('/etc/hosts', base), '/etc/hosts');
  assert.equal(mapVisiblePathToHost('D:\\data\\x.txt', base), '/mnt/d/data/x.txt');

  const local = { visibleRoot: 'D:\\work', hostRoot: '/home/g/project', distro: 'Debian' };
  assert.equal(mapVisiblePathToHost('D:\\work\\src\\a.ts', local), '/home/g/project/src/a.ts');
  assert.equal(mapVisiblePathToHost('D:\\work/src/a.ts', local), '/home/g/project/src/a.ts');
  // 同一发行版的 UNC 绝对路径（预览外部文件时）仍可映射。
  assert.equal(mapVisiblePathToHost('\\\\wsl.localhost\\Debian\\home\\g\\other.txt', local), '/home/g/other.txt');
});

test('path mapping：远端路径回到可见路径（保持根风格；外部路径回 UNC）', () => {
  assert.equal(visiblePathFromHost('/home/g/project/src/a.ts', { visibleRoot: UNC_ROOT, hostRoot: HOST_ROOT, distro: 'Debian' }), '\\\\wsl.localhost\\Debian\\home\\g\\project\\src\\a.ts');
  assert.equal(visiblePathFromHost('/home/g/project/src/a.ts', { visibleRoot: 'D:\\work', hostRoot: HOST_ROOT, distro: 'Debian' }), 'D:\\work\\src\\a.ts');
  assert.equal(visiblePathFromHost('/etc/hosts', { visibleRoot: 'D:\\work', hostRoot: HOST_ROOT, distro: 'Debian' }), '\\\\wsl.localhost\\Debian\\etc\\hosts');
  assert.equal(relativeUnderVisible('D:\\work', 'D:/work/src'), 'src');
  assert.equal(relativeUnderVisible('D:\\work', 'D:\\workshop\\x'), undefined);
});

function fakeHostOps(calls = []) {
  const target = (p) => ({ targetKey: `handle\0${p}`, displayPath: p, real: p });
  const files = {
    '/home/g/project': { type: 'directory', version: 'd1' },
    '/home/g/project/src/a.ts': { type: 'file', version: 'v1', size: 5 },
  };
  return {
    async resolve(p, opts = {}) {
      calls.push({ op: 'resolve', p, opts });
      const full = p.startsWith('/') ? p : `${opts.cwd ?? ''}/${p}`.replace(/\/+/g, '/');
      return target(full);
    },
    async stat(t, signal) {
      calls.push({ op: 'stat', p: t.displayPath });
      return files[t.displayPath];
    },
    async lstat(p, opts = {}, signal) {
      calls.push({ op: 'lstat', p, opts });
      const full = p.startsWith('/') ? p : `${opts.cwd ?? ''}/${p}`.replace(/\/+/g, '/');
      return files[full] ?? undefined;
    },
    async listDir(t, signal) {
      calls.push({ op: 'listDir', p: t.displayPath });
      return [
        { name: 'a.ts', type: 'file', size: 5, version: 'v1', target: target('/home/g/project/src/a.ts') },
      ];
    },
    async readText(t, signal) { return 'hello'; },
    async readBytes(t, signal, maxBytes) { return new Uint8Array([104, 105]); },
    async streamText(t, signal) { return (async function* () { yield 'hello'; })(); },
    async readRegular(p, opts = {}, signal) { return { status: 'file', target: target('/home/g/project/src/a.ts'), info: { type: 'file', version: 'v1', size: 5 }, content: 'hello' }; },
  };
}

test('createRemoteWorkspaceFs：操作传给远端时映射 cwd/path，返回 target/processPath 使用可见路径空间', async () => {
  const calls = [];
  const ops = fakeHostOps(calls);
  const fs = createRemoteWorkspaceFs({ ops, visibleRoot: 'D:\\work', hostRoot: HOST_ROOT, distro: 'Debian' });

  const root = await fs.resolve('D:\\work', { signal: new AbortController().signal });
  assert.ok(root);
  const t = await fs.resolve('src\\a.ts', { cwd: 'D:\\work' });
  assert.equal(t.displayPath, 'D:\\work\\src\\a.ts');
  assert.equal(fs.processPath(t), 'D:\\work\\src\\a.ts');
  assert.equal(calls[0].p, '/home/g/project');
  assert.equal(calls[1].p, 'src/a.ts');
  assert.equal(calls[1].opts.cwd, '/home/g/project');

  const info = await fs.stat(t);
  assert.equal(info.version, 'v1');
  const children = await fs.listDir(root);
  assert.equal(children[0].target.displayPath, 'D:\\work\\src\\a.ts');
  assert.equal(fs.contains(root, t), true);
  assert.match(fs.fileUrl(t), /^file:\/\/\/D:\/work\/src\/a\.ts$/);
  assert.equal(await fs.readText(t), 'hello');
  const chunks = [];
  for await (const chunk of await fs.streamText(t)) chunks.push(chunk);
  assert.deepEqual(chunks, ['hello']);
  assert.equal((await fs.readBytes(t, undefined, 10)).length, 2);
  assert.deepEqual([...(await fs.readByteRange(t, { offset: 0, length: 2 }, undefined))], [104, 105]);
  const regular = await fs.readRegular('src/a.ts', { cwd: 'D:\\work' });
  assert.equal(regular.target.displayPath, 'D:\\work\\src\\a.ts');
});

test('remoteWorkspaceChanges：ready 后用 stat 版本轮询产出 change/absent', async () => {
  let info = { type: 'file', version: 'v1' };
  const fakeFs = {
    async resolve() { return {}; },
    async stat() { return info; },
    processPath() { return 'D:\\work\\a.ts'; },
  };
  const ac = new AbortController();
  const it = remoteWorkspaceChanges(fakeFs, 'D:\\work', 'D:\\work\\a.ts', ac.signal, 2)[Symbol.asyncIterator]();
  assert.deepEqual((await it.next()).value, { kind: 'ready' });
  info = { type: 'file', version: 'v2' };
  const changed = await it.next();
  assert.deepEqual(changed.value, { kind: 'change', change: { absolutePath: 'D:\\work\\a.ts', version: 'v2' } });
  info = undefined;
  const absent = await it.next();
  assert.deepEqual(absent.value, { kind: 'change', change: { absolutePath: 'D:\\work\\a.ts', absent: true } });
  ac.abort();
  assert.equal((await it.next()).done, true);
});

test('remoteWorkspaceChanges：stat 的权限/连接错误不能被伪装成 absent', async () => {
  let mode = 'initial';
  const err = Object.assign(new Error('denied'), { code: 'EACCES' });
  const rejecting = {
    async resolve() { return {}; },
    async stat() { if (mode === 'initial') throw err; return { type: 'file', version: 'v1' }; },
    processPath() { return 'D:\\work\\a.ts'; },
  };
  await assert.rejects(async () => {
    const it = remoteWorkspaceChanges(rejecting, 'D:\\work', 'D:\\work\\a.ts', new AbortController().signal, 2)[Symbol.asyncIterator]();
    await it.next();
  }, (e) => e === err);

  let calls = 0;
  const afterReady = {
    async resolve() { return {}; },
    async stat() { calls += 1; if (calls === 1) return { type: 'file', version: 'v1' }; throw err; },
    processPath() { return 'D:\\work\\a.ts'; },
  };
  const it = remoteWorkspaceChanges(afterReady, 'D:\\work', 'D:\\work\\a.ts', new AbortController().signal, 2)[Symbol.asyncIterator]();
  assert.deepEqual((await it.next()).value, { kind: 'ready' });
  await assert.rejects(() => it.next(), (e) => e === err);
  assert.equal(isNotFoundFsError(Object.assign(new Error(), { code: 'FS_NOT_FOUND' })), true);
  assert.equal(isNotFoundFsError(err), false);

  const ops = fakeHostOps();
  ops.stat = async () => { throw err; };
  const fs = createRemoteWorkspaceFs({ ops, visibleRoot: 'D:\\work', hostRoot: HOST_ROOT, distro: 'Debian' });
  await assert.rejects(() => fs.watch('D:\\work', () => {}, undefined), (e) => e === err);
});

test('remoteWorkspaceChanges / watch：目录内已有子文件 version 变化也会触发刷新', async () => {
  let childVersion = 'v1';
  const fakeFs = {
    async resolve() { return {}; },
    async stat() { return { type: 'directory', version: 'dir-v1' }; },
    async listDir() { return [{ name: 'a.ts', type: 'file', version: childVersion }]; },
    processPath() { return 'D:\\work'; },
  };
  const ac = new AbortController();
  const it = remoteWorkspaceChanges(fakeFs, 'D:\\work', 'D:\\work', ac.signal, 2)[Symbol.asyncIterator]();
  assert.deepEqual((await it.next()).value, { kind: 'ready' });
  childVersion = 'v2';
  const changed = await it.next();
  assert.equal(changed.value.kind, 'change');
  assert.equal(changed.value.change.version, 'dir-v1');
  ac.abort();
  assert.equal((await it.next()).done, true);

  let listVersion = 'v1';
  let fire;
  const changedEvent = new Promise((resolve) => { fire = resolve; });
  const ops = fakeHostOps();
  ops.stat = async () => ({ type: 'directory', version: 'd1' });
  ops.listDir = async () => [{ name: 'a.ts', type: 'file', version: listVersion, target: { targetKey: 'x', displayPath: '/home/g/project/a.ts' } }];
  const fs = createRemoteWorkspaceFs({ ops, visibleRoot: 'D:\\work', hostRoot: HOST_ROOT, distro: 'Debian', pollMs: 2 });
  const root = await fs.resolve('D:\\work');
  const stop = await fs.watch(root, () => fire(), new AbortController().signal);
  listVersion = 'v2';
  await changedEvent;
  stop();
});

test('createRemoteWorkspaceFs.readByteRange：只读官方 ops，权限/超限错误原样抛出（无 daemon 回退）', async () => {
  const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
  const calls = [];
  const ops = fakeHostOps(calls);
  ops.readBytes = async () => { throw denied; };
  const fs = createRemoteWorkspaceFs({ ops, visibleRoot: 'D:\\work', hostRoot: HOST_ROOT, distro: 'Debian' });
  const t = await fs.resolve('src\\a.ts', { cwd: 'D:\\work' });
  await assert.rejects(() => fs.readByteRange(t, { offset: 0, length: 2 }, undefined), (e) => e === denied);
  assert.equal(isTooLargeFsError(Object.assign(new Error(), { code: 'FS_TOO_LARGE' })), true);
  const tooLarge = Object.assign(new Error('too large'), { code: 'FS_TOO_LARGE' });
  ops.readBytes = async () => { throw tooLarge; };
  await assert.rejects(() => fs.readByteRange(t, { offset: 0, length: 2 }, undefined), (e) => e === tooLarge);
});

test('wrapWorkspaceFilesService：选主机时用远端 fs 执行原始方法（含内部 helper 的 this），未选时走原服务', async () => {
  const localFs = {
    async resolve(p, opts) { return { targetKey: 'local', displayPath: p }; },
    async stat() { return { type: 'file', version: 'local-v' }; },
    processPath(t) { return t.displayPath; },
    async readText() { return 'LOCAL'; },
  };
  const service = {
    ctx: { fs: localFs, get: () => undefined },
    async read(scope, p) {
      const t = await this.ctx.fs.resolve(p, { cwd: scope.workspaceRoot });
      return { text: await this.ctx.fs.readText(t), absolutePath: this.ctx.fs.processPath(t) };
    },
    helper() { return this.ctx.fs.processPath('h'); },
  };
  const ops = fakeHostOps();
  const remoteFs = createRemoteWorkspaceFs({ ops, visibleRoot: 'D:\\work', hostRoot: HOST_ROOT, distro: 'Debian' });
  const remote = { fs: remoteFs, subprocess: {}, visibleRoot: 'D:\\work' };
  const restore = wrapWorkspaceFilesService(service, async (scope) => (scope.sessionId === 'wsl1' ? remote : undefined));
  assert.equal((await service.read({ sessionId: 'wsl1', workspaceRoot: 'D:\\work' }, 'src/a.ts')).text, 'hello');
  assert.equal((await service.read({ sessionId: 'wsl1', workspaceRoot: 'D:\\work' }, 'src/a.ts')).absolutePath, 'D:\\work\\src\\a.ts');
  assert.equal((await service.read({ sessionId: 'local', workspaceRoot: 'D:\\work' }, 'src/a.ts')).text, 'LOCAL');
  restore();
});

test('wrapWorkspaceFilesService：changes 在远端走轮询流，本地走原 changes', async () => {
  const service = {
    ctx: { fs: {}, get: () => undefined },
    async *changes(scope) { yield { kind: 'local' }; },
  };
  let info = { type: 'file', version: 'v1' };
  const remoteFs = { async resolve() { return {}; }, async stat() { return info; }, processPath() { return 'D:\\work\\a'; } };
  const restore = wrapWorkspaceFilesService(service, async (scope) => (scope.sessionId === 'wsl1' ? { fs: remoteFs, visibleRoot: 'D:\\work', pollMs: 2 } : undefined));
  const ac = new AbortController();
  const gen = service.changes({ sessionId: 'wsl1', workspaceRoot: 'D:\\work' }, 'D:\\work\\a', ac.signal)[Symbol.asyncIterator]();
  assert.equal((await gen.next()).value.kind, 'ready');
  info = { type: 'file', version: 'v2' };
  assert.equal((await gen.next()).value.change.version, 'v2');
  ac.abort();
  assert.equal((await gen.next()).done, true);
  const local = service.changes({ sessionId: 'local', workspaceRoot: 'D:\\work' }, 'D:\\work\\a', new AbortController().signal)[Symbol.asyncIterator]();
  assert.deepEqual((await local.next()).value, { kind: 'local' });
  restore();
});

test('wrapWorkspaceFilesService：rawOf 提供的 raw service 才承载远端 helper 上下文', async () => {
  const localFs = { async resolve(p) { return { displayPath: p }; }, async readText() { return 'LOCAL'; }, processPath(t) { return t.displayPath; } };
  const raw = {
    ctx: { fs: localFs, get: () => undefined },
    async read(scope, p) { return { via: 'raw', text: await this.ctx.fs.readText(await this.ctx.fs.resolve(p)) }; },
  };
  const traceableLike = {
    ctx: raw.ctx,
    async read() { throw new Error('traceable shadow should not be called for remote session'); },
  };
  const ops = fakeHostOps();
  const remoteFs = createRemoteWorkspaceFs({ ops, visibleRoot: 'D:\\work', hostRoot: HOST_ROOT, distro: 'Debian' });
  const restore = wrapWorkspaceFilesService(traceableLike, async (scope) => (scope.sessionId === 'wsl1' ? { fs: remoteFs, subprocess: {}, visibleRoot: 'D:\\work' } : undefined), { rawOf: () => raw });
  assert.deepEqual(await traceableLike.read({ sessionId: 'wsl1', workspaceRoot: 'D:\\work' }, 'src/a.ts'), { via: 'raw', text: 'hello' });
  restore();
});

test('createWslRipgrepSubprocess：把 Windows rg argv 改写为 wsl.exe + bash 内的 rg，并保留 stdout/collected stderr', async () => {
  const calls = [];
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  const fakeSpawn = (exe, argv, opts) => { calls.push({ exe, argv, opts }); return child; };
  const sub = createWslRipgrepSubprocess({ distro: 'Debian', visibleRoot: 'D:\\work', hostRoot: HOST_ROOT, wslExe: 'wsl.exe', spawnImpl: fakeSpawn });
  const handle = sub.spawn({
    argv: ['C:\\pkg\\rg.exe', '--no-config', '--files', '--null', '--path-separator=/'],
    cwd: 'D:\\work',
    stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: 65536 } },
    signal: new AbortController().signal,
  });
  assert.equal(calls[0].exe, 'wsl.exe');
  const i = calls[0].argv.indexOf('dsh-rg');
  assert.ok(i > 0);
  assert.deepEqual(calls[0].argv.slice(i + 1), ['--no-config', '--files', '--null', '--path-separator=/']);
  assert.ok(calls[0].argv.includes('--cd'));
  assert.equal(calls[0].argv[calls[0].argv.indexOf('--cd') + 1], '/home/g/project');
  child.stderr.emit('data', 'oops');
  child.emit('close', 2, null);
  const outcome = await handle.done;
  assert.equal(outcome.exitCode, 2);
  assert.equal(handle.collected.stderr.readFrom(0).text, 'oops');
  await handle.waitForExit();
});

test('createWslRipgrepSubprocess：stderr 上限跟随调用方 maxBytes', async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  const sub = createWslRipgrepSubprocess({ distro: 'Debian', visibleRoot: 'D:\\work', hostRoot: HOST_ROOT, wslExe: 'wsl.exe', spawnImpl: () => child });
  const handle = sub.spawn({
    argv: ['rg.exe', '--files'],
    cwd: 'D:\\work',
    stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: 4 } },
    signal: new AbortController().signal,
  });
  child.stderr.emit('data', 'abcdef');
  assert.equal(handle.collected.stderr.readFrom().text, 'cdef');
  child.emit('close', 0, null);
  await handle.done;
});

test('findOfficialFsHostModule：逐个锚点解析，失败返回 null', () => {
  const tried = [];
  assert.equal(findOfficialFsHostModule({ anchors: ['a', 'b'], resolveModule: (a) => { tried.push(a); if (a === 'b') return 'X:/fs.js'; throw new Error('no'); } }), 'X:/fs.js');
  assert.deepEqual(tried, ['a', 'b']);
  assert.equal(findOfficialFsHostModule({ anchors: ['a'], resolveModule: () => { throw new Error('no'); } }), null);
});

test('findOfficialCordisModule：逐个锚点解析，失败返回 null', () => {
  assert.equal(findOfficialCordisModule({ anchors: ['x'], resolveModule: () => 'X:/cordis.js' }), 'X:/cordis.js');
  assert.equal(findOfficialCordisModule({ anchors: ['x'], resolveModule: () => { throw new Error('no'); } }), null);
});

test('resolveRemoteWorkspace：live session 用 workingDirectory.host/get', async () => {
  const session = { id: 'live-1' };
  const target = await resolveRemoteWorkspace({
    scope: { sessionId: 'live-1', workspaceRoot: '\\\\wsl.localhost\\Debian\\home\\g\\project' },
    sessions: { get: (id) => (id === 'live-1' ? session : undefined) },
    workingDirectory: {
      host: (s) => (s === session ? { id: 'wsl-Debian', cwd: '/home/g/project' } : undefined),
      get: () => '\\\\wsl.localhost\\Debian\\home\\g\\project',
    },
    handle: 'wsl-Debian',
    distro: 'Debian',
  });
  assert.deepEqual(target, { visibleRoot: '\\\\wsl.localhost\\Debian\\home\\g\\project', hostRoot: '/home/g/project', distro: 'Debian' });
});

test('resolveRemoteWorkspace：非本插件 host / 无 host 返回 undefined', async () => {
  const session = {};
  assert.equal(await resolveRemoteWorkspace({
    scope: { sessionId: 's', workspaceRoot: 'D:\\work' },
    sessions: { get: () => session },
    workingDirectory: { host: () => ({ id: 'ssh-other', cwd: '/srv' }), get: () => 'D:\\work' },
    handle: 'wsl-Debian', distro: 'Debian',
  }), undefined);
  assert.equal(await resolveRemoteWorkspace({
    scope: { sessionId: 's', workspaceRoot: 'D:\\work' },
    sessions: { get: () => session },
    workingDirectory: { host: () => undefined, get: () => 'D:\\work' },
    handle: 'wsl-Debian', distro: 'Debian',
  }), undefined);
});

test('resolveRemoteWorkspace：冷会话（不在 sessions 活表）从持久化 header + 投影缓存读主机', async () => {
  const calls = [];
  const target = await resolveRemoteWorkspace({
    scope: { sessionId: 'cold-1', workspaceRoot: '\\\\wsl.localhost\\Debian\\home\\g\\project' },
    sessions: { get: () => undefined },
    workingDirectory: { host: () => { throw new Error('should not use live session'); }, get: () => undefined },
    sessionPersistence: {
      async stat(id, opts) {
        calls.push({ id, opts });
        return { header: { id, cwd: '\\\\wsl.localhost\\Debian\\home\\g\\project' } };
      },
    },
    sessionProjections: {
      getProjectionsFromCache(header, keys) {
        assert.deepEqual(keys, ['workingDirectoryHost', 'workingDirectory']);
        return { values: { workingDirectoryHost: { id: 'wsl-Debian', cwd: '/home/g/restored' }, workingDirectory: '\\\\wsl.localhost\\Debian\\home\\g\\project' } };
      },
    },
    handle: 'wsl-Debian', distro: 'Debian',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'cold-1');
  assert.deepEqual(target, {
    visibleRoot: '\\\\wsl.localhost\\Debian\\home\\g\\project',
    hostRoot: '/home/g/restored',
    distro: 'Debian',
  });
});

test('resolveRemoteWorkspace：冷会话没有缓存主机投影时不接管（返回 undefined）', async () => {
  const target = await resolveRemoteWorkspace({
    scope: { sessionId: 'cold-2', workspaceRoot: 'D:\\work' },
    sessions: { get: () => undefined },
    workingDirectory: {},
    sessionPersistence: { async stat() { return { header: { id: 'cold-2', cwd: 'D:\\work' } }; } },
    sessionProjections: { getProjectionsFromCache: () => ({ values: {} }) },
    handle: 'wsl-Debian', distro: 'Debian',
  });
  assert.equal(target, undefined);
});
