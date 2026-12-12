/**
 * 回归：`bash: /tmp/dsh-rwsl-*.sh: No such file or directory`（exit 127）必须被翻译成可诊断原因。
 *
 * 起因（2026-12-12 实测）：本机 WSL 发行版被 WSL 服务**正常 poweroff**（`journalctl --list-boots`
 * 显示每次 uptime 约 5 分钟、末行 `systemd-poweroff.service`），而 `/tmp` 是 tmpfs ⇒ 插件写进去的
 * 一次性脚本在执行前消失，`wsl_exec` 只回一句裸 errno。这跟"发行版名写错"（UNC 写不进去）是两种根因，
 * 却长得一样 —— 这条断言钉住"能区分"。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { annotateVanishedScript } from '../src/wsl-io.ts';

const SCRIPT = '/tmp/dsh-rwsl-25608-abc.sh';
const vanished = `bash: ${SCRIPT}: No such file or directory\n`;

test('命中：127 + 脚本自己的路径 + No such file ⇒ 追加"发行版被停机/重建"的提示', () => {
  const out = annotateVanishedScript({ exitCode: 127, stderr: vanished, scriptPath: SCRIPT, distro: 'debian-u8-1' });
  assert.notEqual(out, vanished, '必须追加提示（否则用户只能对着裸 errno 猜）');
  assert.match(out, /发行版在写入与执行之间被停机\/重建/, '要点名根因类别');
  assert.match(out, /tmpfs/, '要解释为什么 /tmp 里的脚本会消失、/home 为什么没事');
  assert.match(out, /wslc/, '要列举 WSL 运行时升级/重建这条真实来源（2026-12-12 实测就是这么发生的）');
  assert.match(out, /journalctl --list-boots/, '要给出可核对的命令');
  assert.match(out, /vmIdleTimeout/, '也要留 idle 超时这条来源');
  assert.match(out, /debian-u8-1/, '命令里要带真实发行版名');
  assert.ok(out.startsWith(vanished.trimEnd()), '原始 stderr 必须原样保留在最前面');
});

test('归因纪律：列举来源但不排名（上一版把 vmIdleTimeout 写成"最常见原因"被事主证伪）', () => {
  const out = annotateVanishedScript({ exitCode: 127, stderr: vanished, scriptPath: SCRIPT, distro: 'd' });
  assert.doesNotMatch(out, /最常见原因/, '不许把自己的猜测写成排名 —— 这次就是被"是 wslc 升级重建"当场证伪的');
});

test('不命中：127 但是 command not found（不能把别的 127 说成停机）', () => {
  const text = 'bash: foo: command not found\n';
  assert.equal(annotateVanishedScript({ exitCode: 127, stderr: text, scriptPath: SCRIPT }), text);
});

test('不命中：退出码不是 127', () => {
  for (const exitCode of [0, 1, 126, 130, 137]) {
    assert.equal(annotateVanishedScript({ exitCode, stderr: vanished, scriptPath: SCRIPT }), vanished);
  }
});

test('不命中：报的是别的路径（别人/上一轮的脚本）', () => {
  const text = 'bash: /tmp/other-script.sh: No such file or directory\n';
  assert.equal(annotateVanishedScript({ exitCode: 127, stderr: text, scriptPath: SCRIPT }), text);
});

test('不命中：没有 scriptPath（调用方没给）⇒ 不做猜测', () => {
  assert.equal(annotateVanishedScript({ exitCode: 127, stderr: vanished, scriptPath: '' }), vanished);
});

test('纯函数：不改入参', () => {
  const input = { exitCode: 127, stderr: vanished, scriptPath: SCRIPT, distro: 'd' };
  const snapshot = JSON.stringify(input);
  annotateVanishedScript(input);
  assert.equal(JSON.stringify(input), snapshot);
});
