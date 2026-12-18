/**
 * remote-changes：让官方 workspaceChanges 捕获 WSL exec-host 文件编辑的两处包装
 * （fs.processPath 把远端 targetKey 映射为 UNC；tools/pre-execute 临时隐藏 exec.host）。
 * 不启动真实 DSH/WSL。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  installRemoteFileCapture,
  remoteTargetUnc,
  wrapRemoteProcessPath,
} from '../src/remote-changes.ts';

const HANDLE = 'wsl-Debian';
const DISTRO = 'Debian';
const CFG = { distro: DISTRO, wslHome: '/home/g', cwd: '/home/g' };

test('remoteTargetUnc：只映射本插件 handle 的 ExecHostFiles targetKey 为 UNC', () => {
  assert.equal(
    remoteTargetUnc({ targetKey: `${HANDLE}\0/home/g/project/src/a.ts` }, HANDLE, DISTRO),
    '\\\\wsl.localhost\\Debian\\home\\g\\project\\src\\a.ts',
  );
  assert.equal(remoteTargetUnc({ targetKey: 'D:\\work\\a.ts' }, HANDLE, DISTRO), undefined);
  assert.equal(remoteTargetUnc({ targetKey: 'wsl-Other\0/home/g/a.ts' }, HANDLE, DISTRO), undefined);
  assert.equal(remoteTargetUnc({ targetKey: `${HANDLE}\0relative` }, HANDLE, DISTRO), undefined);
  assert.equal(remoteTargetUnc({ targetKey: `${HANDLE}\0/home/g/a.ts` }, HANDLE, ''), undefined);
  assert.equal(remoteTargetUnc(undefined, HANDLE, DISTRO), undefined);
});

test('wrapRemoteProcessPath：远端 target 变 UNC，本地 target 原样；restore 后全部原样', () => {
  const service = { processPath(target) { return String(target.targetKey); } };
  const original = service.processPath;
  const restore = wrapRemoteProcessPath(service, { handle: HANDLE, distro: DISTRO });
  assert.equal(
    service.processPath({ targetKey: `${HANDLE}\0/home/g/project/a.ts` }),
    '\\\\wsl.localhost\\Debian\\home\\g\\project\\a.ts',
  );
  assert.equal(service.processPath({ targetKey: 'D:\\work\\a.ts' }), 'D:\\work\\a.ts');
  assert.equal(service.processPath('plain-string'), 'undefined');
  restore();
  assert.equal(service.processPath, original);
  assert.equal(service.processPath({ targetKey: `${HANDLE}\0/home/g/a.ts` }), `${HANDLE}\0/home/g/a.ts`);
});

function fakeCtx() {
  const handlers = [];
  const effects = [];
  const ctx = {
    inject(keys, cb) {
      cb({
        get: (k) => (k === 'fs' ? ctx.fs : k === 'workspaceChanges' ? ctx.changes : undefined),
        effect: (fn) => effects.push(fn),
      });
    },
    on(event, fn, opts) {
      handlers.push({ event, fn, opts });
      return () => { handlers.length = 0; };
    },
  };
  return { ctx, handlers, effects };
}

test('installRemoteFileCapture：pre-execute 期间只对本插件 host 隐藏 exec.host，next 后恢复；fs.processPath 变 UNC', async () => {
  const fsService = { processPath(target) { return String(target.targetKey); } };
  const { ctx, handlers, effects } = fakeCtx();
  ctx.fs = fsService;
  ctx.changes = {};
  const logs = [];
  const dispose = installRemoteFileCapture(ctx, CFG, { log: (m) => logs.push(m) });
  assert.equal(handlers.length, 1);
  const preExecute = handlers[0].fn;
  assert.equal(handlers[0].event, 'tools/pre-execute');
  assert.equal(handlers[0].opts.prepend, true);

  assert.equal(handlers[0].fn.length, 2);

  let seenHost = 'unset';
  const host = { id: HANDLE, cwd: '/home/g/project' };
  const exec = { host, name: 'write', arguments: {} };
  const result = await handlers[0].fn(exec, async () => {
    seenHost = exec.host;
    return { kind: 'allow' };
  });
  assert.deepEqual(result, { kind: 'allow' });
  assert.equal(seenHost, undefined, 'next() 内官方监听器应看到 exec.host === undefined');
  assert.equal(exec.host, host, 'next() 返回后恢复 exec.host');
  assert.equal(
    fsService.processPath({ targetKey: `${HANDLE}\0/home/g/project/a.ts` }),
    '\\\\wsl.localhost\\Debian\\home\\g\\project\\a.ts',
  );

  // 非本插件 host：不隐藏。
  const other = { id: 'ssh-other' };
  const exec2 = { host: other };
  await handlers[0].fn(exec2, async () => { assert.equal(exec2.host, other); return { kind: 'allow' }; });
  // 无 host（本地调用）：原样。
  const exec3 = {};
  await handlers[0].fn(exec3, async () => 'local-next');

  // next() 抛错也要恢复 host。
  const exec4 = { host };
  await assert.rejects(() => handlers[0].fn(exec4, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(exec4.host, host);

  // 卸载：fs.processPath 恢复；handler 不再隐藏 host。
  dispose();
  assert.equal(fsService.processPath({ targetKey: `${HANDLE}\0/home/g/project/a.ts` }), `${HANDLE}\0/home/g/project/a.ts`);
  // 卸载后 active=false：直接调用旧 handler 也不隐藏。
  let seenAfter = 'x';
  const exec5 = { host };
  await preExecute(exec5, async () => { seenAfter = exec5.host; return { kind: 'allow' }; });
  assert.equal(seenAfter, host);
  assert.deepEqual(logs.filter((l) => /失败|无法/.test(l)), []);
});

test('installRemoteFileCapture：没有 workspaceChanges 服务时不启用、不改 exec.host', async () => {
  const fsService = { processPath(target) { return String(target.targetKey); } };
  const { ctx, handlers } = fakeCtx();
  ctx.fs = fsService;
  ctx.changes = undefined;
  installRemoteFileCapture(ctx, CFG, { log: () => {} });
  const host = { id: HANDLE };
  const exec = { host };
  await handlers[0].fn(exec, async () => { assert.equal(exec.host, host); });
  assert.equal(fsService.processPath({ targetKey: `${HANDLE}\0/home/g/a.ts` }), `${HANDLE}\0/home/g/a.ts`);
});

test('installRemoteFileCapture：exec.host 不可写时不强行清除，记录原因并继续 next', async () => {
  const fsService = { processPath(target) { return String(target.targetKey); } };
  const { ctx, handlers } = fakeCtx();
  ctx.fs = fsService;
  ctx.changes = {};
  const logs = [];
  installRemoteFileCapture(ctx, CFG, { log: (m) => logs.push(m) });
  const host = { id: HANDLE };
  const exec = {};
  Object.defineProperty(exec, 'host', { value: host, writable: false, configurable: true, enumerable: true });
  let seen = 'unset';
  const result = await handlers[0].fn(exec, async () => { seen = exec.host; return 'ok'; });
  assert.equal(result, 'ok');
  assert.equal(seen, host);
  assert.equal(logs.some((l) => /无法为 file-capture 暂存 exec\.host/.test(l)), true);
});
