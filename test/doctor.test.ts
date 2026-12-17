import test from 'node:test';
import assert from 'node:assert/strict';
import { doctorReport } from '../src/doctor.ts';

test('doctor：全部正常 → ready', () => {
  const r = doctorReport({ platform: 'win32', distros: ['debian-u8-1'], distro: 'debian-u8-1', wslHome: '/home/g', cwd: '/home/g/p', versionResolved: '0.2.2-rc.2', drift: { drifted: false }, daemon: { present: true, running: true, reachable: true, detail: 'slot=0' }, proxy: { reachable: true, host: 'h', port: 1 }, configWarnings: [] });
  assert.equal(r.verdict, 'ready');
  assert.ok(r.text.includes('就绪'));
});

test('doctor：目标无法确定 → blocked，含补救', () => {
  const r = doctorReport({ platform: 'win32', distros: ['x'], targetIssue: '未配置 distro', versionResolved: 'v' });
  assert.equal(r.verdict, 'blocked');
  const t = r.checks.find((c) => c.id === 'target');
  assert.equal(t!.status, 'fail');
  assert.ok(t!.remedy && t!.remedy.length > 0);
});

test('doctor：发行版读不到 → blocked', () => {
  const r = doctorReport({ platform: 'win32', distrosReadFailed: true, distros: [] });
  assert.equal(r.verdict, 'blocked');
  assert.equal(r.checks.find((c) => c.id === 'distros')!.status, 'fail');
});

test('doctor：版本漂移 + 守护未运行 → degraded（非 blocked）', () => {
  const r = doctorReport({ platform: 'win32', distros: ['d'], distro: 'd', versionResolved: 'v', drift: { drifted: true, desktop: 'a', pin: 'b' }, daemon: { present: false }, proxy: { reachable: false } });
  assert.equal(r.verdict, 'degraded');
  assert.equal(r.checks.find((c) => c.id === 'drift')!.status, 'warn');
  assert.equal(r.checks.find((c) => c.id === 'daemon')!.status, 'warn');
});

test('doctor：非 win32 → blocked', () => {
  const r = doctorReport({ platform: 'linux', distros: ['d'], distro: 'd', versionResolved: 'v' });
  assert.equal(r.verdict, 'blocked');
  assert.equal(r.checks.find((c) => c.id === 'platform')!.status, 'fail');
});

test('doctor：exec-host 缺 bubblewrap → warn（不是 fail），并给出安装命令与边界', () => {
  const base = {
    platform: 'win32', distros: ['d'], distro: 'd', wslHome: '/home/u', cwd: '/home/u', versionResolved: 'v',
    drift: { drifted: false }, daemon: { present: true, running: true, reachable: true, detail: 'slot=0' },
    proxy: { reachable: true, host: 'h', port: 1 }, memory: { totalMB: 8000, freeMB: 4000, swapUsedPct: 0 },
    configWarnings: [],
  };
  const r = doctorReport({ ...base, bwrap: { present: false, searched: ['/usr/bin/bwrap', '/bin/bwrap'] } });
  assert.equal(r.verdict, 'degraded', '缺 bwrap 只影响受限 bash ⇒ warn/degraded，不阻塞文件工具');
  const c = r.checks.find((x) => x.id === 'bwrap')!;
  assert.equal(c.status, 'warn');
  assert.match(c.detail, /SANDBOX_UNAVAILABLE/);
  assert.match(c.detail, /文件读写、edit、patch 与围栏不受影响/);
  assert.ok(c.remedy && c.remedy.some((x) => x.includes('sudo apt-get update && sudo apt-get install -y bubblewrap')));
  assert.ok(c.remedy.some((x) => x.includes('command -v bwrap')));
});

test('doctor：bwrap 已装 → ok；未探测（execHost 关闭/发行版没跑）→ skip 且不出现在文本', () => {
  const base = { platform: 'win32', distros: ['d'], distro: 'd', versionResolved: 'v', memory: { totalMB: 8000, freeMB: 4000, swapUsedPct: 0 }, daemon: { present: true, running: true, reachable: true, detail: 'slot=0' }, proxy: { reachable: true, host: 'h', port: 1 } };
  const ok = doctorReport({ ...base, bwrap: { present: true, searched: ['/usr/bin/bwrap'] } });
  assert.equal(ok.checks.find((x) => x.id === 'bwrap')!.status, 'ok');
  const skipped = doctorReport({ ...base, bwrap: null });
  assert.equal(skipped.checks.find((x) => x.id === 'bwrap')!.status, 'skip');
  assert.equal(skipped.text.includes('bubblewrap'), false, 'skip 项不出现在诊断文本里');
});
