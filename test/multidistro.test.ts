/**
 * 多发行版：选择与切换的回归锁。
 *
 * 覆盖四层：
 *   1. 执行主机注册：每台发行版一个 handle（默认发行版可被 execHostHandle 覆盖，其它固定 wsl-<distro>）；
 *   2. 目标解析：工具的可选 distro 参数 → 该发行版的配置；名字写错不回落；
 *   3. 会话路由：UNC cwd 属于哪台发行版就选哪台主机；允许列表含全部 WSL 主机（模型可 change_host 切换）；
 *   4. 宿主感知层：按会话当前主机 handle 找回发行版（文件树/文件捕获/终端）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULTS } from '../src/config.ts';
import {
  execHostRegistrationFor,
  execHostRegistrationsOf,
  execHostRegistrationOf,
  installExecHostWsl,
} from '../src/exec-host-wsl.ts';
import {
  selectableDistros,
  resolveTargetDistro,
  distroRegistrationsFor,
  resolveDistroHomeAsync,
  registrationIndex,
  peekDistroHome,
} from '../src/distros.ts';
import { rememberDistroHome } from '../src/target-detect.ts';
import { resetTargetDetection } from '../src/config.ts';
import { decideHostRoute, apply as applyHostRoute } from '../src/host-route.ts';
import { resolveRemoteWorkspace, mapVisiblePathToHost, visiblePathFromHost } from '../src/client-host-aware.ts';
import { wrapRemoteProcessPath } from '../src/remote-changes.ts';
import { registerTools } from '../src/register-tools.ts';

const BASE = { ...DEFAULTS, distro: 'Debian', wslHome: '/home/g', cwd: '/home/g', execHost: true };

test('selectableDistros：过滤 Docker Desktop 自带发行版；只剩它们时保留', () => {
  assert.deepEqual(selectableDistros(['docker-desktop', 'Debian', 'docker-desktop-data', 'Ubuntu']), ['Debian', 'Ubuntu']);
  assert.deepEqual(selectableDistros(['docker-desktop', 'docker-desktop-data']), ['docker-desktop', 'docker-desktop-data']);
  assert.deepEqual(selectableDistros(null), []);
});

test('execHostRegistrationsOf：默认发行版在前 + 发现的发行版去重；handle 覆盖只作用于默认发行版', () => {
  const regs = execHostRegistrationsOf(BASE, ['Ubuntu-24.04', 'Debian', 'Ubuntu-24.04']);
  assert.deepEqual(regs, [
    { handle: 'wsl-Debian', displayName: 'WSL · Debian', distro: 'Debian' },
    { handle: 'wsl-Ubuntu-24.04', displayName: 'WSL · Ubuntu-24.04', distro: 'Ubuntu-24.04' },
  ]);
  const custom = execHostRegistrationsOf({ ...BASE, execHostHandle: 'custom', execHostDisplayName: 'Custom' }, ['Ubuntu']);
  assert.equal(custom[0].handle, 'custom');
  assert.equal(custom[0].displayName, 'Custom');
  assert.equal(custom[1].handle, 'wsl-Ubuntu', '其它发行版不能被默认的 handle 覆盖撞名');
  assert.equal(custom[1].displayName, 'WSL · Ubuntu');
  assert.deepEqual(execHostRegistrationsOf({ ...BASE, execHost: false }, ['Ubuntu']), []);
});

test('execHostRegistrationFor：非默认发行版固定 wsl-<distro>；默认发行版沿用原规则', () => {
  assert.deepEqual(execHostRegistrationFor(BASE, 'Ubuntu'), { handle: 'wsl-Ubuntu', displayName: 'WSL · Ubuntu', distro: 'Ubuntu' });
  assert.deepEqual(execHostRegistrationFor(BASE, 'Debian'), execHostRegistrationOf(BASE));
  assert.equal(execHostRegistrationFor({ ...BASE, execHost: false }, 'Ubuntu'), null);
});

test('distroRegistrationsFor：每台发行版都带延迟解析的 resolveCfg', async () => {
  const regs = distroRegistrationsFor(BASE, { distros: ['Debian', 'Ubuntu'] });
  assert.deepEqual(regs.map((r) => r.handle), ['wsl-Debian', 'wsl-Ubuntu']);
  assert.equal(typeof regs[0].resolveCfg, 'function');
  assert.equal(typeof regs[1].resolveCfg, 'function');
  // 默认发行版：resolveCfg 直接返回原配置（不探测）
  const cfg0 = await regs[0].resolveCfg();
  assert.equal(cfg0, BASE);
  const index = registrationIndex(regs);
  assert.equal(index.get('wsl-Ubuntu').distro, 'Ubuntu');
});

test('resolveTargetDistro：空/默认返回原配置；已知发行版换配置；未知名字明确报错不回落', () => {
  assert.equal(resolveTargetDistro(BASE, ''), BASE);
  assert.equal(resolveTargetDistro(BASE, 'Debian'), BASE);
  const ubuntu = resolveTargetDistro(BASE, 'Ubuntu', ['Debian', 'Ubuntu']);
  assert.equal(ubuntu.distro, 'Ubuntu');
  assert.throws(() => resolveTargetDistro(BASE, 'NoSuchDistro', ['Debian', 'Ubuntu']), /未知发行版 "NoSuchDistro"/);
});

test('发行版名大小写不敏感：注册去重；默认发行版的大小写变体仍命中默认配置', () => {
  const regs = execHostRegistrationsOf(BASE, ['Ubuntu', 'ubuntu']);
  assert.deepEqual(regs.map((r) => r.handle), ['wsl-Debian', 'wsl-Ubuntu']);
  assert.equal(resolveTargetDistro(BASE, 'debian', ['Debian', 'Ubuntu']), BASE);
});

test('resolveDistroHomeAsync：默认发行版直接用已归一配置的 wslHome，不探测', async () => {
  assert.equal(await resolveDistroHomeAsync('Debian', BASE), '/home/g');
  assert.equal(await resolveDistroHomeAsync('', BASE), '');
});

test('decideHostRoute：registrations 按 UNC 里的 distro 匹配对应执行主机', () => {
  const registrations = [
    { handle: 'wsl-Debian', distro: 'Debian' },
    { handle: 'wsl-Ubuntu', distro: 'Ubuntu' },
  ];
  const d = decideHostRoute({
    source: 'startup',
    cwd: '\\\\wsl.localhost\\Ubuntu\\home\\u\\project',
    hasSelection: false,
    registeredHosts: ['wsl-Debian', 'wsl-Ubuntu'],
    registrations,
  });
  assert.equal(d.route, true);
  assert.equal(d.handle, 'wsl-Ubuntu');
  assert.equal(d.cwd, '/home/u/project');
  const none = decideHostRoute({
    source: 'startup',
    cwd: '\\\\wsl.localhost\\Alpine\\home\\a\\project',
    hasSelection: false,
    registeredHosts: ['wsl-Debian', 'wsl-Ubuntu'],
    registrations,
  });
  assert.equal(none.route, false);
});

test('host-route apply：Ubuntu UNC 会话选 wsl-Ubuntu，允许列表含全部 WSL 主机以支持 change_host 切换', async () => {
  const registrations = [
    { handle: 'wsl-Debian', displayName: 'WSL · Debian', distro: 'Debian' },
    { handle: 'wsl-Ubuntu', displayName: 'WSL · Ubuntu', distro: 'Ubuntu' },
  ];
  const handlers = [];
  const calls = [];
  const current = new Map();
  const policy = {
    currentHost: (session) => current.get(session) ?? { kind: 'local' },
    setAllowedHosts: (session, hosts) => calls.push({ kind: 'allow', hosts }),
    async setCurrentHost(agent, host) {
      calls.push({ kind: 'current', host });
      current.set(agent.session, host);
    },
  };
  const ctx = {
    inject(_keys, cb) {
      cb({
        get: (key) => {
          if (key === 'execHostPolicy') return policy;
          if (key === 'execHosts') return { list: () => registrations.map((r) => ({ handle: r.handle })) };
          return undefined;
        },
        on: (event, fn) => handlers.push({ event, fn }),
      });
    },
  };
  // 已缓存的家目录优先用于其它发行版的默认 cwd（不探测、不拉起发行版）；未知才回落 `/`。
  resetTargetDetection();
  rememberDistroHome('Debian', '/home/g');
  try {
    applyHostRoute(ctx, { distro: 'Debian', wslHome: '/home/g', cwd: '/home/g', autoHost: true }, { log: () => {}, registrations });
    const session = { header: { cwd: '\\\\wsl.localhost\\Ubuntu\\home\\u\\project' } };
    await handlers[0].fn({ source: 'startup', agent: { id: 's1', session } });
    const currentCalls = calls.filter((c) => c.kind === 'current');
    assert.deepEqual(currentCalls[0].host, { kind: 'exec-host', id: 'wsl-Ubuntu', cwd: '/home/u/project' });
    const allow = calls.find((c) => c.kind === 'allow');
    assert.deepEqual(allow.hosts, [
      { kind: 'exec-host', id: 'wsl-Debian', cwd: '/home/g' },
      { kind: 'exec-host', id: 'wsl-Ubuntu', cwd: '/home/u/project' },
    ]);
  } finally {
    resetTargetDetection();
  }
});

test('家目录缓存：remember 的值立即被同步 peek 看到；只接受合法绝对路径', () => {
  resetTargetDetection();
  try {
    assert.equal(peekDistroHome('Ubuntu-Test'), '');
    assert.equal(rememberDistroHome('Ubuntu-Test', 'relative/path'), '');
    assert.equal(peekDistroHome('Ubuntu-Test'), '');
    assert.equal(rememberDistroHome('Ubuntu-Test', '/home/u/'), '/home/u');
    assert.equal(peekDistroHome('Ubuntu-Test'), '/home/u');
  } finally {
    resetTargetDetection();
  }
});

test('resolveRemoteWorkspace：按会话当前主机 handle 找回发行版（不是固定配置那台）', async () => {
  const registrations = [
    { handle: 'wsl-Debian', distro: 'Debian' },
    { handle: 'wsl-Ubuntu', distro: 'Ubuntu' },
  ];
  const session = { id: 'live-2' };
  const target = await resolveRemoteWorkspace({
    scope: { sessionId: 'live-2', workspaceRoot: '\\\\wsl.localhost\\Ubuntu\\home\\u\\project' },
    sessions: { get: (id) => (id === 'live-2' ? session : undefined) },
    workingDirectory: {
      host: (s) => (s === session ? { id: 'wsl-Ubuntu', cwd: '/home/u/project' } : undefined),
      get: () => '\\\\wsl.localhost\\Ubuntu\\home\\u\\project',
    },
    registrations,
  });
  assert.deepEqual(target, {
    visibleRoot: '\\\\wsl.localhost\\Ubuntu\\home\\u\\project',
    hostRoot: '/home/u/project',
    distro: 'Ubuntu',
  });
  const other = await resolveRemoteWorkspace({
    scope: { sessionId: 'live-2', workspaceRoot: 'D:\\work' },
    sessions: { get: () => session },
    workingDirectory: { host: () => ({ id: 'ssh-other', cwd: '/srv' }), get: () => 'D:\\work' },
    registrations,
  });
  assert.equal(other, undefined);
});

test('resolveRemoteWorkspace：change_host 到另一发行版后改用该发行版 UNC 根，旧根记为 aliasRoot', async () => {
  const registrations = [
    { handle: 'wsl-Debian', distro: 'Debian' },
    { handle: 'wsl-Ubuntu', distro: 'Ubuntu' },
  ];
  const session = { id: 'live-3' };
  const oldRoot = '\\\\wsl.localhost\\Debian\\home\\g\\project';
  const target = await resolveRemoteWorkspace({
    scope: { sessionId: 'live-3', workspaceRoot: oldRoot },
    sessions: { get: () => session },
    workingDirectory: { host: () => ({ id: 'wsl-Ubuntu', cwd: '/' }), get: () => oldRoot },
    registrations,
  });
  assert.equal(target.distro, 'Ubuntu');
  assert.equal(target.visibleRoot, '\\\\wsl.localhost\\Ubuntu\\');
  assert.equal(target.hostRoot, '/');
  assert.equal(target.aliasRoot, oldRoot);
  const mapping = target;
  assert.equal(mapVisiblePathToHost('\\\\wsl.localhost\\Debian\\home\\g\\project\\src\\a.ts', mapping), '/src/a.ts');
  assert.equal(mapVisiblePathToHost('\\\\wsl.localhost\\Ubuntu\\srv\\b', mapping), '/srv/b');
  assert.equal(visiblePathFromHost('/srv/b', mapping), '\\\\wsl.localhost\\Ubuntu\\srv\\b');
});

test('wrapRemoteProcessPath：多 handle 时按 handle 找回对应发行版的 UNC', () => {
  const service = { processPath: (target) => `raw:${target?.targetKey ?? ''}` };
  const restore = wrapRemoteProcessPath(service, {
    registrations: [
      { handle: 'wsl-Debian', distro: 'Debian' },
      { handle: 'wsl-Ubuntu', distro: 'Ubuntu' },
    ],
  });
  assert.equal(
    service.processPath({ targetKey: 'wsl-Ubuntu\0/home/u/x.txt' }),
    '\\\\wsl.localhost\\Ubuntu\\home\\u\\x.txt',
  );
  assert.equal(service.processPath({ targetKey: 'ssh-other\0/home/u/x.txt' }), 'raw:ssh-other\0/home/u/x.txt');
  restore();
  assert.equal(service.processPath({ targetKey: 'wsl-Ubuntu\0/home/u/x.txt' }), 'raw:wsl-Ubuntu\0/home/u/x.txt');
});

test('installExecHostWsl：按 registrations 为每台发行版注册执行主机；异步发现的新发行版可 sync 补注册并统一回收', () => {
  if (process.platform !== 'win32') return;
  const registered = [];
  const disposers = [];
  const effects = [];
  const fakeChild = {
    get(key) {
      if (key === 'execHosts') {
        return {
          handle: (value) => `brand:${value}`,
          register(info) {
            registered.push(info);
            return () => disposers.push(info.handle);
          },
        };
      }
      if (key === 'subprocess') return { resolveExecutable: async () => 'wsl.exe', spawn() { throw new Error('not used'); } };
      return undefined;
    },
    effect(factory) { effects.push(factory); },
  };
  const fakeCtx = { inject(names, cb) { assert.deepEqual(names, ['execHosts']); cb(fakeChild); } };
  const registrations = [{ handle: 'wsl-Debian', displayName: 'WSL · Debian', distro: 'Debian' }];
  const installed = installExecHostWsl(fakeCtx, BASE, { log: () => {}, registrations });
  assert.deepEqual(registered.map((r) => r.handle), ['brand:wsl-Debian']);
  // 启动期异步发现新发行版：追加进同一个共享数组，再 sync 补注册。
  registrations.push({
    handle: 'wsl-Ubuntu',
    displayName: 'WSL · Ubuntu',
    distro: 'Ubuntu',
    resolveCfg: async () => ({ ...BASE, distro: 'Ubuntu', wslHome: '/home/u', cwd: '/home/u' }),
  });
  installed.sync();
  assert.deepEqual(registered.map((r) => r.handle), ['brand:wsl-Debian', 'brand:wsl-Ubuntu']);
  assert.equal(effects.length, 1);
  effects[0]()();
  assert.deepEqual(disposers, ['brand:wsl-Debian', 'brand:wsl-Ubuntu']);
});

test('registerTools：工具的 distro 参数经 cfgFor 选配置（wsl_exec）', async () => {
  const tools = [];
  const ctx = { inject: (_deps, cb) => cb({ get: () => ({ register: (t) => tools.push(t) }) }) };
  const seen = [];
  const base = { ...DEFAULTS };
  registerTools({
    ctx,
    config: base,
    version: { version: null },
    resolveVersion: () => ({ version: null, desktopVersion: null, pin: null, drift: null }),
    daemonState: { info: null, port: null, notes: [], collisions: [], lastSessionByKey: new Map() },
    logDaemon: () => {},
    machineLine: () => '',
    ensureDaemonReady: () => { throw new Error('not expected'); },
    isTransportFailure: () => false,
    priorSessionFor: () => null,
    listDistros: () => ['Debian', 'Ubuntu'],
    listDistrosAsync: async () => ['Debian', 'Ubuntu'],
    getRuntime: () => null,
    runtimes: new Map(),
    webHosts: new Map(),
    ensureSwept: async () => {},
    warmInBackground: () => {},
    cfgFor: (d) => {
      seen.push(d);
      return { ...base, distro: d || 'Debian', wslHome: '', cwd: '' };
    },
  });
  const exec = tools.find((t) => t.name === 'wsl_exec');
  assert.ok(exec?.parameters?.properties?.distro, 'wsl_exec 应有可选 distro 参数');
  const out = String(await exec.execute({ command: 'echo hi', distro: 'Ubuntu' }, {}));
  assert.deepEqual(seen, ['Ubuntu']);
  assert.match(out, /127|未能自动探测/);
});
