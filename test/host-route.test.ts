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

function fakeCtx(service, agents, extra = {}) {
  const handlers = [];
  const cfg = { distro: 'Debian', wslHome: '/home/g', cwd: '/home/g', autoHost: true };
  const ctx = {
    inject(keys, cb) {
      cb({
        get: (k) => (k === 'toolExecHosts' ? service : k === 'agents' ? agents : extra[k]),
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
  apply(ctx, cfg, { log: () => {} });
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
  apply(ctx, cfg, { log: () => {} });
  const session = { header: { cwd: BASE.cwd, agentPreset: 'standard' } };
  await handlers[0].fn({ source: 'resume', agent: { id: 's1', session } });
  assert.equal(calls.length, 1);
});

test('apply：有 turn 的普通 UNC 会话恢复时不覆盖（可能已显式选本机）', async () => {
  let sets = 0;
  const service = { hosts: () => [{ handle: 'wsl-Debian', local: false }], selectionOf: () => undefined, set: async () => { sets += 1; } };
  const agents = { turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 3 }) };
  const { ctx, handlers, cfg } = fakeCtx(service, agents);
  apply(ctx, cfg, { log: () => {} });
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
  apply(ctx, cfg, { log: () => {} });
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
  apply(ctx, cfg, { log: () => {} });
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
  apply(ctx, cfg, { log: () => {} });
  const session = { header: { cwd: BASE.cwd, agentPreset: 'wsl-standard' } };
  await handlers[0].fn({ source: 'resume', agent: { id: 's1', session } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].target, { host: 'wsl-Debian', cwd: '/home/g/project' });
});

test('apply：非 legacy preset 的 resume 不自动选', async () => {
  let sets = 0;
  const service = { hosts: () => [{ handle: 'wsl-Debian', local: false }], selectionOf: () => undefined, set: async () => { sets += 1; } };
  const { ctx, handlers, cfg } = fakeCtx(service);
  apply(ctx, cfg, { log: () => {} });
  await handlers[0].fn({ source: 'resume', agent: { id: 's1', session: { header: { cwd: BASE.cwd, agentPreset: 'code' } } } });
  assert.equal(sets, 0);
});

test('apply：子 Agent 继承父会话的 WSL 主机（父手工选主机、子 cwd 是 Windows 路径也生效）', async () => {
  const calls = [];
  const parentSession = { header: { cwd: 'D:\\project\\parent' } };
  const childSession = {
    header: { cwd: 'D:\\project\\child', origin: 'subagent', parentSession: 'parent-1', agentPreset: 'standard' },
  };
  const selections = new Map([[parentSession, { host: 'wsl-Debian', cwd: '/home/g/project' }]]);
  const service = {
    hosts: () => [{ handle: 'wsl-Debian', local: false }],
    selectionOf: (session) => selections.get(session),
    set: async (session, target) => {
      calls.push({ session, target });
      selections.set(session, target);
      return { host: target.host, cwd: target.cwd };
    },
  };
  const agents = {
    get: (id) => (id === 'parent-1' ? { session: parentSession } : undefined),
    turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 4 }),
  };
  const { ctx, handlers, cfg } = fakeCtx(service, agents);
  apply(ctx, cfg, { log: () => {} });
  // source=resume + 非空白 + 非 UNC 的 cwd：只可能由父会话继承路径选中；证明不依赖 UNC 规则。
  await handlers[0].fn({ source: 'resume', agent: { id: 'child-1', session: childSession } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].session, childSession);
  assert.deepEqual(calls[0].target, { host: 'wsl-Debian', cwd: '/home/g/project' });
});

test('apply：子 Agent 的父会话未选主机（本机）时不走继承；仍按原有 UNC 规则决定', async () => {
  let sets = 0;
  const parentSession = { header: { cwd: 'D:\\project\\parent' } };
  const childSession = {
    header: { cwd: 'D:\\project\\child', origin: 'subagent', parentSession: 'parent-1' },
  };
  const service = {
    hosts: () => [{ handle: 'wsl-Debian', local: false }],
    selectionOf: () => undefined,
    set: async () => { sets += 1; },
  };
  const agents = {
    get: (id) => (id === 'parent-1' ? { session: parentSession } : undefined),
    turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 2 }),
  };
  const { ctx, handlers, cfg } = fakeCtx(service, agents);
  apply(ctx, cfg, { log: () => {} });
  await handlers[0].fn({ source: 'startup', agent: { id: 'child-2', session: childSession } });
  assert.equal(sets, 0);
});

