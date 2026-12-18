/**
 * terminal-host-aware：WSL 主机会话的 terminalController 返回 Linux cwd 与 bash/sh shell 配置；
 * 非 WSL 会话完全走原方法。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { WSL_TERMINAL_SHELLS, wrapTerminalController } from '../src/terminal-host-aware.ts';
import { WSL_TERMINAL_CONTEXT } from '../src/terminal-context.ts';

function fakeController() {
  return {
    async environment(agent) { return { cwd: 'D:\\work', maxCols: 200, maxRows: 80 }; },
    async shells(agent) { return [{ path: 'C:\\Windows\\pwsh.exe', name: 'pwsh.exe', args: ['-NoLogo'] }]; },
    async userLaunch(agent, request) {
      return {
        argv: ['C:\\Windows\\pwsh.exe', '-NoLogo'],
        env: { DSH_SESSION_ID: agent.id },
        info: { id: request.id, shell: { path: 'C:\\Windows\\pwsh.exe', name: 'pwsh.exe', args: ['-NoLogo'] }, title: 'pwsh.exe', cwd: 'D:\\work', cols: request.cols, rows: request.rows, state: 'running', exitCode: null, origin: 'user', control: 'user' },
      };
    },
    async agentLaunch(agent, id, request) {
      return {
        argv: ['C:\\Windows\\pwsh.exe', '-NoLogo'],
        env: { DSH_SESSION_ID: agent.id },
        info: { id, shell: { path: 'C:\\Windows\\pwsh.exe', name: 'pwsh.exe', args: ['-NoLogo'] }, title: request.title, cwd: 'D:\\work', cols: request.cols, rows: request.rows, state: 'running', exitCode: null, origin: 'agent', control: 'agent' },
      };
    },
  };
}

const agentWsl = { id: 's1', session: {} };
const agentLocal = { id: 's2', session: {} };

test('wrapTerminalController：WSL 主机会话的 environment/shells/userLaunch 跟随时主机', async () => {
  const service = fakeController();
  const restore = wrapTerminalController(service, (agent) => (agent?.id === 's1' ? { cwd: '/home/g/project' } : undefined));

  const env = await service.environment(agentWsl, new AbortController().signal);
  assert.equal(env.cwd, '/home/g/project');

  const shells = await service.shells(agentWsl, new AbortController().signal);
  assert.deepEqual(shells.map((x) => x.name), ['bash', 'sh']);
  assert.equal(shells[0].path, '/bin/bash');
  assert.equal(shells[0].args[0], '-i');

  const launch = await service.userLaunch(agentWsl, { id: 't1', cols: 90, rows: 30 }, new AbortController().signal);
  assert.deepEqual(launch.argv, ['/bin/bash', '-i']);
  assert.equal(launch.env.DSH_SESSION_ID, 's1');
  assert.deepEqual(launch.env[WSL_TERMINAL_CONTEXT], { cwd: '/home/g/project', shellPath: '/bin/bash' });
  assert.equal(launch.info.cwd, '/home/g/project');
  assert.equal(launch.info.title, 'bash');
  assert.equal(launch.info.shell.path, '/bin/bash');
  assert.equal(launch.info.cols, 90);

  restore();
});

test('wrapTerminalController：未选 WSL 的会话仍走原 environment/shells/userLaunch', async () => {
  const service = fakeController();
  wrapTerminalController(service, () => undefined);
  assert.equal((await service.environment(agentLocal)).cwd, 'D:\\work');
  assert.equal((await service.shells(agentLocal))[0].name, 'pwsh.exe');
  const launch = await service.userLaunch(agentLocal, { id: 't2', cols: 80, rows: 24 });
  assert.equal(launch.argv[0], 'C:\\Windows\\pwsh.exe');
});

test('wrapTerminalController：WSL 会话指定了不存在的 shellPath 时明确报错', async () => {
  const service = fakeController();
  wrapTerminalController(service, () => ({ cwd: '/home/g/project' }));
  await assert.rejects(() => service.userLaunch(agentWsl, { id: 't3', cols: 80, rows: 24, shellPath: 'C:\\Windows\\cmd.exe' }), /Selected shell is not available/);
});

test('WSL_TERMINAL_SHELLS：返回副本不会互相污染', async () => {
  const service = fakeController();
  wrapTerminalController(service, () => ({ cwd: '/home/g/project' }));
  const a = await service.shells(agentWsl);
  a[0].path = 'mutated';
  const b = await service.shells(agentWsl);
  assert.equal(b[0].path, '/bin/bash');
  assert.equal(WSL_TERMINAL_SHELLS[0].path, '/bin/bash');
});

test('wrapTerminalController：WSL 会话的 Agent 终端仅在全权限模式跟随 WSL，受限模式明确拒绝', async () => {
  const service = fakeController();
  wrapTerminalController(service, (agent) => (agent?.id === 's1' ? { cwd: '/home/g/project' } : undefined));

  const full = await service.agentLaunch(agentWsl, 'a1', { title: 'agent', cols: 90, rows: 30, policy: { mode: 'danger-full-access' } });
  assert.deepEqual(full.argv, ['/bin/bash', '-i']);
  assert.equal(full.info.cwd, '/home/g/project');
  assert.equal(full.info.origin, 'agent');
  assert.equal(full.info.sandboxMode, 'danger-full-access');
  assert.deepEqual(full.env[WSL_TERMINAL_CONTEXT], { cwd: '/home/g/project', shellPath: '/bin/bash' });

  await assert.rejects(() => service.agentLaunch(agentWsl, 'a2', { title: 'agent', cols: 90, rows: 30, policy: { mode: 'workspace-write' } }), /Agent terminals on a WSL execution host are unavailable in workspace-write/);

  const local = await service.agentLaunch(agentLocal, 'a3', { title: 'local', cols: 80, rows: 24, policy: { mode: 'workspace-write' } });
  assert.equal(local.argv[0], 'C:\\Windows\\pwsh.exe');
});

test('wrapTerminalController：restore 恢复原方法；hostOfAgent 抛错时记录并继续宿主实现', async () => {
  const service = fakeController();
  const original = service.environment;
  const originalShells = service.shells;
  const originalLaunch = service.userLaunch;
  const logs = [];
  const restore = wrapTerminalController(service, () => { throw new Error('projection failed'); }, { log: (m) => logs.push(m) });
  assert.notEqual(service.environment, original);
  const env = await service.environment(agentWsl);
  assert.equal(env.cwd, 'D:\\work');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /读取会话主机选择失败.*projection failed/);
  restore();
  assert.equal(service.environment, original);
  assert.equal(service.shells, originalShells);
  assert.equal(service.userLaunch, originalLaunch);
  assert.equal((await service.environment(agentWsl)).cwd, 'D:\\work');
});
