/**
 * explorer.newSession 新架构回归锁：建标准会话后，用官方 toolExecHosts.set 选 WSL 执行主机。
 * 旧 WSL preset 路线已移除；没有 toolExecHosts / 主机未注册 / 选择失败都必须明确报错，不许假装切换成功。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULTS } from '../src/config.ts';
import { createExplorerHandlers } from '../src/explorer.ts';

const CFG = { ...DEFAULTS, distro: 'debian', wslHome: '/home/g', cwd: '/home/g' };
const LINUX_PATH = '/home/g/project';
const UNC_DEBIAN = '\\\\wsl.localhost\\debian\\home\\g\\project';
const HANDLE = 'wsl-debian';
const WORKSPACE = { id: 'ws-1', path: UNC_DEBIAN, sessionIds: [] };

function remoteError(code, message) {
  const e = new Error(message);
  e.name = 'RemoteError';
  e.code = code;
  e.details = {};
  e.isDSHRemoteError = true;
  return e;
}

function harness(overrides = {}) {
  const calls = { create: [], set: [], resolveAgent: [] };
  const session = { id: 'session-1', header: { cwd: UNC_DEBIAN } };
  const ctl = {
    async create(request) {
      calls.create.push(request);
      if (overrides.create) return overrides.create(request);
      return { sessionId: 'session-1' };
    },
    async resolveAgent(sessionId) {
      calls.resolveAgent.push(sessionId);
      if (overrides.resolveAgent) return overrides.resolveAgent(sessionId);
      return { agent: { id: sessionId, session } };
    },
  };
  const service = {
    hosts: overrides.hosts ?? (() => [{ handle: 'local', local: true }, { handle: HANDLE, local: false, displayName: 'WSL · test' }]),
    async set(target, selection) {
      calls.set.push({ target, selection });
      if (overrides.set) return overrides.set(target, selection);
      return { host: selection.host, cwd: selection.cwd };
    },
  };
  const registry = {
    get: (id) => (id === WORKSPACE.id ? WORKSPACE : undefined),
    create: () => WORKSPACE,
    resolveByPath: () => undefined,
  };
  const deps = {
    config: { ...CFG, ...(overrides.config ?? {}) },
    listDistros: () => ['debian'],
    listDistrosAsync: async () => ['debian'],
    distroStateProbe: () => ({ defaultName: 'debian', running: new Set(['debian']), versions: new Map(), ok: true }),
    resolveVersion: () => ({ version: '0.3.0-rc.3', desktopVersion: '0.3.0-rc.3', pin: null, drift: null }),
    writePin: () => true,
    webHosts: new Map(),
    sessionController: overrides.sessionController ?? (() => ctl),
    workspaceRegistry: () => registry,
    toolExecHosts: overrides.toolExecHosts ?? (() => service),
  };
  const { handlers } = createExplorerHandlers(deps);
  return { handlers, calls, session, service };
}

test('成功：建标准会话，并用 toolExecHosts.set 选中 WSL 主机和发行版内目录', async () => {
  const h = harness();
  const result = await h.handlers['explorer.newSession']({ path: LINUX_PATH });
  assert.deepEqual(h.calls.create, [{ cwd: UNC_DEBIAN }]);
  assert.equal('agentPreset' in h.calls.create[0], false, '旧 WSL preset 参数必须已移除');
  assert.equal(h.calls.set.length, 1);
  assert.equal(h.calls.set[0].target, h.session);
  assert.deepEqual(h.calls.set[0].selection, { host: HANDLE, cwd: LINUX_PATH });
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, 'session-1');
  assert.equal(result.hostApplied, true);
  assert.equal(result.host, HANDLE);
  assert.equal(result.hostRequested, HANDLE);
  assert.equal(result.hostCwd, LINUX_PATH);
  assert.equal('presetRequested' in result, false);
  assert.equal('agentPreset' in result, false);
});

test('workspaceId：只传 workspaceId 给 create，主机目录仍用发行版内 path', async () => {
  const h = harness();
  const result = await h.handlers['explorer.newSession']({ path: LINUX_PATH, workspaceId: 'ws-1' });
  assert.deepEqual(h.calls.create, [{ workspaceId: 'ws-1' }]);
  assert.equal('cwd' in h.calls.create[0], false);
  assert.equal(h.calls.set[0].selection.cwd, LINUX_PATH);
  assert.equal(result.workspaceId, 'ws-1');
});

test('没有 toolExecHosts 服务：在创建会话前报不可用（旧路线不再兜底）', async () => {
  const h = harness({ toolExecHosts: () => undefined });
  await assert.rejects(
    () => h.handlers['explorer.newSession']({ path: LINUX_PATH }),
    (e) => e.code === 'E_UNAVAILABLE' && /toolExecHosts/.test(e.message),
  );
  assert.equal(h.calls.create.length, 0, '没有主机选择能力时不应先建一个本机会话');
});

test('execHost=false：没有派生主机，在创建会话前报不可用', async () => {
  const h = harness({ config: { execHost: false } });
  await assert.rejects(
    () => h.handlers['explorer.newSession']({ path: LINUX_PATH }),
    (e) => e.code === 'E_UNAVAILABLE' && /execHost/.test(e.message),
  );
  assert.equal(h.calls.create.length, 0);
});

test('执行主机未注册：创建前就报不可用，提示检查 exec-host bundle', async () => {
  const h = harness({ hosts: () => [{ handle: 'local', local: true }] });
  await assert.rejects(
    () => h.handlers['explorer.newSession']({ path: LINUX_PATH }),
    (e) => e.code === 'E_UNAVAILABLE' && e.message.includes(HANDLE) && /未在宿主注册/.test(e.message),
  );
  assert.equal(h.calls.create.length, 0);
});

test('没有 sessionController：保留 E_NO_SESSION（客户端不回落 startSession）', async () => {
  const h = harness({ sessionController: () => undefined });
  await assert.rejects(
    () => h.handlers['explorer.newSession']({ path: LINUX_PATH }),
    (e) => e.code === 'E_NO_SESSION' && /sessionController/.test(e.message),
  );
});

test('create 失败：原样报 E_UNAVAILABLE，不重试不带 preset 的旧降级路径', async () => {
  const h = harness({
    create: () => {
      throw remoteError('agent-preset/invalid', 'old preset error');
    },
  });
  await assert.rejects(
    () => h.handlers['explorer.newSession']({ path: LINUX_PATH }),
    (e) => e.code === 'E_UNAVAILABLE' && /创建 DSH 会话失败/.test(e.message) && /old preset error/.test(e.message),
  );
  assert.equal(h.calls.create.length, 1);
  assert.equal(h.calls.set.length, 0);
});

test('拿不到会话对象：报错带上已创建的 sessionId，且不调用 set', async () => {
  const h = harness({ resolveAgent: () => ({ error: 'session/not-found' }) });
  await assert.rejects(
    () => h.handlers['explorer.newSession']({ path: LINUX_PATH }),
    (e) => e.code === 'E_UNAVAILABLE' && /session-1/.test(e.message) && /拿不到会话对象/.test(e.message),
  );
  assert.equal(h.calls.create.length, 1);
  assert.equal(h.calls.set.length, 0);
});

test('service.set 失败：报 host-select-failed，带上 sessionId，明确会话保持本机', async () => {
  const h = harness({
    set: () => {
      throw new Error('directory "/home/g/project" does not exist on host "wsl-debian"');
    },
  });
  await assert.rejects(
    () => h.handlers['explorer.newSession']({ path: LINUX_PATH }),
    (e) =>
      e.code === 'E_UNAVAILABLE' &&
      e.reason === 'host-select-failed' &&
      /session-1/.test(e.message) &&
      /保持在本机/.test(e.message) &&
      /does not exist/.test(e.message),
  );
  assert.equal(h.calls.set.length, 1);
});

test('workspaceId 不存在：保持 E_ARG，且不创建会话', async () => {
  const h = harness();
  await assert.rejects(
    () => h.handlers['explorer.newSession']({ path: LINUX_PATH, workspaceId: 'ws-missing' }),
    (e) => e.code === 'E_ARG' && /ws-missing/.test(e.message) && /addWorkspace/.test(e.message),
  );
  assert.equal(h.calls.create.length, 0);
  assert.equal(h.calls.set.length, 0);
});
