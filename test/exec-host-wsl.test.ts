/**
 * exec-host-wsl 单元：daemon 元数据解析 / 缓存路径 / wsl.exe argv 构造 / transport 生命周期。
 *
 * 不启动真实 WSL：用鸭子类型的假 subprocess 覆盖「上传→探测→启动→关闭」的协议面；
 * 真实守护握手由 `_tmp` 的独立 harness（Electron asar 内的官方 ExecHostRegistry）实测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { createHash } from 'node:crypto';
import {
  parseDaemonArtifact,
  daemonTargetPath,
  wslInvocationPrefix,
  buildUploadArgv,
  buildLaunchArgv,
  buildProbeRipgrepArgv,
  pickPosixRipgrep,
  findExecHostDaemon,
  createExecHostWslTransport,
  execHostRegistrationOf,
  installExecHostWsl,
  launchScript,
  relayTargetPath,
  loadRelaySource,
  UPLOAD_SCRIPT,
  CACHE_REL,
} from '../src/exec-host-wsl.ts';

const SRC = '// dsh-exec-host-daemon {"version":"9.9.9","protocol":{"major":1,"minor":0},"capabilities":[],"node":"^24"}\nconsole.log(1);\n';
const RELAY_SRC = '// relay fixture (unit test)\nconsole.log("relay");\n';
const RELAY_DIGEST = createHash('sha256').update(RELAY_SRC).digest('hex');
const ART = parseDaemonArtifact(SRC);
const CFG = { distro: 'Debian', wslHome: '/home/g', execHostNode: '', execHostRipgrep: '' };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('parseDaemonArtifact：读第一行元数据 + sha256；缺 banner/版本/协议都明确失败', () => {
  assert.equal(ART.version, '9.9.9');
  assert.equal(ART.protocolMajor, 1);
  assert.equal(ART.protocolMinor, 0);
  assert.equal(ART.digest.length, 64);
  assert.equal(ART.source, SRC);

  for (const bad of [
    '',
    'console.log(1)\n',
    '// dsh-exec-host-daemon not-json\n',
    '// dsh-exec-host-daemon {"protocol":{"major":1,"minor":0}}\n',
    '// dsh-exec-host-daemon {"version":"1","protocol":{"major":"1","minor":0}}\n',
  ]) {
    assert.throws(() => parseDaemonArtifact(bad), (e) => e.code === 'EXEC_HOST_WSL_DAEMON_INVALID', JSON.stringify(bad));
  }
});

test('daemonTargetPath：WSL 家目录下的稳定摘要文件名；缺家目录/协议明确失败', () => {
  const target = daemonTargetPath(CFG, ART);
  assert.equal(target, `/home/g/${CACHE_REL}/daemon-1-${ART.digest.slice(0, 16)}.js`);
  assert.throws(() => daemonTargetPath({ wslHome: '' }, ART), (e) => e.code === 'EXEC_HOST_WSL_NO_HOME');
  assert.throws(() => daemonTargetPath({ wslHome: 'C:\\x' }, ART), (e) => e.code === 'EXEC_HOST_WSL_NO_HOME');
});

test('wslInvocationPrefix / buildLaunchArgv：distro、--cd、node、rg 都是位置参数，不拼进脚本', () => {
  assert.deepEqual(wslInvocationPrefix(CFG), ['-d', 'Debian', '--cd', '/home/g']);
  assert.deepEqual(wslInvocationPrefix({ distro: 'Debian', wslHome: '' }), ['-d', 'Debian']);
  assert.throws(() => wslInvocationPrefix({ distro: ' ' }), (e) => e.code === 'EXEC_HOST_WSL_NO_DISTRO');

  const argv = buildLaunchArgv(
    { ...CFG, execHostNode: '/opt/node with space/bin/node' },
    { relayPath: '/home/g/r.js', daemonPath: '/home/g/d.js', ripgrep: '/usr/bin/rg' },
  );
  // -d Debian --cd /home/g --exec bash -c <script> <tag> <relay> <node> <daemon> <rg>
  assert.equal(argv[7], launchScript(true));
  assert.deepEqual(argv.slice(8), ['dsh-remote-wsl-exec-host', '/home/g/r.js', '/opt/node with space/bin/node', '/home/g/d.js', '/usr/bin/rg']);
  assert.match(argv[7], /exec "\$2" "\$1" "\$3" serve --stdio --ripgrep "\$4"/);
  assert.match(argv[7], /export PATH="\$HOME\/\.local\/bin:\$HOME\/\.local\/share\/mise\/shims:\$PATH"/);

  const noRg = buildLaunchArgv(CFG, { relayPath: '/home/g/r.js', daemonPath: '/home/g/d.js' });
  assert.equal(noRg[7], launchScript(false));
  assert.deepEqual(noRg.slice(8), ['dsh-remote-wsl-exec-host', '/home/g/r.js', 'node', '/home/g/d.js']);
  assert.doesNotMatch(noRg[7], /\$4/);

  const upload = buildUploadArgv(CFG, ART.digest, '/home/g/x.js');
  assert.equal(upload[7], UPLOAD_SCRIPT);
  assert.deepEqual(upload.slice(8), ['dsh-remote-wsl-exec-host', ART.digest, '/home/g/x.js']);
  assert.match(UPLOAD_SCRIPT, /if \[ "\$got" != "\$1" \]; then/);
  assert.match(UPLOAD_SCRIPT, /mv -f -- "\$tmp" "\$2"/);

  const probe = buildProbeRipgrepArgv(CFG);
  assert.match(probe[7], /\$HOME\/\.local\/bin\/rg/);
  assert.match(probe[7], /command -v rg/);
});

test('relayTargetPath / loadRelaySource：按摘要命名；从同目录加载到 relay 源码', () => {
  assert.equal(relayTargetPath(CFG, RELAY_DIGEST), `/home/g/${CACHE_REL}/relay-${RELAY_DIGEST.slice(0, 16)}.js`);
  const src = loadRelaySource();
  assert.equal(typeof src, 'string');
  assert.match(src, /runRelayMain/);
  assert.match(src, /createV8ToNeutralFrames/);
});

test('pickPosixRipgrep：只要 POSIX 绝对路径，忽略 Windows .exe 与空行', () => {
  assert.equal(pickPosixRipgrep('C:\\tools\\rg.exe\r\n/usr/bin/rg\r\n'), '/usr/bin/rg');
  assert.equal(pickPosixRipgrep('\n\n'), '');
  assert.equal(pickPosixRipgrep('C:\\tools\\rg.exe\n'), '');
  assert.equal(pickPosixRipgrep(undefined), '');
});

test('findExecHostDaemon：按锚点顺序解析，跳过失败锚点；都不行返回 null', () => {
  const anchors = ['a', 'b', 'c'];
  const seen = [];
  const found = findExecHostDaemon({
    anchors,
    resolveModule: (anchor) => {
      seen.push(anchor);
      if (anchor === 'a') throw new Error('not found');
      return anchor === 'b' ? '/fake/daemon.js' : null;
    },
    readFile: (p) => { assert.equal(p, '/fake/daemon.js'); return SRC; },
  });
  assert.equal(found.artifactPath, '/fake/daemon.js');
  assert.equal(found.version, '9.9.9');
  assert.deepEqual(seen, ['a', 'b']);
  assert.equal(findExecHostDaemon({ anchors, resolveModule: () => { throw new Error('x'); }, readFile: () => SRC }), null);
});

test('execHostRegistrationOf：默认 handle/display；显式关闭或未解析发行版时不注册', () => {
  assert.deepEqual(execHostRegistrationOf({ distro: 'Debian', wslHome: '/home/g' }), {
    handle: 'wsl-Debian', displayName: 'WSL · Debian', distro: 'Debian',
  });
  assert.deepEqual(execHostRegistrationOf({ distro: 'Debian', execHostHandle: 'h', execHostDisplayName: 'D' }), {
    handle: 'h', displayName: 'D', distro: 'Debian',
  });
  assert.equal(execHostRegistrationOf({ distro: 'Debian', execHost: false }), null);
  assert.equal(execHostRegistrationOf({ distro: '' }), null);
});

/** 假 subprocess：区分 upload / probe / launch 三种 wsl.exe 调用，记录 argv 与 stdin。 */
function makeFakeSubprocess({ rgStdout = '/usr/bin/rg\n', failUploads = 0 } = {}) {
  const calls = [];
  const handles = [];
  const chunks = [];
  let uploadsLeftToFail = failUploads;
  const subprocess = {
    async resolveExecutable(name) {
      assert.equal(name, 'wsl.exe');
      return 'C:\\Windows\\System32\\wsl.exe';
    },
    spawn(spec) {
      const argv = spec.argv;
      const script = argv[argv.indexOf('-c') + 1];
      let role;
      if (script === UPLOAD_SCRIPT) role = 'upload';
      else if (script.includes('command -v rg')) role = 'probe';
      else if (script.includes('serve --stdio')) role = 'launch';
      else throw new Error('unknown fake wsl call: ' + script);
      const record = { role, argv, spec };
      calls.push(record);
      const done = deferred();
      const collected = { stdout: { readFrom: () => ({ text: '', lossy: false }) }, stderr: { readFrom: () => ({ text: '', lossy: false }) } };
      if (role === 'upload') {
        const target = argv[argv.length - 1];
        const stdin = new Writable({
          write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
          final(cb) {
            if (uploadsLeftToFail > 0) {
              uploadsLeftToFail -= 1;
              collected.stderr = { readFrom: () => ({ text: 'dsh-exec-host-wsl: daemon digest mismatch', lossy: false }) };
              done.resolve({ exitCode: 3, signal: null });
            } else {
              collected.stdout = { readFrom: () => ({ text: `${target}\n`, lossy: false }) };
              done.resolve({ exitCode: 0, signal: null });
            }
            cb();
          },
        });
        const handle = { stdin, stdout: undefined, collected, done: done.promise, terminate() {} };
        handles.push(handle);
        return handle;
      }
      if (role === 'probe') {
        collected.stdout = { readFrom: () => ({ text: rgStdout, lossy: false }) };
        done.resolve({ exitCode: 0, signal: null });
        const handle = { stdin: undefined, stdout: undefined, collected, done: done.promise, terminate() {} };
        handles.push(handle);
        return handle;
      }
      // launch：长连接 —— stdout 给 input，stdin 收 host 的 output；terminate 时 done 以 signal 结束
      const stdout = new PassThrough();
      const stdin = new PassThrough();
      const handle = {
        stdin, stdout, collected, done: done.promise,
        terminate() { done.resolve({ exitCode: null, signal: 'SIGTERM' }); },
      };
      handles.push(handle);
      return handle;
    },
  };
  return { subprocess, calls, handles, chunks };
}

