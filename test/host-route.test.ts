/**
 * host-route：新架构下只给启动空白 UNC 会话自动选 WSL 执行主机；不再选 preset。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideHostRoute, apply } from '../src/host-route.ts';

const BASE = {
  source: 'startup',
  cwd: '\\\\wsl.localhost\\Debian\\home\\g\\project',
  hasSelection: false,
  sessionPreset: null,
  registeredHosts: ['wsl-debian'],
  handle: 'wsl-debian',
  distro: 'Debian',
};

test('decideHostRoute：启动空白 UNC 会话 + 已注册主机 ⇒ 选主机', () => {
  const d = decideHostRoute(BASE);
  assert.equal(d.route, true);
  assert.equal(d.handle, 'wsl-debian');
  assert.equal(d.cwd, '/home/g/project');
});

test('非空白会话只在 startup / 旧 wsl preset 时自动选；其它 source 不选', () => {
  for (const source of ['resume', 'clear', 'compact', '']) {
    assert.equal(decideHostRoute({ ...BASE, source }).route, false, source);
  }
});

test('运行中恢复的空白 UNC 会话也自动选（重启后未发消息的新会话）', () => {
  for (const source of ['resume', 'startup', '']) {
    assert.equal(decideHostRoute({ ...BASE, source, blank: true }).route, true, source);
  }
});

test('已选过主机尊重现状', () => {
  assert.equal(decideHostRoute({ ...BASE, hasSelection: true }).route, false);
});

test('preset 不阻止选主机：DSH 默认 header.agentPreset=standard 也自动选', () => {
  for (const preset of ['standard', 'code', 'ptc']) {
    assert.equal(decideHostRoute({ ...BASE, sessionPreset: preset }).route, true, preset);
  }
});

test('旧 wsl / wsl-<mode> preset 的恢复会话：迁移到 WSL 执行主机', () => {
  for (const preset of ['wsl', 'wsl-standard', 'wsl-code']) {
    const d = decideHostRoute({ ...BASE, source: 'resume', sessionPreset: preset });
    assert.equal(d.route, true, preset);
    assert.equal(d.cwd, '/home/g/project');
  }
});

test('旧 wsl preset 恢复：仍尊重已有 host selection', () => {
  assert.equal(decideHostRoute({ ...BASE, source: 'resume', sessionPreset: 'wsl', hasSelection: true }).route, false);
});

test('不是 UNC 或不是配置的发行版：不路由', () => {
  assert.equal(decideHostRoute({ ...BASE, cwd: 'D:\\project\\x' }).route, false);
  assert.equal(decideHostRoute({ ...BASE, cwd: '/home/g/x' }).route, false);
  assert.equal(decideHostRoute({ ...BASE, cwd: '\\\\wsl.localhost\\Ubuntu\\home\\u\\x' }).route, false);
});

test('主机未注册或 handle 为空：不路由', () => {
  assert.equal(decideHostRoute({ ...BASE, registeredHosts: [] }).route, false);
  assert.equal(decideHostRoute({ ...BASE, registeredHosts: ['other'] }).route, false);
  assert.equal(decideHostRoute({ ...BASE, handle: '' }).route, false);
});

function fakeCtx(service, agents) {
  const handlers = [];
  const cfg = { distro: 'Debian', wslHome: '/home/g', cwd: '/home/g', autoHost: true };
  const ctx = {
    inject(keys, cb) {
      cb({
        get: (k) => (k === 'toolExecHosts' ? service : k === 'agents' ? agents : undefined),
        on: (event, fn) => handlers.push({ event, fn }),
      });
    },
  };
  return { ctx, handlers, cfg };
}

test('apply：DSH 默认 agentPreset=standard 的启动会话也选 WSL 主机（本次 session-536f 根因）', async () => {
  const calls = [];
  const service = {
    hosts: () => [{ handle: 'wsl-Debian', local: false }], selectionOf: () => undefined,
    set: async (session, target) => { calls.push({ session, target }); return { host: target.host, cwd: target.cwd }; },
  };
  const { ctx, handlers, cfg } = fakeCtx(service);
  apply(ctx, cfg);
  const session = { header: { cwd: BASE.cwd, agentPreset: 'standard' } };
  await handlers[0].fn({ source: 'startup', agent: { id: 's1', session } });
  assert.equal(calls.length, 1);
});

test('apply：重启恢复的空白 UNC 会话（无 turn）也选 WSL 主机', async () => {
  const calls = [];
  const service = {
    hosts: () => [{ handle: 'wsl-Debian', local: false }], selectionOf: () => undefined,
    set: async (session, target) => { calls.push({ session, target }); return { host: target.host, cwd: target.cwd }; },
  };
  const agents = { turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 0 }) };
  const { ctx, handlers, cfg } = fakeCtx(service, agents);
  apply(ctx, cfg);
  const session = { header: { cwd: BASE.cwd, agentPreset: 'standard' } };
  await handlers[0].fn({ source: 'resume', agent: { id: 's1', session } });
  assert.equal(calls.length, 1);
});

test('apply：有 turn 的普通 UNC 会话恢复时不覆盖（可能已显式选本机）', async () => {
  let sets = 0;
  const service = { hosts: () => [{ handle: 'wsl-Debian', local: false }], selectionOf: () => undefined, set: async () => { sets += 1; } };
  const agents = { turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 3 }) };
  const { ctx, handlers, cfg } = fakeCtx(service, agents);
  apply(ctx, cfg);
  const session = { header: { cwd: BASE.cwd, agentPreset: 'standard' } };
  await handlers[0].fn({ source: 'resume', agent: { id: 's1', session } });
  assert.equal(sets, 0);
});

test('apply：agent/created 时调用 toolExecHosts.set(host, cwd)', async () => {
  const calls = [];
  const service = {
    hosts: () => [{ handle: 'local', local: true }, { handle: 'wsl-Debian', local: false }],
    selectionOf: () => undefined,
    set: async (session, target) => { calls.push({ session, target }); return { host: target.host, cwd: target.cwd }; },
  };
  const { ctx, handlers, cfg } = fakeCtx(service);
  apply(ctx, cfg);
  assert.equal(handlers.length, 1);
  const session = { header: { cwd: BASE.cwd } };
  await handlers[0].fn({ source: 'startup', agent: { id: 's1', session } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].session, session);
  assert.deepEqual(calls[0].target, { host: 'wsl-Debian', cwd: '/home/g/project' });
});

test('apply：selectionOf 已有值时不覆盖', async () => {
  let sets = 0;
  const service = {
    hosts: () => [{ handle: 'wsl-Debian', local: false }],
    selectionOf: () => ({ host: 'wsl-Debian', cwd: '/home/g/project' }),
    set: async () => { sets += 1; },
  };
  const { ctx, handlers, cfg } = fakeCtx(service);
  apply(ctx, cfg);
  await handlers[0].fn({ source: 'startup', agent: { id: 's1', session: { header: { cwd: BASE.cwd } } } });
  assert.equal(sets, 0);
});

test('apply：旧 wsl preset 恢复时（source=resume）也调用 set 迁移到 WSL 主机', async () => {
  const calls = [];
  const service = {
    hosts: () => [{ handle: 'wsl-Debian', local: false }],
    selectionOf: () => undefined,
    set: async (session, target) => { calls.push({ session, target }); return { host: target.host, cwd: target.cwd }; },
  };
  const { ctx, handlers, cfg } = fakeCtx(service);
  apply(ctx, cfg);
  const session = { header: { cwd: BASE.cwd, agentPreset: 'wsl-standard' } };
  await handlers[0].fn({ source: 'resume', agent: { id: 's1', session } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].target, { host: 'wsl-Debian', cwd: '/home/g/project' });
});

test('apply：非 legacy preset 的 resume 不自动选', async () => {
  let sets = 0;
  const service = { hosts: () => [{ handle: 'wsl-Debian', local: false }], selectionOf: () => undefined, set: async () => { sets += 1; } };
  const { ctx, handlers, cfg } = fakeCtx(service);
  apply(ctx, cfg);
  await handlers[0].fn({ source: 'resume', agent: { id: 's1', session: { header: { cwd: BASE.cwd, agentPreset: 'code' } } } });
  assert.equal(sets, 0);
});

test('apply：autoHost=false 不安装事件监听', () => {
  const { ctx, handlers, cfg } = fakeCtx({ set: async () => {} });
  apply(ctx, { ...cfg, autoHost: false });
  assert.equal(handlers.length, 0);
});
