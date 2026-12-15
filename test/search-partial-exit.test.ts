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
import { SEARCH_ACCEPT_CODES, isFatalExit2, grepOp, globOp } from '../src/search-rpc.ts';
import { nativeGrep, nativeGlob, resolveWindowsRg, _resetRgCache } from '../src/native-search.ts';
import { winToLinux } from '../src/native-mount.ts';
import { wslFallback } from '../src/search-tool.ts';

test('退出码判据：0/1/2 可接受；2 且 stdout 为空 = 彻底失败', () => {
  assert.deepEqual([...SEARCH_ACCEPT_CODES].slice().sort((a, b) => a - b), [0, 1, 2]);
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
  let bodyError: unknown = null;
  try {
    assert.equal(resolveWindowsRg(), rg);
    const rootLinux = winToLinux(tmp);
    if (!rootLinux) {
      t.skip(`临时目录无法映射成 /mnt 路径：${tmp}`);
      return;
    }
    await fn(rootLinux, tmp);
  } catch (e) {
    bodyError = e;
    throw e;
  } finally {
    if (prev === undefined) delete process.env.DSH_REMOTE_WSL_RG;
    else process.env.DSH_REMOTE_WSL_RG = prev;
    _resetRgCache();
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch (cleanErr) {
      // 清理错误不掩盖原错误：已有断言失败 → 附在它 message 上；没有原错误 → 单独抛（清理失败要可见）。
      const msg = cleanErr instanceof Error ? cleanErr.message : String(cleanErr);
      if (bodyError instanceof Error) bodyError.message += `\n[cleanup] ${msg}`;
      else if (bodyError === null) throw cleanErr;
    }
  }
}

test('exit 2 且有 stdout：返回匹配 + warnings（部分成功，不回退）', async (t) => {
  await withRgTemp(async (rootLinux, tmp) => {
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'needle here\n');
    const denied = path.join(tmp, 'denied');
    fs.mkdirSync(denied);
    fs.writeFileSync(path.join(denied, 'b.txt'), 'needle denied\n');
    const user = String(process.env.USERNAME ?? '');
    let deniedSet = false;
    let resetErr: unknown = null;
    try {
      // 拒绝 Everyone 读这个子目录 ⇒ rg 遍历到这里 exit 2，但 a.txt 的匹配已在 stdout。
      execFileSync('icacls', [denied, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`, '/deny', '*S-1-1-0:(OI)(CI)(RX)'], {
        stdio: 'ignore',
      });
      deniedSet = true;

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
      // 先还权限，否则清理删不掉。reset 失败不再被吞——下面的 assert 会报（但不会掩盖上面已抛的断言错误）。
      if (deniedSet) {
        try {
          execFileSync('icacls', [denied, '/reset'], { stdio: 'ignore' });
        } catch (e) {
          resetErr = e;
        }
      }
    }
    assert.equal(resetErr, null, `icacls /reset 失败（清理不静默）：${resetErr instanceof Error ? resetErr.message : String(resetErr)}`);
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

/* ── grepOp / globOp 的判据分支（注入 run 替身；真实后端造不出「不认 --null」这类场景） ── */

const fakeRunResult = (code: number, stdout: string, stderr = '') => ({ code, stdout, stderr, truncated: false, stderrTruncated: false });

test('grepOp：不认 --null 的后端（exit 2 + 空 stdout）→ 候选回退（isUnsupportedFlag 仍生效）', async () => {
  const calls: string[][] = [];
  const run = async (_cmd: string, argv: string[]) => {
    calls.push(argv);
    if (argv.includes('--null')) return fakeRunResult(2, '', "grep: unrecognized option '--null'");
    return fakeRunResult(0, '/tmp/a.md:3:needle here\n');
  };
  const r = await grepOp({ pattern: 'needle', path: '/tmp' }, { run, hasCommand: () => false });
  assert.equal(r.backend, 'gnu grep');
  assert.equal(r.matches.length, 1);
  assert.equal(r.matches[0].path, '/tmp/a.md');
  assert.ok(calls.some((a) => a.includes('--null')), '先试了带 --null 的候选');
  assert.ok(calls.some((a) => !a.includes('--null')), '回退到了去掉 --null 的候选');
});

test('grepOp：exit 2 且有 stdout ⇒ 返回匹配 + warnings（部分是成功）；空 stdout ⇒ 抛错', async () => {
  const partial = await grepOp(
    { pattern: 'needle', path: '/tmp' },
    { run: async () => fakeRunResult(2, '/tmp/a.md:1:needle\n', 'rg: /tmp/denied: Permission denied (os error 13)'), hasCommand: () => false },
  );
  assert.equal(partial.matches.length, 1);
  assert.ok(partial.warnings.some((w: string) => /Permission denied/.test(w)));

  let n = 0;
  await assert.rejects(
    () =>
      grepOp(
        { pattern: '(', path: '/tmp' },
        {
          run: async () => {
            n++;
            return fakeRunResult(2, '', 'rg: regex parse error: unclosed group');
          },
          hasCommand: () => false,
        },
      ),
    /exited 2[\s\S]*regex parse error/,
    'exit 2 + 空 stdout 必须抛错，不能报 no matches',
  );
  assert.equal(n, 1, '彻底失败不再尝试下一个候选');
});

test('globOp：exit 2 且有 stdout ⇒ 文件列表 + warnings；空 stdout ⇒ 抛错', async () => {
  const r = await globOp(
    { pattern: '*', path: '/tmp' },
    { run: async () => fakeRunResult(2, '/tmp/a.txt\n/tmp/b.txt\n', 'fd: /tmp/denied: Permission denied'), hasCommand: () => false },
  );
  assert.deepEqual(r.files, ['/tmp/a.txt', '/tmp/b.txt']);
  assert.ok(r.warnings.some((w: string) => /Permission denied/.test(w)));
  assert.equal(r.backend, 'find');

  await assert.rejects(
    () =>
      globOp(
        { pattern: '*', path: '/tmp' },
        { run: async () => fakeRunResult(2, '', 'find: permission denied'), hasCommand: () => false },
      ),
    /exited 2[\s\S]*permission denied/i,
  );
});

test('wslFallback：回退也失败时保留原错误对象语义（AbortError 的 name/数值 code/cause）', async () => {
  const abort = new DOMException('This operation was aborted', 'AbortError');
  await assert.rejects(
    () =>
      wslFallback(async () => {
        throw abort;
      }, { reason: '原生失败原因甲' }),
    (err: any) => {
      assert.equal(err.name, 'AbortError');
      assert.equal(err.code, 20);
      assert.equal(err.cause, abort);
      assert.ok(String(err.message).includes('原生失败原因甲'));
      return true;
    },
  );
  // 普通 Error：改 message 后原对象重抛（对象身份保留 → name/code/stack 都不丢）
  const orig: any = new Error('boom');
  orig.code = 'E_X';
  await assert.rejects(
    () =>
      wslFallback(async () => {
        throw orig;
      }, { reason: 'r' }),
    (e: any) => e === orig && /原生搜索不可用/.test(e.message) && e.code === 'E_X',
  );
  // 没有原生失败原因（skipped）→ 原样透传，不附加任何提示
  const plain = new Error('plain');
  await assert.rejects(
    () =>
      wslFallback(async () => {
        throw plain;
      }, { skipped: true }),
    (e: any) => e === plain && !/search backend/.test(e.message),
  );
});
