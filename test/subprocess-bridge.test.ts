/**
 * subprocess bridge 回归：官方 Terminal 的 spawnTerminal 按 UNC cwd 分派到 wsl.exe，
 * 非 WSL cwd 原样放行，disposer 恢复原方法。不启动真实 DSH/WSL。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { installSubprocessBridge, installSubprocessBridgeFromContext, isWslUncCwd, isAgentTerminalEnv, isVisiblePathUnder } from '../src/subprocess-bridge.ts';
import { WSL_TERMINAL_CONTEXT } from '../src/terminal-context.ts';

function fakeHost() {
  const calls = [];
  const host = {
    async spawnTerminal(spec) {
      calls.push(spec);
      return { handle: true };
    },
  };
  return { host, calls };
}

test('isWslUncCwd：只认 wsl.localhost / wsl$ 的 UNC', () => {
  assert.equal(isWslUncCwd('\\\\wsl.localhost\\Ubuntu\\home\\me'), true);
  assert.equal(isWslUncCwd('\\\\wsl$\\Ubuntu\\home\\me'), true);
  assert.equal(isWslUncCwd('D:\\project'), false);
  assert.equal(isWslUncCwd('\\\\server\\share'), false);
  assert.equal(isWslUncCwd(undefined), false);
});

test('installSubprocessBridge：WSL UNC cwd 换成 wsl.exe bash', async () => {
  const { host, calls } = fakeHost();
  installSubprocessBridge(host, { distro: 'Ubuntu' });
  await host.spawnTerminal({ argv: ['cmd.exe'], cwd: '\\\\wsl.localhost\\Ubuntu\\home\\me', rows: 30, cols: 120, env: { DSH_SESSION_ID: 's' } });
  const spec = calls[0];
  assert.equal(spec.argv[0].endsWith('wsl.exe'), true);
  assert.deepEqual(spec.argv.slice(1), ['-d', 'Ubuntu', '--cd', '/home/me', '--exec', 'bash', '-l']);
  assert.equal(spec.rows, 30);
  assert.equal(spec.cols, 120);
  assert.equal(spec.env.DSH_SESSION_ID, 's');
});

test('installSubprocessBridge：terminalContext 命中时，即使 cwd 是 Windows 路径也走 WSL 主机的 cwd（用户终端）', async () => {
  const { host, calls } = fakeHost();
  installSubprocessBridge(host, { distro: 'Debian' }, {
    hostForSession: (sessionId) => (sessionId === 's2' ? { distro: 'Debian', cwd: '/home/g/project' } : undefined),
  });
  const env = { DSH_SESSION_ID: 's2', [WSL_TERMINAL_CONTEXT]: { cwd: '/home/g/project', shellPath: '/bin/bash' } };
  await host.spawnTerminal({ argv: ['/bin/bash', '-i'], cwd: 'D:\\project', rows: 24, cols: 80, env });
  const spec = calls[0];
  assert.deepEqual(spec.argv.slice(1), ['-d', 'Debian', '--cd', '/home/g/project', '--exec', 'bash', '-l']);
  assert.equal(spec.cwd, 'C:\\Windows');
  assert.equal(spec.env.DSH_SESSION_ID, 's2');
  assert.equal(spec.env[WSL_TERMINAL_CONTEXT], undefined, '进程内上下文不能泄漏给子进程 env');
});

test('installSubprocessBridge：用户选择 /bin/sh 时实际执行 sh，而不是固定 bash', async () => {
  const { host, calls } = fakeHost();
  installSubprocessBridge(host, { distro: 'Debian' });
  const env = { DSH_SESSION_ID: 's2', [WSL_TERMINAL_CONTEXT]: { cwd: '/home/g/project', shellPath: '/bin/sh' } };
  await host.spawnTerminal({ argv: ['/bin/sh', '-i'], cwd: 'D:\\project', env });
  assert.deepEqual(calls[0].argv.slice(1), ['-d', 'Debian', '--cd', '/home/g/project', '--exec', 'sh', '-l']);
});

test('installSubprocessBridge：Agent 终端（无 terminalContext，带 DSH_SHELL）绝不被改成 WSL bash', async () => {
  const { host, calls } = fakeHost();
  installSubprocessBridge(host, { distro: 'Ubuntu' }, {
    hostForSession: () => ({ distro: 'Debian', cwd: '/home/g/project' }),
  });
  const env = { DSH_SESSION_ID: 's2', DSH_SHELL: '1', DSH_PTY_SESSION_ID: 'p1' };
  await host.spawnTerminal({ argv: ['pwsh.exe', '-NoLogo'], cwd: '\\\\wsl.localhost\\Ubuntu\\home\\me', env });
  assert.deepEqual(calls[0].argv, ['pwsh.exe', '-NoLogo']);
  assert.equal(calls[0].cwd, '\\\\wsl.localhost\\Ubuntu\\home\\me');
  assert.equal(isAgentTerminalEnv(env), true);
});

test('installSubprocessBridge：hostForSession 命中但调用方没有 terminalContext（不确定来源）时保持宿主实现', async () => {
  const { host, calls } = fakeHost();
  installSubprocessBridge(host, { distro: 'Ubuntu' }, {
    hostForSession: (sessionId) => (sessionId === 's2' ? { distro: 'Debian', cwd: '/home/g/project' } : undefined),
  });
  await host.spawnTerminal({ argv: ['powershell.exe'], cwd: 'D:\\project', env: { DSH_SESSION_ID: 's2' } });
  assert.deepEqual(calls[0].argv, ['powershell.exe']);
  assert.equal(calls[0].cwd, 'D:\\project');
});

test('installSubprocessBridge：hostForSession 未命中且 cwd 非 UNC 时保持宿主实现', async () => {
  const { host, calls } = fakeHost();
  installSubprocessBridge(host, { distro: 'Ubuntu' }, { hostForSession: () => undefined });
  await host.spawnTerminal({ argv: ['powershell.exe'], cwd: 'D:\\project', env: { DSH_SESSION_ID: 'local' } });
  assert.deepEqual(calls[0].argv, ['powershell.exe']);
  assert.equal(calls[0].cwd, 'D:\\project');
});

test('installSubprocessBridge：非 WSL cwd 原样放行', async () => {
  const { host, calls } = fakeHost();
  installSubprocessBridge(host, { distro: 'Ubuntu' });
  await host.spawnTerminal({ argv: ['powershell.exe'], cwd: 'D:\\project' });
  assert.deepEqual(calls[0].argv, ['powershell.exe']);
  assert.equal(calls[0].cwd, 'D:\\project');
});

test('isVisiblePathUnder：Windows 大小写/斜杠/根边界', () => {
  assert.equal(isVisiblePathUnder('D:\\work', 'd:/work/src'), true);
  assert.equal(isVisiblePathUnder('D:\\work', 'D:\\work'), true);
  assert.equal(isVisiblePathUnder('D:\\work', 'D:\\workshop'), false);
  assert.equal(isVisiblePathUnder('D:\\work', undefined), false);
});

function fakeSpawnHost() {
  const calls = [];
  const stdout = { text: '', readFrom(offset) { return { text: this.text.slice(offset), lossy: false }; } };
  const handle = { done: Promise.resolve({ exitCode: 0, signal: null }), collected: { stdout, stderr: null } };
  const host = {
    async spawnTerminal() { return {}; },
    spawn(spec) { calls.push(spec); return handle; },
  };
  return { host, calls, handle };
}

const GIT_MAP = { distro: 'Debian', visibleRoot: 'D:\\work', hostRoot: '/home/g/project' };

test('git session-host 路由：本地 visible cwd 的 git discovery 进 WSL，Linux 路径输出映射回 D:\\ 坐标', async () => {
  const { host, calls, handle } = fakeSpawnHost();
  installSubprocessBridge(host, { distro: 'Debian' }, { gitHostForPath: () => GIT_MAP });
  const h = host.spawn({
    argv: ['git', 'rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-path', 'objects'],
    cwd: 'D:\\work',
    env: {
      GIT_OBJECT_DIRECTORY: 'C:\\temp\\objects',
      GIT_ALTERNATE_OBJECT_DIRECTORIES: 'D:\\work\\.git\\objects',
      GIT_CONFIG_COUNT: '0',
    },
  });
  const spec = calls[0];
  assert.ok(spec.argv[0].endsWith('wsl.exe'));
  assert.deepEqual(spec.argv.slice(1), ['-d', 'Debian', '--cd', '/home/g/project', '--exec', 'git', 'rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-path', 'objects']);
  assert.equal(spec.cwd, 'C:\\Windows');
  assert.equal(spec.env.GIT_OBJECT_DIRECTORY, '/mnt/c/temp/objects');
  assert.equal(spec.env.GIT_ALTERNATE_OBJECT_DIRECTORIES, '/home/g/project/.git/objects');
  assert.match(spec.env.WSLENV, /GIT_OBJECT_DIRECTORY/);
  handle.collected.stdout.text = '/home/g/project\n/home/g/project/.git\n/home/g/project/.git/objects\n';
  await h.done;
  assert.equal(
    h.collected.stdout.readFrom(0).text,
    'D:\\work\n\\\\wsl.localhost\\Debian\\home\\g\\project\\.git\n\\\\wsl.localhost\\Debian\\home\\g\\project\\.git\\objects\n',
  );
});

test('git session-host 路由：子目录 cwd 映射到 host 相对路径；未命中保持原 spawn', async () => {
  const { host, calls } = fakeSpawnHost();
  installSubprocessBridge(host, { distro: 'Debian' }, { gitHostForPath: (cwd) => (cwd === 'D:\\work\\src' ? GIT_MAP : undefined) });
  host.spawn({ argv: ['git', 'add', '--all'], cwd: 'D:\\work\\src', env: {} });
  assert.deepEqual(calls[0].argv.slice(1), ['-d', 'Debian', '--cd', '/home/g/project/src', '--exec', 'git', 'add', '--all']);
  host.spawn({ argv: ['git', 'status'], cwd: 'D:\\other', env: {} });
  assert.deepEqual(calls[1].argv, ['git', 'status']);
  assert.equal(calls[1].cwd, 'D:\\other');
  host.spawn({ argv: ['pwsh.exe', '-NoLogo'], cwd: 'D:\\work\\src', env: {} });
  assert.deepEqual(calls[2].argv, ['pwsh.exe', '-NoLogo']);
  assert.equal(calls[2].cwd, 'D:\\work\\src');
});

test('installSubprocessBridge：disposer 恢复原方法', async () => {
  const { host, calls } = fakeHost();
  const original = host.spawnTerminal;
  const restore = installSubprocessBridge(host, {});
  assert.notEqual(host.spawnTerminal, original);
  restore();
  assert.equal(host.spawnTerminal, original);
  await host.spawnTerminal({ argv: ['cmd.exe'], cwd: '\\\\wsl.localhost\\Ubuntu\\x' });
  assert.deepEqual(calls[0].argv, ['cmd.exe'], '恢复后不再改写');
});

test('installSubprocessBridge：hostForSession / gitHostForPath 抛错时写日志并保持宿主实现', async () => {
  const logs = [];
  const term = fakeHost();
  installSubprocessBridge(term.host, { distro: 'Debian' }, {
    log: (m) => logs.push(m),
    hostForSession: () => { throw new Error('registry down'); },
    gitHostForPath: () => { throw new Error('agents scan failed'); },
  });
  await term.host.spawnTerminal({ argv: ['powershell.exe'], cwd: 'D:\\project', env: { DSH_SESSION_ID: 's2' } });
  assert.deepEqual(term.calls[0].argv, ['powershell.exe']);
  assert.equal(term.calls[0].cwd, 'D:\\project');
  assert.equal(logs.some((l) => /终端主机查询失败.*s2.*registry down/.test(l)), true);

  const git = fakeSpawnHost();
  installSubprocessBridge(git.host, { distro: 'Debian' }, {
    log: (m) => logs.push(m),
    gitHostForPath: () => { throw new Error('agents scan failed'); },
  });
  git.host.spawn({ argv: ['git', 'status', '--porcelain'], cwd: 'D:\\project', env: {} });
  assert.deepEqual(git.calls[0].argv, ['git', 'status', '--porcelain']);
  assert.equal(git.calls[0].cwd, 'D:\\project');
  assert.equal(logs.some((l) => /git 主机查询失败.*D:\\project.*agents scan failed/.test(l)), true);
});

test('installSubprocessBridgeFromContext：按 live WSL 会话扫描得到 gitHostForPath；本地会话共用 cwd 时保守不改写', () => {
  const sWsl = { id: 's-wsl', header: { cwd: 'D:\\work' } };
  const sLocal = { id: 's-local', header: { cwd: 'D:\\work' } };
  const wd = {
    get: (s) => (s === sWsl || s === sLocal ? 'D:\\work' : undefined),
    host: (s) => (s === sWsl ? { id: 'wsl-Debian', cwd: '/home/g/project' } : undefined),
  };
  let agents = [{ id: 's-wsl', session: sWsl }];
  const { host, calls } = fakeSpawnHost();
  const ctx = {
    inject(keys, cb) {
      cb({
        get: (k) => (k === 'subprocess' ? host : k === 'agents' ? { list: () => agents } : k === 'workingDirectory' ? wd : undefined),
        effect: () => {},
      });
    },
  };
  installSubprocessBridgeFromContext(ctx, { distro: 'Debian', wslHome: '/home/g', cwd: '/home/g' });
  host.spawn({ argv: ['git', 'status'], cwd: 'D:\\work\\src', env: { GIT_ALTERNATE_OBJECT_DIRECTORIES: 'D:\\work\\.git\\objects' } });
  assert.deepEqual(calls[0].argv.slice(1), ['-d', 'Debian', '--cd', '/home/g/project/src', '--exec', 'git', 'status']);
  assert.equal(calls[0].env.GIT_ALTERNATE_OBJECT_DIRECTORIES, '/home/g/project/.git/objects');

  agents = [{ id: 's-wsl', session: sWsl }, { id: 's-local', session: sLocal }];
  host.spawn({ argv: ['git', 'status'], cwd: 'D:\\work', env: {} });
  assert.deepEqual(calls[1].argv, ['git', 'status']);
  assert.equal(calls[1].cwd, 'D:\\work');
});
