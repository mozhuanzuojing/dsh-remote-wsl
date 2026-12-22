import test from 'node:test';
import assert from 'node:assert/strict';
import { activeSessionCount, daemonFailureText, hostContextFromProjection, summarizeSnapshot } from '../src/client/host-model.ts';

test('host chip：没有 workingDirectoryHost 时显示本机，并沿用官方当前目录', () => {
  assert.deepEqual(hostContextFromProjection(null, 'D:\\project\\dsh1'), {
    kind: 'local',
    name: '',
    cwd: 'D:\\project\\dsh1',
    handle: null,
  });
  assert.deepEqual(hostContextFromProjection(null, null), { kind: 'local', name: '', cwd: '', handle: null });
});

test('host chip：WSL 执行主机用官方 handle 展示，并以 host.cwd 覆盖本机目录', () => {
  assert.deepEqual(hostContextFromProjection(
    { id: 'wsl-debian-u8-1', cwd: '/home/g/project/OpenAPI-Gateway' },
    'D:\\project\\dsh1',
  ), {
    kind: 'wsl',
    name: 'WSL · debian-u8-1',
    cwd: '/home/g/project/OpenAPI-Gateway',
    handle: 'wsl-debian-u8-1',
  });
});

test('host chip：非 WSL 的远程主机不伪装成 WSL', () => {
  const context = hostContextFromProjection({ id: 'ssh-prod', cwd: '/srv/app' }, null);
  assert.equal(context.kind, 'other');
  assert.equal(context.name, 'ssh-prod');
  assert.equal(context.handle, 'ssh-prod');
});

test('snapshot：只读已知字段，区分运行中的守护、漂移与目标发行版', () => {
  const snapshot = summarizeSnapshot({
    target: { distro: 'debian-u8-1', cwd: '/home/g/project', wslHome: '/home/g' },
    distros: [
      { name: 'Ubuntu', default: false, reachable: false, version: 2 },
      { name: 'debian-u8-1', default: true, reachable: true, version: 2 },
    ],
    daemon: {
      running: true,
      slot: 8982,
      pid: 289126,
      keys: ['k1', 'k2'],
      sessions: [{ key: 'k1', turns: 3, idleForMs: 120000 }, null, 'bad'],
    },
    drift: { drifted: true, desktop: '0.3.0', pin: '0.3.0-rc.4' },
    proxy: { host: '127.0.0.1', port: 9910, reachable: false },
  });
  assert.equal(snapshot.daemonRunning, true);
  assert.equal(snapshot.daemonSlot, 8982);
  assert.equal(snapshot.sessions.length, 1);
  assert.equal(snapshot.keys.length, 2);
  assert.equal(snapshot.drifted, true);
  assert.equal(snapshot.driftState, 'drifted');
  assert.equal(snapshot.active.name, 'debian-u8-1');
  assert.equal(snapshot.active.reachable, true);
  assert.equal(snapshot.target.cwd, '/home/g/project');
});

test('snapshot：缺字段不伪造运行中、已对齐或目标可访问', () => {
  const snapshot = summarizeSnapshot({ target: { distro: 'missing' }, distros: [{ name: 'other', reachable: true }] });
  assert.equal(snapshot.daemon, null);
  assert.equal(snapshot.daemonRunning, null);
  assert.equal(snapshot.daemonSlot, null);
  assert.equal(snapshot.drift, null);
  assert.equal(snapshot.drifted, false);
  assert.equal(snapshot.driftState, 'unknown');
  assert.equal(snapshot.active, null);
  assert.deepEqual(snapshot.sessions, []);
  assert.deepEqual(snapshot.keys, []);
});

test('snapshot：显式 false 才表示未启动 / 已对齐，空对象仍是未知', () => {
  const known = summarizeSnapshot({
    daemon: { running: false, keys: [] },
    drift: { drifted: false },
  });
  assert.equal(known.daemonRunning, false);
  assert.equal(known.driftState, 'aligned');
  assert.equal(known.drifted, false);

  const unknown = summarizeSnapshot({ daemon: {}, drift: {} });
  assert.equal(unknown.daemonRunning, null);
  assert.equal(unknown.driftState, 'unknown');
  assert.equal(unknown.drifted, false);
});

test('活跃会话数：未知与真正的 0 必须区分', () => {
  assert.equal(activeSessionCount({ daemon: { keys: ['a', 'b', 'c'] } }), 3);
  assert.equal(activeSessionCount({ daemon: { keys: [] } }), 0);
  assert.equal(activeSessionCount({ daemon: { running: false } }), null);
  assert.equal(activeSessionCount({ daemon: { keys: 'bad' } }), null);
  assert.equal(activeSessionCount(null), null);
});

test('守护动作回包：stop 的 ok:false 不能当成功，失败原因必须保留', () => {
  assert.equal(daemonFailureText({ ok: true, action: 'stop' }), null);
  assert.equal(
    daemonFailureText({ ok: false, notes: ['stop 未完成：守护仍在运行'] }),
    'stop 未完成：守护仍在运行',
  );
  assert.equal(daemonFailureText({ ok: false, error: '拒绝', notes: ['拒绝', '补充'] }), '拒绝\n补充');
  assert.equal(daemonFailureText({ ok: false }), '');
  assert.equal(daemonFailureText(null), '');
});