test('apply：父会话选的是别的执行主机时不接管子会话', async () => {
  let sets = 0;
  const parentSession = { header: { cwd: 'D:\\project\\parent' } };
  const childSession = {
    header: { cwd: 'D:\\project\\child', origin: 'subagent', parentSession: 'parent-1' },
  };
  const service = {
    hosts: () => [{ handle: 'wsl-Debian', local: false }],
    selectionOf: (session) => (session === parentSession ? { host: 'ssh-other', cwd: '/srv/project' } : undefined),
    set: async () => { sets += 1; },
  };
  const agents = {
    get: (id) => (id === 'parent-1' ? { session: parentSession } : undefined),
    turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 2 }),
  };
  const { ctx, handlers, cfg } = fakeCtx(service, agents);
  apply(ctx, cfg, { log: () => {} });
  await handlers[0].fn({ source: 'startup', agent: { id: 'child-3', session: childSession } });
  assert.equal(sets, 0);
});

test('apply：子会话继承 set 失败后回退 UNC 自动选主机', async () => {
  const calls = [];
  const parentSession = { header: { cwd: 'D:\\project\\parent' } };
  const childSession = { header: { cwd: BASE.cwd, origin: 'subagent', parentSession: 'parent-1', agentPreset: 'standard' } };
  const service = {
    hosts: () => [{ handle: 'wsl-Debian', local: false }],
    selectionOf: (session) => (session === parentSession ? { host: 'wsl-Debian', cwd: '/home/g/manual' } : undefined),
    set: async (session, target) => {
      calls.push(target);
      if (calls.length === 1) throw new Error('inheritance commit failed');
      return { host: target.host, cwd: target.cwd };
    },
  };
  const agents = { get: (id) => (id === 'parent-1' ? { session: parentSession } : undefined), turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 3 }) };
  const { ctx, handlers, cfg } = fakeCtx(service, agents);
  apply(ctx, cfg, { log: () => {} });
  await handlers[0].fn({ source: 'startup', agent: { id: 'child-fallback', session: childSession } });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { host: 'wsl-Debian', cwd: '/home/g/manual' });
  assert.deepEqual(calls[1], { host: 'wsl-Debian', cwd: '/home/g/project' });
});

test('apply：父会话不在活表时从持久化投影缓存读取 workingDirectoryHost', async () => {
  const calls = [];
  const childSession = { header: { cwd: 'D:\\project\\child', origin: 'subagent', parentSession: 'parent-cold', agentPreset: 'standard' } };
  const service = {
    hosts: () => [{ handle: 'wsl-Debian', local: false }],
    selectionOf: () => undefined,
    set: async (session, target) => { calls.push(target); return { host: target.host, cwd: target.cwd }; },
  };
  const agents = { get: () => undefined, turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 3 }) };
  const extra = {
    sessionPersistence: { async stat(id) { assert.equal(id, 'parent-cold'); return { header: { id } }; } },
    sessionProjections: {
      getProjectionsFromCache(header, keys) {
        assert.deepEqual(keys, ['workingDirectoryHost', 'workingDirectory']);
        return { values: { workingDirectoryHost: { id: 'wsl-Debian', cwd: '/home/g/restored' } } };
      },
    },
  };
  const { ctx, handlers, cfg } = fakeCtx(service, agents, extra);
  apply(ctx, cfg, { log: () => {} });
  await handlers[0].fn({ source: 'resume', agent: { id: 'child-cold', session: childSession } });
  assert.deepEqual(calls, [{ host: 'wsl-Debian', cwd: '/home/g/restored' }]);
});

test('apply：autoHost=false 不安装事件监听', () => {
  const { ctx, handlers, cfg } = fakeCtx({ set: async () => {} });
  apply(ctx, { ...cfg, autoHost: false }, { log: () => {} });
  assert.equal(handlers.length, 0);
});