test('transport：首次 open 上传+探测+启动；第二次复用准备结果但新起守护；close→ended 带原因', async () => {
  const fake = makeFakeSubprocess();
  const transport = createExecHostWslTransport({ cfg: CFG, subprocess: fake.subprocess, bundle: { source: SRC }, relaySource: RELAY_SRC });

  const ch1 = await transport.open({});
  assert.equal(ch1.security.kind, 'authenticated-transport');
  assert.deepEqual(fake.calls.map((c) => c.role), ['upload', 'upload', 'probe', 'launch']);
  assert.deepEqual(fake.chunks[0], Buffer.from(SRC, 'utf8'));
  assert.deepEqual(fake.chunks[1], Buffer.from(RELAY_SRC, 'utf8'));
  const target = `/home/g/${CACHE_REL}/daemon-1-${ART.digest.slice(0, 16)}.js`;
  const relayTarget = relayTargetPath(CFG, RELAY_DIGEST);
  assert.equal(fake.calls[0].argv.at(-2), ART.digest);
  assert.equal(fake.calls[0].argv.at(-1), target);
  assert.equal(fake.calls[1].argv.at(-2), RELAY_DIGEST);
  assert.equal(fake.calls[1].argv.at(-1), relayTarget);
  const launch1 = fake.calls[3].argv;
  // fake 的 argv[0] 是 wsl.exe：tag 在 [9]，relay[10]，node[11]，daemon[12]，rg[13]
  assert.equal(launch1[10], relayTarget);
  assert.equal(launch1[11], 'node');
  assert.equal(launch1[12], target);
  assert.equal(launch1.at(-1), '/usr/bin/rg');
  // channel.input/output 现在是转码 Transform（不再是 wsl.exe 的裸管道）
  assert.notEqual(ch1.input, fake.handles[3].stdout);
  assert.notEqual(ch1.output, fake.handles[3].stdin);
  assert.equal(typeof ch1.input.pipe, 'function');
  assert.equal(typeof ch1.output.write, 'function');

  const ch2 = await transport.open({});
  assert.deepEqual(fake.calls.map((c) => c.role), ['upload', 'upload', 'probe', 'launch', 'launch']);
  assert.notEqual(ch1.input, ch2.input);
  ch1.close();
  ch2.close();
  const reason1 = await ch1.ended;
  assert.ok(reason1 instanceof Error);
  assert.match(reason1.message, /SIGTERM/);
  assert.equal(reason1.message.includes('dsh-exec-host-wsl'), true);
});

