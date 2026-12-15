/**
 * 2026-12-15 实测回归：ripgrep `exit 2` 是**部分成功**（stderr 报错，但 stdout 仍可能有匹配）。
 *
 * 事故形态：`wsl_grep` 搜 `/mnt/d/U8/server-console` 时一个子目录拒绝访问 ⇒ rg 退出 2；
 * 旧实现把 2 当致命错 → 原生 Windows rg（177ms、有 10 条匹配）的结果被丢掉 → 回退 WSL 的 9P 扫描
 * （33,658ms）→ 又因同一个 exit 2 抛错。根因是「部分成功」被压成「失败」。
 *
 * 这里钉住两件事：① 接受码表包含 2；② 真跑到 exit 2 时 nativeGrep/nativeGlob 返回结果对象 + warnings，而不是抛错。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PARTIAL_OK_CODES } from '../src/search-rpc.ts';
import { nativeGrep, nativeGlob, resolveWindowsRg, _resetRgCache } from '../src/native-search.ts';

test('grep 家族：exit 2（部分成功）在可接受码里', () => {
  assert.deepEqual([...PARTIAL_OK_CODES].slice().sort((a, b) => a - b), [0, 1, 2]);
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

test('原生 rg exit 2：返回结果 + warnings，不抛错（grep / glob）', async (t) => {
  const rg = findLocalRg();
  if (!rg) {
    t.skip('本机没有可用的 Windows rg.exe（非 Windows 或未安装 DSH）');
    return;
  }
  const prev = process.env.DSH_REMOTE_WSL_RG;
  process.env.DSH_REMOTE_WSL_RG = rg;
  _resetRgCache();
  try {
    assert.equal(resolveWindowsRg(), rg);
    // 不存在的目录：rg 返回 exit 2 + stderr「IO error / 系统找不到指定的文件」（旧实现这里会 throw）。
    const missing = '/mnt/d/__dsh_rwsl_no_such_dir_for_exit2_test__';
    const g = await nativeGrep({ pattern: 'needle', rootLinux: missing, maxMatches: 5 });
    assert.ok(g, 'exit 2 应返回对象（不是 throw / 不是 null）');
    assert.equal(g.matches.length, 0);
    assert.ok(Array.isArray(g.warnings) && g.warnings.length > 0, 'stderr 必须作为 warnings 回传（不能不声不响）');
    assert.equal(g.backend, 'ripgrep(win)');

    const gl = await nativeGlob({ pattern: '*', rootLinux: missing, maxResults: 5 });
    assert.ok(gl, 'glob exit 2 也应返回对象');
    assert.equal(gl.files.length, 0);
    assert.ok(Array.isArray(gl.warnings) && gl.warnings.length > 0, 'glob 的 stderr 也要作为 warnings 回传');
  } finally {
    if (prev === undefined) delete process.env.DSH_REMOTE_WSL_RG;
    else process.env.DSH_REMOTE_WSL_RG = prev;
    _resetRgCache();
  }
});
