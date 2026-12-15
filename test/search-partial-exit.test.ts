/**
 * 2026-12-15 回归：ripgrep `exit 2` 有**两种**含义，不能一刀切。
 *
 *  - 部分成功：stdout 有输出（如个别子目录拒绝访问）→ 收下匹配 + stderr 进 warnings，不回退；
 *  - 彻底失败：stdout 为空（非法正则 / 不认 `--null` 的老后端 / 路径不存在）→ 仍然抛错。
 *
 * 事故形态：`wsl_grep` 搜 `/mnt/d/U8/server-console` 时 `.pytest_cache` 拒绝访问 ⇒ rg 退出 2；
 * 旧实现把 2 一律当致命 → 原生 Windows rg（177ms、有匹配）的结果被丢 → 回退 WSL 的 9P 扫描
 * （33,658ms）→ 又因同一个 2 抛错。
 * 复审推翻了一版「2 一律当成功」的修法：非法正则被报成 "no matches"、`isUnsupportedFlag` 候选回退失效。
 * 本文件钉住修正后的判据：`isFatalExit2(code, stdout)` = code 2 且 stdout 为空。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { GREP_ACCEPT_CODES, isFatalExit2 } from '../src/search-rpc.ts';
import { nativeGrep, nativeGlob, resolveWindowsRg, _resetRgCache } from '../src/native-search.ts';
import { winToLinux } from '../src/native-mount.ts';

test('退出码判据：0/1/2 可接受；2 且 stdout 为空 = 彻底失败', () => {
  assert.deepEqual([...GREP_ACCEPT_CODES].slice().sort((a, b) => a - b), [0, 1, 2]);
  assert.equal(isFatalExit2(2, ''), true);
  assert.equal(isFatalExit2(2, ' \n\t '), true);
  assert.equal(isFatalExit2(2, 'D:\\a\\b.txt\0' + '1:needle'), false, '有输出 ⇒ 部分成功');
  assert.equal(isFatalExit2(0, ''), false);
  assert.equal(isFatalExit2(1, ''), false);
  assert.equal(isFatalExit2(null, ''), false);
  assert.equal(isFatalExit2(undefined, ''), false);
});

/** 找一个真的 rg.exe：环境变量优先；否则看本机 DSH 安装（找不到就跳过，不依赖特定机器）。 */
function findLocalRg(): string | null {
  if (process.platform !== 'win32') return null;
  const env = String(process.env.DSH_REMOTE_WSL_RG ?? '').trim();
  if (env && fs.existsSync(env)) return env;
  const la = String(process.env.LOCALAPPDATA ?? '');
  if (!la) return null;
  const p = path.join(
    la,
    'Programs',
    'DeepSeek Harness',
    'resources',
    'app.asar.unpacked',
    'dsh',
    'node_modules',
    '@vscode',
    'ripgrep-win32-x64',
    'bin',
    'rg.exe',
  );
  return fs.existsSync(p) ? p : null;
}

/** 建一个临时目录并把它映射成 /mnt/<盘符>/…（nativeGrep 的 rootLinux 要这个形状）；自动清场。 */
async function withRgTemp<T>(fn: (rootLinux: string, tmp: string) => Promise<T> | T, t: any): Promise<void> {
  const rg = findLocalRg();
  if (!rg) {
    t.skip('本机没有可用的 Windows rg.exe（非 Windows 或未安装 DSH）');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rwsl-rg2-'));
  const prev = process.env.DSH_REMOTE_WSL_RG;
  process.env.DSH_REMOTE_WSL_RG = rg;
  _resetRgCache();
  try {
    assert.equal(resolveWindowsRg(), rg);
    const rootLinux = winToLinux(tmp);
    if (!rootLinux) {
      t.skip(`临时目录无法映射成 /mnt 路径：${tmp}`);
      return;
    }
    await fn(rootLinux, tmp);
  } finally {
    if (prev === undefined) delete process.env.DSH_REMOTE_WSL_RG;
    else process.env.DSH_REMOTE_WSL_RG = prev;
    _resetRgCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('exit 2 且有 stdout：返回匹配 + warnings（部分成功，不回退）', async (t) => {
  await withRgTemp(async (rootLinux, tmp) => {
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'needle here\n');
    const denied = path.join(tmp, 'denied');
    fs.mkdirSync(denied);
    fs.writeFileSync(path.join(denied, 'b.txt'), 'needle denied\n');
    const user = String(process.env.USERNAME ?? '');
    // 拒绝 Everyone 读这个子目录 ⇒ rg 遍历到这里 exit 2，但 a.txt 的匹配已在 stdout。
    execFileSync('icacls', [denied, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`, '/deny', '*S-1-1-0:(OI)(CI)(RX)'], {
      stdio: 'ignore',
    });
    try {
      const g = await nativeGrep({ pattern: 'needle', rootLinux, maxMatches: 10 });
      assert.ok(g, 'exit 2 且有 stdout ⇒ 返回对象（不抛错）');
      assert.ok(g.matches.length > 0, 'a.txt 的匹配必须收下');
      assert.ok(
        g.matches.some((m: any) => /a\.txt$/.test(String(m.path).replace(/\\/g, '/'))),
        '匹配的路径应是 /mnt/…/a.txt',
      );
      assert.ok(Array.isArray(g.warnings) && g.warnings.length > 0, 'stderr（拒绝访问）必须作为 warnings 回传');

      const gl = await nativeGlob({ pattern: '*', rootLinux, maxResults: 20 });
      assert.ok(gl, 'glob exit 2 且有文件列表 ⇒ 返回对象');
      assert.ok(gl.files.length > 0, '至少能枚举到 a.txt / denied');
      assert.ok(Array.isArray(gl.warnings) && gl.warnings.length > 0, 'glob 的 stderr 也要回传');
    } finally {
      // 先还权限，否则清理删不掉。
      try {
        execFileSync('icacls', [denied, '/reset'], { stdio: 'ignore' });
      } catch {
        /* 清理尽力而为 */
      }
    }
  }, t);
});

test('exit 2 且空 stdout：非法正则 / 路径不存在仍抛错（不伪装成 no matches）', async (t) => {
  await withRgTemp(async (rootLinux, tmp) => {
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'needle here\n');
    await assert.rejects(
      () => nativeGrep({ pattern: '(', rootLinux, maxMatches: 5 }),
      /ripgrep\(win\) exit 2[\s\S]*regex parse error/i,
      '非法正则不能被报成 "no matches"',
    );
    await assert.rejects(
      () => nativeGrep({ pattern: 'needle', rootLinux: `${rootLinux}/__no_such_subdir__`, maxMatches: 5 }),
      /ripgrep\(win\) exit 2/,
      '路径不存在也不能被报成 "no matches"',
    );
    await assert.rejects(
      () => nativeGlob({ pattern: '*', rootLinux: `${rootLinux}/__no_such_subdir__`, maxResults: 5 }),
      /ripgrep\(win\) --files exit 2/,
    );
  }, t);
});