test('transport：显式 execHostRipgrep 不探测；execHostNode 透传到启动参数', async () => {
  const fake = makeFakeSubprocess();
  const cfg = { ...CFG, execHostRipgrep: '/opt/rg', execHostNode: '/opt/node/bin/node' };
  const transport = createExecHostWslTransport({ cfg, subprocess: fake.subprocess, bundle: { source: SRC }, relaySource: RELAY_SRC });
  await transport.open({});
  assert.deepEqual(fake.calls.map((c) => c.role), ['upload', 'upload', 'launch']);
  const launch = fake.calls[2].argv;
  assert.equal(launch[11], '/opt/node/bin/node');
  assert.equal(launch.at(-1), '/opt/rg');
});

test('transport：resolveCfg 在首次 open 时解析非默认发行版的家目录（多发行版延迟探测）', async () => {
  const fake = makeFakeSubprocess();
  const base = { ...CFG, distro: 'Ubuntu', wslHome: '' };
  let resolved = 0;
  const transport = createExecHostWslTransport({
    cfg: base,
    subprocess: fake.subprocess,
    bundle: { source: SRC },
    relaySource: RELAY_SRC,
    resolveCfg: async () => {
      resolved += 1;
      return { ...base, wslHome: '/home/u' };
    },
  });
  const ch = await transport.open({});
  assert.equal(resolved, 1);
  const target = `/home/u/${CACHE_REL}/daemon-1-${ART.digest.slice(0, 16)}.js`;
  assert.equal(fake.calls[0].argv.at(-1), target, '上传目标用解析出的家目录');
  const launch = fake.calls[3].argv;
  assert.ok(launch.includes('/home/u'), '启动命令带 --cd /home/u');
  ch.close();
  await ch.ended;
});

