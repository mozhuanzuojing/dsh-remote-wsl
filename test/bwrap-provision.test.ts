/**
 * bwrap-provision：无 sudo 的 bubblewrap 安装脚本/结果整理/依赖注入。
 * 不真的运行 apt-get；真机验证通过 wsl_tools({action:"install",tool:"bwrap"}) 或在 WSL 里执行同一脚本。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { bwrapInstallScript, installBwrap, summarizeBwrapInstall } from '../src/bwrap-provision.ts';

test('bwrapInstallScript：固定脚本用 apt-get download + dpkg-deb -x，只装用户目录、不调用 sudo', () => {
  const s = bwrapInstallScript({ distro: 'Debian', wslHome: '/home/g', cwd: '/home/g' }, { preamble: '#PRE\n' });
  assert.ok(s.startsWith('#PRE\n'));
  assert.match(s, /apt-get download bubblewrap/);
  assert.match(s, /dpkg-deb -x/);
  assert.match(s, /install -m 0755 "\$src" "\$HOME\/\.local\/bin\/bwrap"/);
  assert.match(s, /for p in \/usr\/bin\/bwrap \/bin\/bwrap \/usr\/local\/bin\/bwrap "\$HOME\/\.local\/bin\/bwrap"/);
  assert.match(s, /trap cleanup EXIT/);
  assert.doesNotMatch(s, /^\s*sudo\b/m);
  assert.doesNotMatch(s, /^\s*apt-get update\b/m);
});

test('bwrapInstallScript：默认 preamble 来自 shellPreamble（含 ~/.local/bin PATH 前缀）', () => {
  const s = bwrapInstallScript({ distro: 'Debian', wslHome: '/home/g', cwd: '/home/g' });
  assert.match(s, /export PATH="\$HOME\/\.local\/bin:/);
  assert.match(s, /echo 'remote-wsl: preparing bubblewrap/);
});

test('summarizeBwrapInstall：已安装/新装/失败/超时都给出可读事实与下一步', () => {
  const already = summarizeBwrapInstall({ exitCode: 0, stdout: 'BWRAP_ALREADY=/usr/bin/bwrap\nbubblewrap 0.12.0\n', stderr: '' });
  assert.match(already, /already available/);
  assert.match(already, /\/usr\/bin\/bwrap/);

  const installed = summarizeBwrapInstall({ exitCode: 0, stdout: 'remote-wsl: preparing...\nBWRAP_INSTALLED=/home/g/.local/bin/bwrap\nbubblewrap 0.12.0\n', stderr: '' });
  assert.match(installed, /installed to \/home\/g\/\.local\/bin\/bwrap without sudo/);
  assert.match(installed, /bwrap --version/);
  assert.match(installed, /后续 bash 调用/);

  const failed = summarizeBwrapInstall({ exitCode: 12, stdout: '', stderr: 'E: failed to download bubblewrap' });
  assert.match(failed, /could not install bubblewrap without sudo \(exit 12\)/);
  assert.match(failed, /E: failed to download bubblewrap/);
  assert.match(failed, /sudo apt-get update && sudo apt-get install -y bubblewrap/);
  assert.match(failed, /apt-get download bubblewrap/);

  const timedOut = summarizeBwrapInstall({ exitCode: null, timedOut: true, stdout: '', stderr: '' });
  assert.match(timedOut, /timed out/);
  const aborted = summarizeBwrapInstall({ exitCode: null, aborted: true, stdout: '', stderr: '' });
  assert.match(aborted, /aborted/);
});

test('installBwrap：把固定脚本和超时/取消信号交给 runWsl，并汇总成功结果', async () => {
  const controller = new AbortController();
  const calls = [];
  const cfg = { distro: 'Debian', wslHome: '/home/g', cwd: '/home/g' };
  const run = async (c, script, opts) => {
    calls.push({ c, script, opts });
    return { exitCode: 0, stdout: 'BWRAP_INSTALLED=/home/g/.local/bin/bwrap\nbubblewrap 0.12.0\n', stderr: '' };
  };
  const r = await installBwrap(cfg, { run, signal: controller.signal, timeoutMs: 1234 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].c, cfg);
  assert.equal(calls[0].opts.timeoutMs, 1234);
  assert.equal(calls[0].opts.signal, controller.signal);
  assert.match(calls[0].script, /apt-get download bubblewrap/);
  assert.equal(r.ok, true);
  assert.match(r.text, /installed to \/home\/g\/\.local\/bin\/bwrap/);
});

test('installBwrap：runWsl 非零退出时不抛，保留退出码/stderr 并给出手动方案', async () => {
  const cfg = { distro: 'Debian', wslHome: '/home/g', cwd: '/home/g' };
  const run = async () => ({ exitCode: 10, stdout: 'no apt-get', stderr: 'missing apt-get', aborted: false });
  const r = await installBwrap(cfg, { run });
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 10);
  assert.equal(r.stderr, 'missing apt-get');
  assert.match(r.text, /could not install bubblewrap without sudo \(exit 10\)/);
  assert.match(r.text, /Manual fallback/);
});
