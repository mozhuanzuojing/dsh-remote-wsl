/**
 * host-route：新架构下只给启动空白 UNC 会话自动选 WSL 执行主机；不再选 preset。
 * DSH 0.4.0-alpha.1 API：execHostPolicy.setAllowedHosts(session, [host]) + setCurrentHost(agent, host)；
 * 注册表是 execHosts.list()。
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
const WSL = (id = 'wsl-Debian', cwd = '/home/g/project') => ({ kind: 'exec-host', id, cwd });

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

function makePolicy(opts = {}) {
  const calls = [];
  const current = new Map(opts.current ?? []);
  const policy = {
    currentHost(session) {
      return current.get(session) ?? { kind: 'local' };
    },
    setAllowedHosts(session, hosts) {
      calls.push({ kind: 'allow', session, hosts });
      if (opts.setAllowedHosts) return opts.setAllowedHosts(session, hosts);
    },
    async setCurrentHost(agent, host) {
      calls.push({ kind: 'current', agent, host });
      if (opts.setCurrentHost) return opts.setCurrentHost(agent, host);
      current.set(agent.session, host);
    },
  };
  return { policy, calls, current };
}

function fakeCtx(parts, extra = {}) {
  const handlers = [];
  const cfg = { distro: 'Debian', wslHome: '/home/g', cwd: '/home/g', autoHost: true };
  const ctx = {
    inject(keys, cb) {
      cb({
        get: (k) => {
          if (k === 'execHostPolicy') return parts.policy;
          if (k === 'execHosts') return parts.registry ?? { list: () => [{ handle: 'wsl-Debian' }] };
          if (k === 'agents') return parts.agents;
          return extra[k];
        },
        on: (event, fn) => handlers.push({ event, fn }),
      });
    },
  };
  return { ctx, handlers, cfg };
}

test('apply：DSH 默认 agentPreset=standard 的启动会话也选 WSL 主机（session-536f 根因）', async () => {
  const { policy, calls } = makePolicy();
  const { ctx, handlers, cfg } = fakeCtx({ policy });
  apply(ctx, cfg, { log: () => {} });
  const session = { header: { cwd: BASE.cwd, agentPreset: 'standard' } };
  await handlers[0].fn({ source: 'startup', agent: { id: 's1', session } });
  assert.equal(calls.filter((c) => c.kind === 'current').length, 1);
});

test('apply：重启恢复的空白 UNC 会话（无 turn）也选 WSL 主机', async () => {
  const { policy, calls } = makePolicy();
  const agents = { turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 0 }) };
  const { ctx, handlers, cfg } = fakeCtx({ policy, agents });
  apply(ctx, cfg, { log: () => {} });
  const session = { header: { cwd: BASE.cwd, agentPreset: 'standard' } };
  await handlers[0].fn({ source: 'resume', agent: { id: 's1', session } });
  assert.equal(calls.filter((c) => c.kind === 'current').length, 1);
});

test('apply：有 turn 的普通 UNC 会话恢复时不覆盖（可能已显式选本机）', async () => {
  const { policy, calls } = makePolicy();
  const agents = { turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 3 }) };
  const { ctx, handlers, cfg } = fakeCtx({ policy, agents });
  apply(ctx, cfg, { log: () => {} });
  const session = { header: { cwd: BASE.cwd, agentPreset: 'standard' } };
  await handlers[0].fn({ source: 'resume', agent: { id: 's1', session } });
  assert.equal(calls.filter((c) => c.kind === 'current').length, 0);
});

test('apply：agent/created 时先 setAllowedHosts(session, [host]) 再 setCurrentHost(agent, host)', async () => {
  const { policy, calls, current } = makePolicy();
  const { ctx, handlers, cfg } = fakeCtx({ policy });
  apply(ctx, cfg, { log: () => {} });
  assert.equal(handlers.length, 1);
  const session = { header: { cwd: BASE.cwd } };
  const agent = { id: 's1', session };
  await handlers[0].fn({ source: 'startup', agent });
  const currentCalls = calls.filter((c) => c.kind === 'current');
  const allowCalls = calls.filter((c) => c.kind === 'allow');
  assert.equal(allowCalls.length, 1);
  assert.deepEqual(allowCalls[0].hosts, [WSL()]);
  assert.equal(currentCalls.length, 1);
  assert.equal(currentCalls[0].agent, agent, 'setCurrentHost 收到的是 agent，不是 session');
  assert.deepEqual(currentCalls[0].host, WSL());
  assert.deepEqual(current.get(session), WSL());
});

test('apply：currentHost 已是 exec-host 时不覆盖', async () => {
  const session = { header: { cwd: BASE.cwd } };
  const { policy, calls } = makePolicy({ current: [[session, WSL()]] });
  const { ctx, handlers, cfg } = fakeCtx({ policy });
  apply(ctx, cfg, { log: () => {} });
  await handlers[0].fn({ source: 'startup', agent: { id: 's1', session } });
  assert.equal(calls.length, 0);
});

test('apply：旧 wsl preset 恢复时（source=resume）也选 WSL 主机', async () => {
  const { policy, calls } = makePolicy();
  const { ctx, handlers, cfg } = fakeCtx({ policy });
  apply(ctx, cfg, { log: () => {} });
  const session = { header: { cwd: BASE.cwd, agentPreset: 'wsl-standard' } };
  await handlers[0].fn({ source: 'resume', agent: { id: 's1', session } });
  const currentCalls = calls.filter((c) => c.kind === 'current');
  assert.equal(currentCalls.length, 1);
  assert.deepEqual(currentCalls[0].host, WSL());
});

test('apply：非 legacy preset 的 resume 不自动选', async () => {
  const { policy, calls } = makePolicy();
  const { ctx, handlers, cfg } = fakeCtx({ policy });
  apply(ctx, cfg, { log: () => {} });
  await handlers[0].fn({ source: 'resume', agent: { id: 's1', session: { header: { cwd: BASE.cwd, agentPreset: 'code' } } } });
  assert.equal(calls.filter((c) => c.kind === 'current').length, 0);
});

test('apply：子 Agent 继承父会话的 WSL 主机（父手工选主机、子 cwd 是 Windows 路径也生效）', async () => {
  const parentSession = { header: { cwd: 'D:\\project\\parent' } };
  const childSession = {
    header: { cwd: 'D:\\project\\child', origin: 'subagent', parentSession: 'parent-1', agentPreset: 'standard' },
  };
  const { policy, calls } = makePolicy({ current: [[parentSession, WSL('wsl-Debian', '/home/g/project')]] });
  const agents = {
    get: (id) => (id === 'parent-1' ? { session: parentSession } : undefined),
    turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 4 }),
  };
  const { ctx, handlers, cfg } = fakeCtx({ policy, agents });
  apply(ctx, cfg, { log: () => {} });
  // source=resume + 非空白 + 非 UNC 的 cwd：只可能由父会话继承路径选中；证明不依赖 UNC 规则。
  const childAgent = { id: 'child-1', session: childSession };
  await handlers[0].fn({ source: 'resume', agent: childAgent });
  const currentCalls = calls.filter((c) => c.kind === 'current');
  assert.equal(currentCalls.length, 1);
  assert.equal(currentCalls[0].agent, childAgent);
  assert.deepEqual(currentCalls[0].host, WSL('wsl-Debian', '/home/g/project'));
});

test('apply：子 Agent 的父会话未选主机（本机）时不走继承；仍按原有 UNC 规则决定', async () => {
  const parentSession = { header: { cwd: 'D:\\project\\parent' } };
  const childSession = {
    header: { cwd: 'D:\\project\\child', origin: 'subagent', parentSession: 'parent-1' },
  };
  const { policy, calls } = makePolicy();
  const agents = {
    get: (id) => (id === 'parent-1' ? { session: parentSession } : undefined),
    turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 2 }),
  };
  const { ctx, handlers, cfg } = fakeCtx({ policy, agents });
  apply(ctx, cfg, { log: () => {} });
  await handlers[0].fn({ source: 'startup', agent: { id: 'child-2', session: childSession } });
  assert.equal(calls.filter((c) => c.kind === 'current').length, 0);
});

test('apply：父会话选的是别的执行主机时不接管子会话', async () => {
  const parentSession = { header: { cwd: 'D:\\project\\parent' } };
  const childSession = {
    header: { cwd: 'D:\\project\\child', origin: 'subagent', parentSession: 'parent-1' },
  };
  const { policy, calls } = makePolicy({ current: [[parentSession, WSL('ssh-other', '/srv/project')]] });
  const agents = {
    get: (id) => (id === 'parent-1' ? { session: parentSession } : undefined),
    turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 2 }),
  };
  const { ctx, handlers, cfg } = fakeCtx({ policy, agents });
  apply(ctx, cfg, { log: () => {} });
  await handlers[0].fn({ source: 'startup', agent: { id: 'child-3', session: childSession } });
  assert.equal(calls.filter((c) => c.kind === 'current').length, 0);
});

test('apply：子会话继承提交失败后回退 UNC 自动选主机', async () => {
  const parentSession = { header: { cwd: 'D:\\project\\parent' } };
  const childSession = { header: { cwd: BASE.cwd, origin: 'subagent', parentSession: 'parent-1', agentPreset: 'standard' } };
  let currentAttempts = 0;
  const { policy, calls } = makePolicy({
    current: [[parentSession, WSL('wsl-Debian', '/home/g/manual')]],
    setCurrentHost: () => {
      currentAttempts += 1;
      if (currentAttempts === 1) throw new Error('inheritance commit failed');
    },
  });
  const agents = { get: (id) => (id === 'parent-1' ? { session: parentSession } : undefined), turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 3 }) };
  const { ctx, handlers, cfg } = fakeCtx({ policy, agents });
  apply(ctx, cfg, { log: () => {} });
  await handlers[0].fn({ source: 'startup', agent: { id: 'child-fallback', session: childSession } });
  const currentCalls = calls.filter((c) => c.kind === 'current');
  assert.equal(currentCalls.length, 2);
  assert.deepEqual(currentCalls[0].host, WSL('wsl-Debian', '/home/g/manual'));
  assert.deepEqual(currentCalls[1].host, WSL('wsl-Debian', '/home/g/project'));
  const allowCalls = calls.filter((c) => c.kind === 'allow');
  assert.deepEqual(allowCalls[1].hosts, [{ kind: 'local' }], '继承失败先回滚本机允许列表，再走 UNC 路由');
});

test('apply：父会话不在活表时从持久化投影缓存读取 workingDirectoryHost', async () => {
  const childSession = { header: { cwd: 'D:\\project\\child', origin: 'subagent', parentSession: 'parent-cold', agentPreset: 'standard' } };
  const { policy, calls } = makePolicy();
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
  const { ctx, handlers, cfg } = fakeCtx({ policy, agents }, extra);
  apply(ctx, cfg, { log: () => {} });
  await handlers[0].fn({ source: 'resume', agent: { id: 'child-cold', session: childSession } });
  const currentCalls = calls.filter((c) => c.kind === 'current');
  assert.deepEqual(currentCalls.map((c) => c.host), [WSL('wsl-Debian', '/home/g/restored')]);
});

test('apply：autoHost=false 不安装事件监听', () => {
  const { policy } = makePolicy();
  const { ctx, handlers, cfg } = fakeCtx({ policy });
  apply(ctx, { ...cfg, autoHost: false }, { log: () => {} });
  assert.equal(handlers.length, 0);
});
