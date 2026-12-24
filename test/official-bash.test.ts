/**
 * official-bash：Windows 上复用官方 dsh-tool-bash 的解析、guard 与提示词纯函数。
 * 不启动 Electron；真正加载官方包由 Electron harness/实机验证。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  applyOfficialBash,
  bashToolGuidance,
  findOfficialBashModule,
  localBashDenial,
  officialBashAnchors,
  resolveBashDenial,
} from '../src/official-bash.ts';

test('officialBashAnchors：DSH_INSTALL_DIR 优先，且去重', () => {
  const a = officialBashAnchors({
    execPath: 'C:\\app\\DeepSeek Harness.exe',
    cwd: 'C:\\work',
    moduleUrl: 'file:///D:/plugin/lib/official-bash.js',
    installDir: 'C:\\install\\dsh',
  });
  assert.equal(a[0], path.join('C:\\install\\dsh', 'noop.js'));
  assert.equal(new Set(a).size, a.length);
});

test('findOfficialBashModule：依次尝试锚点，命中的路径返回；全部失败返回 null', () => {
  const tried = [];
  const found = findOfficialBashModule({
    anchors: ['a', 'b', 'c'],
    resolveModule: (anchor) => {
      tried.push(anchor);
      if (anchor === 'b') return 'X:/tool-bash/lib/index.js';
      throw new Error('missing');
    },
  });
  assert.equal(found, 'X:/tool-bash/lib/index.js');
  assert.deepEqual(tried, ['a', 'b']);
  assert.equal(findOfficialBashModule({ anchors: ['a'], resolveModule: () => { throw new Error('x'); } }), null);
});

test('localBashDenial：仅拦截 bash + 无 exec.host；WSL 主机和其它工具放行', () => {
  const denied = localBashDenial({ name: 'bash' });
  assert.ok(denied && /pwsh/.test(denied.reason) && /WSL/.test(denied.reason));
  assert.equal(localBashDenial({ name: 'bash', host: { id: 'wsl-debian-u8-1' } }), undefined);
  assert.equal(localBashDenial({ name: 'pwsh' }), undefined);
  assert.equal(localBashDenial(undefined), undefined);
});

test('localBashDenial：exec.host 缺失但会话仍选 WSL 时，不再说会话在 Windows', () => {
  const d = localBashDenial({ name: 'bash' }, { sessionHost: 'wsl-debian', handle: 'wsl-debian' });
  assert.ok(d);
  assert.match(d.reason, /without exec\.host/);
  assert.match(d.reason, /wsl-debian/);
  assert.match(d.reason, /retry/i);
  assert.doesNotMatch(d.reason, /This session is on the local Windows host/);
});

test('localBashDenial：会话选其它 host / 读取失败时给真实原因', () => {
  const other = localBashDenial({ name: 'bash' }, { sessionHost: 'ssh-box', handle: 'wsl-debian' });
  assert.ok(other);
  assert.match(other.reason, /targets host "ssh-box"/);
  const failed = localBashDenial({ name: 'bash' }, { lookupFailed: true, handle: 'wsl-debian' });
  assert.ok(failed);
  assert.match(failed.reason, /session host could not be read/);
});

test('resolveBashDenial：读取 policy 并记录拒绝日志；已带 exec.host 放行', () => {
  const logs = [];
  const policy = { currentHost: () => ({ kind: 'exec-host', id: 'wsl-debian', cwd: '/home/g' }) };
  const denied = resolveBashDenial(
    { name: 'bash', agent: { session: { id: 's1' } } },
    { policy, handle: 'wsl-debian', log: (l) => logs.push(l) },
  );
  assert.ok(denied);
  assert.match(denied.reason, /without exec\.host/);
  assert.ok(logs.some((l) => l.includes('official bash guard 拒绝调用') && l.includes('sessionHost=wsl-debian')));
  assert.equal(resolveBashDenial(
    { name: 'bash', host: { id: 'wsl-debian' } },
    { policy, handle: 'wsl-debian', log: (l) => logs.push(l) },
  ), undefined);
  const throwing = resolveBashDenial(
    { name: 'bash', agent: { session: { id: 's2' } } },
    { policy: { currentHost: () => { throw new Error('x'); } }, handle: 'wsl-debian', log: () => {} },
  );
  assert.ok(throwing);
  assert.match(throwing.reason, /session host could not be read/);
  const noPolicy = resolveBashDenial(
    { name: 'bash', agent: { session: { id: 's3' } } },
    { policy: undefined, handle: 'wsl-debian', log: () => {} },
  );
  assert.ok(noPolicy);
  assert.match(noPolicy.reason, /session host could not be read/);
  assert.doesNotMatch(noPolicy.reason, /This session is on the local Windows host/);
});

test('bashToolGuidance：WSL 主机提示用 bash 而非 pwsh；其它情况说明 bash 仅 WSL 可用', () => {
  const on = bashToolGuidance({ host: 'wsl-debian-u8-1', cwd: '/home/g/project' }, 'wsl-debian-u8-1', 'WSL · debian-u8-1');
  assert.match(on, /official bash tool/);
  assert.match(on, /Do not use pwsh/);
  assert.match(on, /wsl-debian-u8-1/);
  const off = bashToolGuidance(undefined, 'wsl-debian-u8-1', 'WSL · debian-u8-1');
  assert.match(off, /only after this session selects a WSL execution host/);
  assert.match(off, /use pwsh/);
  const local = bashToolGuidance({ host: 'other', cwd: '/' }, 'wsl-debian-u8-1', 'WSL · debian-u8-1');
  assert.equal(local, off);
});

test('applyOfficialBash：非 win32 不注入', () => {
  let injected = false;
  const ctx = { inject() { injected = true; }, effect() {} };
  applyOfficialBash(ctx, { distro: 'Debian' }, { platform: 'linux', log: () => {} });
  assert.equal(injected, false);
});

test('applyOfficialBash：execHost 关闭时不挂载', () => {
  let injected = false;
  const ctx = { inject() { injected = true; }, effect() {} };
  applyOfficialBash(ctx, { distro: 'Debian', execHost: false }, { platform: 'win32', log: () => {} });
  assert.equal(injected, false);
});

test('applyOfficialBash：win32 成功挂官方模块、装 local guard、注入 WSL 提示', async () => {
  const logs = [];
  const guards = [];
  const contexts = [];
  const applied = [];
  const fakeMod = {
    inject: ['tools', 'shell', 'systemPrompt', 'shellEnv', 'workingDirectory'],
    apply(child, config) {
      applied.push({ child, config });
      child.tools.register({ name: 'bash', host: 'bound', execute: async () => 'ok' });
    },
  };
  let injectedCb;
  const ctx = { inject(deps, cb) { injectedCb = cb; }, effect() {} };
  applyOfficialBash(ctx, { distro: 'debian', wslHome: '/home/g', cwd: '/home/g' }, {
    platform: 'win32',
    log: (l) => logs.push(l),
    anchors: ['anchor'],
    resolveModule: () => 'C:/fake/tool-bash/index.js',
    loadModule: async () => fakeMod,
  });
  // async IIFE resolves the module, then calls ctx.inject
  for (let i = 0; i < 20 && !injectedCb; i += 1) await new Promise((r) => setTimeout(r, 1));
  assert.ok(injectedCb, 'inject callback must be invoked');
  const tools = {
    register: () => () => {},
    guard: (g) => { guards.push(g); return () => {}; },
  };
  const sp = {
    getContextOrder: () => 500,
    context: (c) => { contexts.push(c); return () => {}; },
  };
  const policy = { currentHost: () => ({ kind: 'exec-host', id: 'wsl-debian', cwd: '/home/g/project' }) };
  const child = {
    tools, systemPrompt: sp, execHostPolicy: policy,
    get: (k) => ({ tools, systemPrompt: sp, execHostPolicy: policy }[k]),
  };
  injectedCb(child);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].config && Object.keys(applied[0].config).length, 0);
  assert.equal(guards.length, 1);
  assert.equal(guards[0]({ name: 'bash' })?.reason.includes('pwsh'), true);
  assert.equal(guards[0]({ name: 'bash', host: { id: 'wsl-debian' } }), undefined);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'remote-wsl:official-bash-guidance');
  assert.match(contexts[0].text({ agent: { session: {} } }), /official bash tool/);
  assert.ok(logs.some((l) => l.includes('official bash 已挂载')));
});

test('applyOfficialBash：找不到官方包时只记日志，不注入、不抛', async () => {
  const logs = [];
  let injected = false;
  const ctx = { inject() { injected = true; }, effect() {} };
  applyOfficialBash(ctx, { distro: 'debian' }, {
    platform: 'win32',
    log: (l) => logs.push(l),
    anchors: ['only'],
    resolveModule: () => { throw new Error('nope'); },
  });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(injected, false);
  assert.ok(logs.some((l) => l.includes('找不到 @deepseek-ai/dsh-tool-bash')));
});
