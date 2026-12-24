/**
 * host-tool-mask：WSL 主机会话隐藏本地限定工具的纯函数与事件同步。
 * 不启动 Electron / DSH；用 fake ctx 验证 restrict 的安装、扩充、撤销与切回重建。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  installHostToolMask,
  isLocalOnlyTool,
  localOnlyToolNames,
  mergeDenyNames,
} from '../src/host-tool-mask.ts';

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('isLocalOnlyTool / localOnlyToolNames：只挑未声明 host 的工具，跳过 run_code，去重排序', () => {
  const defs = [
    { name: 'pwsh' },
    { name: 'u8kit_encrypt' },
    { name: 'bash', host: 'bound' },
    { name: 'wsl_exec', host: 'independent' },
    { name: 'change_host', host: 'explicit' },
    { name: 'run_code' },
    { name: 'pwsh' },
    undefined,
    null,
    { name: '' },
  ];
  assert.equal(isLocalOnlyTool({ name: 'pwsh' }), true);
  assert.equal(isLocalOnlyTool({ name: 'bash', host: 'bound' }), false);
  assert.equal(isLocalOnlyTool({ name: 'run_code' }), false);
  assert.deepEqual(localOnlyToolNames(defs), ['pwsh', 'u8kit_encrypt']);
  assert.deepEqual(localOnlyToolNames(undefined), []);
});

test('mergeDenyNames：并集且稳定排序，保留已 deny 的名字', () => {
  assert.deepEqual(mergeDenyNames(['pwsh'], ['u8kit_encrypt', 'pwsh']), ['pwsh', 'u8kit_encrypt']);
  assert.deepEqual(mergeDenyNames(['pwsh', 'u8kit_encrypt'], []), ['pwsh', 'u8kit_encrypt']);
  assert.deepEqual(mergeDenyNames(undefined, undefined), []);
});

function setup({ host = 'wsl-debian', defs } = {}) {
  const listeners = new Map();
  const restrictCalls = [];
  const liftCalls = [];
  const logs = [];
  let denied = new Set();

  const allDefs = defs ?? [
    { name: 'pwsh' },
    { name: 'u8kit_encrypt' },
    { name: 'bash', host: 'bound' },
    { name: 'wsl_exec', host: 'independent' },
    { name: 'change_host', host: 'explicit' },
    { name: 'run_code' },
  ];

  const agent = {
    id: 'a1',
    session: { id: 's1' },
    ctx: {
      tools: {
        restrict(filter) {
          restrictCalls.push(filter);
          denied = new Set(filter.deny);
          const handler = listeners.get('tools/change');
          if (typeof handler === 'function') handler();
          let lifted = false;
          return () => {
            if (lifted) return;
            lifted = true;
            liftCalls.push(filter);
            denied = new Set();
            const changeHandler = listeners.get('tools/change');
            if (typeof changeHandler === 'function') changeHandler();
          };
        },
      },
    },
  };
  const agentList = [agent];
  const tools = {
    getAll(scope) {
      assert.equal(scope, agent);
      // 与 DSH 一致：restriction 会过滤掉已 deny 的工具名。
      return allDefs.filter((d) => !denied.has(d.name));
    },
  };
  const agents = {
    list: () => agentList,
    get: (id) => (id === agent.session.id ? agent : undefined),
  };
  const state = {
    host: host === null ? undefined : { kind: 'exec-host', id: host, cwd: '/home/g/project' },
  };
  const policy = {
    currentHost(session) {
      assert.equal(session, agent.session);
      return state.host;
    },
  };
  const services = { tools, agents, execHostPolicy: policy };
  const child = {
    get: (k) => services[k],
    on: (event, handler) => {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
    effect: () => () => {},
  };
  const ctx = { inject: (deps, cb) => { cb(child); } };
  const log = (line) => logs.push(line);
  const dispose = installHostToolMask(ctx, { distro: 'debian' }, { log });
  return {
    agent, agentList, allDefs, state, listeners, restrictCalls, liftCalls, logs, tools, policy, dispose,
    get denied() { return denied; },
  };
}

test('installHostToolMask：WSL 会话安装 deny；新工具并入；切本地撤销；切回 WSL 重建', async () => {
  const env = setup();
  // restrict 同步触发 tools/change 也不得重入排队、重复安装。
  await tick();
  assert.equal(env.restrictCalls.length, 1);
  assert.deepEqual(env.restrictCalls[0], { deny: ['pwsh', 'u8kit_encrypt'] });
  assert.equal(env.tools.getAll(env.agent).some((d) => d.name === 'pwsh'), false);
  assert.equal(env.tools.getAll(env.agent).some((d) => d.name === 'bash'), true);

  // 没有新工具时 tools/change 不应重装限制（防自己触发自己振荡）
  env.listeners.get('tools/change')();
  await tick();
  assert.equal(env.restrictCalls.length, 1);

  // 运行期新增一个本地限定工具 → 并集扩充并替换旧 restriction
  env.allDefs.push({ name: 'u8kit_other' });
  env.listeners.get('tools/change')();
  await tick();
  assert.equal(env.restrictCalls.length, 2);
  assert.deepEqual(env.restrictCalls[1].deny, ['pwsh', 'u8kit_encrypt', 'u8kit_other']);
  assert.equal(env.liftCalls.length, 1);

  // 会话切到本地 → 撤销限制，工具重新可见
  env.state.host = { kind: 'local' };
  env.listeners.get('session/event')(env.agent.session, {
    type: 'workspace-root/change',
    data: { host: { id: 'local' } },
  });
  assert.equal(env.liftCalls.length, 2);
  assert.equal(env.tools.getAll(env.agent).some((d) => d.name === 'pwsh'), true);

  // 再切回 WSL → 重新安装，包含全部本地限定工具
  env.state.host = { kind: 'exec-host', id: 'wsl-debian', cwd: '/home/g/project' };
  env.listeners.get('session/event')(env.agent.session, {
    type: 'workspace-root/change',
    data: { host: { id: 'wsl-debian', cwd: '/home/g/project' } },
  });
  assert.equal(env.restrictCalls.length, 3);
  assert.deepEqual(env.restrictCalls[2].deny, ['pwsh', 'u8kit_encrypt', 'u8kit_other']);
  assert.equal(env.tools.getAll(env.agent).some((d) => d.name === 'pwsh'), false);

  env.dispose();
  assert.equal(env.denied.size, 0);
});

test('installHostToolMask：本地会话不安装；稍后切到 WSL 才安装', () => {
  const env = setup({ host: null });
  assert.equal(env.restrictCalls.length, 0);

  env.state.host = { kind: 'exec-host', id: 'wsl-debian', cwd: '/home/g/project' };
  env.listeners.get('session/event')(env.agent.session, {
    type: 'workspace-root/change',
    data: { host: { id: 'wsl-debian', cwd: '/home/g/project' } },
  });
  assert.equal(env.restrictCalls.length, 1);

  env.dispose();
});

test('installHostToolMask：别的执行主机（非本插件 handle）不安装限制', () => {
  const env = setup({ host: 'ssh-other' });
  assert.equal(env.restrictCalls.length, 0);
  assert.equal(env.tools.getAll(env.agent).some((d) => d.name === 'pwsh'), true);
  env.dispose();
});

test('installHostToolMask：agent/disposed 撤销限制', () => {
  const env = setup();
  assert.equal(env.restrictCalls.length, 1);
  env.listeners.get('agent/disposed')({ agent: env.agent });
  assert.equal(env.liftCalls.length, 1);
  assert.equal(env.denied.size, 0);
  env.dispose();
});

test('installHostToolMask：execHost 关闭或未配置 distro 时不安装', () => {
  const env = setup();
  const dispose = installHostToolMask(
    { inject: () => { throw new Error('should not inject'); } },
    { distro: 'debian', execHost: false },
    { log: () => {} },
  );
  dispose();
  const dispose2 = installHostToolMask(
    { inject: () => { throw new Error('should not inject'); } },
    { distro: '' },
    { log: () => {} },
  );
  dispose2();
  env.dispose();
});

test('installHostToolMask：只有 run_code 的 PTC 根视图不安装限制并记录边界', () => {
  const env = setup({ defs: [{ name: 'run_code' }] });
  assert.equal(env.restrictCalls.length, 0);
  assert.ok(env.logs.some((line) => line.includes('PTC 根')));
  env.dispose();
});