test('transport：上传失败后不缓存失败，下一次 open 会重传并成功', async () => {
  const fake = makeFakeSubprocess({ failUploads: 1 });
  const transport = createExecHostWslTransport({ cfg: CFG, subprocess: fake.subprocess, bundle: { source: SRC }, relaySource: RELAY_SRC });
  await assert.rejects(() => transport.open({}), (e) => e.code === 'EXEC_HOST_WSL_BOOTSTRAP_FAILED' && /digest mismatch/.test(e.message));
  assert.deepEqual(fake.calls.map((c) => c.role), ['upload']);

  const ch = await transport.open({});
  assert.ok(ch.input);
  assert.deepEqual(fake.calls.map((c) => c.role), ['upload', 'upload', 'upload', 'probe', 'launch']);
  ch.close();
  await ch.ended;
});

test('installExecHostWsl：向 ctx.execHosts 注册 wsl-<distro>，卸载时调用 disposer；冲突不冒泡', () => {
  if (process.platform !== 'win32') return; // install 只在 Windows 上启用
  const logs = [];
  const registered = [];
  const disposers = [];
  const effects = [];
  const fakeChild = {
    get(key) {
      if (key === 'execHosts') {
        return {
          handle: (value) => `brand:${value}`,
          register(info, transport) {
            if (registered.some((r) => r.info.handle === info.handle)) throw new Error('already registered');
            registered.push({ info, transport });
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
  const cfg = { distro: 'Debian', wslHome: '/home/g', execHost: true, execHostHandle: '', execHostDisplayName: '', execHostNode: '', execHostRipgrep: '' };
  installExecHostWsl(fakeCtx, cfg, { log: (line) => logs.push(line) });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].info.handle, 'brand:wsl-Debian');
  assert.equal(registered[0].info.displayName, 'WSL · Debian');
  assert.equal(typeof registered[0].transport.open, 'function');
  assert.equal(effects.length, 1);
  const cleanup = effects[0]();
  assert.equal(typeof cleanup, 'function');
  cleanup();
  assert.deepEqual(disposers, ['brand:wsl-Debian']);
  assert.ok(logs.some((l) => /已注册.*wsl-Debian/.test(l)));

  // handle 冲突：仅记日志，不抛出（不破坏插件加载）
  const conflictLogs = [];
  installExecHostWsl(fakeCtx, cfg, { log: (line) => conflictLogs.push(line) });
  assert.equal(registered.length, 1);
  assert.ok(conflictLogs.some((l) => /注册失败.*already registered/.test(l)));

  // 显式关闭 / 非 exec-host 服务（inject 不触发）都不注册
  let injected = 0;
  installExecHostWsl({ inject() { injected += 1; } }, { ...cfg, execHost: false }, { log: () => {} });
  assert.equal(injected, 0);
});

test('installExecHostWsl：subprocess 稍后就绪时，第二次注入仍能完成注册（不因服务时序静默跳过）', () => {
  if (process.platform !== 'win32') return;
  const logs = [];
  const registered = [];
  const pendingInjects = new Map();
  const ctx = {
    inject(names, cb) {
      pendingInjects.set(names.join(','), cb);
    },
  };
  const execHosts = {
    handle: (value) => `brand:${value}`,
    register(info, transport) {
      registered.push({ info, transport });
      return () => {};
    },
  };
  const hostChild = {
    get(key) { return key === 'execHosts' ? execHosts : undefined; }, // 此刻还没有 subprocess
    effect() {},
  };
  const subChild = {
    get(key) {
      return key === 'subprocess' ? { resolveExecutable: async () => 'wsl.exe', spawn() { throw new Error('not used'); } } : undefined;
    },
  };
  const cfg = { distro: 'Debian', wslHome: '/home/g', execHost: true, execHostHandle: '', execHostDisplayName: '', execHostNode: '', execHostRipgrep: '' };
  installExecHostWsl(ctx, cfg, { log: (line) => logs.push(line) });
  assert.deepEqual([...pendingInjects.keys()], ['execHosts']);
  pendingInjects.get('execHosts')(hostChild);
  assert.equal(registered.length, 0, '还没拿到 subprocess 时不应先注册半成品');
  assert.ok(logs.some((l) => /等待 subprocess/.test(l)));
  assert.deepEqual([...pendingInjects.keys()], ['execHosts', 'subprocess']);
  pendingInjects.get('subprocess')(subChild);
  assert.equal(registered.length, 1, 'subprocess 就绪后应完成注册');
  assert.equal(registered[0].info.handle, 'brand:wsl-Debian');
  assert.ok(logs.some((l) => /已注册.*wsl-Debian/.test(l)));
});
