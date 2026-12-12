/**
 * 回归：`preset-parity` 的漂移判据本身（它是"静态拷贝不许漂"这条不变量的**反向断言**）。
 *
 * 判据必须能抓住 0.3.0-alpha.1 真实发生过的三种漂移：缺一行、多一行、顺序变了；
 * 同时不能把"声明的替换"（tool-fs-search→search-wsl、tool-pwsh 不挂、wsl-world 组）当成漂移。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { join } from 'node:path';

import { presetDrift, presetDriftSevere, presetDriftSummary, parseEntryList } from '../src/preset-parity.ts';
import { pickBundledSkillDir } from '../src/preset.ts';

/** standard 的最小样本（真实 yml 的形状：tool-bash/pwsh/tool-fs/tool-fs-search + 组）。 */
function standard() {
  return [
    { id: 'persona', name: '@deepseek-ai/dsh-persona' },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', disabled: { __jsExpr: "process.platform === 'win32'" } },
    { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh' },
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
    { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search' },
    { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
  ];
}

/** 对应的 wsl 形状：bash/fs 搬进 wsl-world 组、search 换成 search-wsl、pwsh 不挂。 */
function wsl() {
  return [
    { id: 'persona', name: '@deepseek-ai/dsh-persona' },
    {
      id: 'wsl-world',
      name: 'cordis:group',
      group: true,
      config: [
        { id: 'fs-wsl', name: 'dsh-remote-wsl/fs-provider' },
        { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
        { id: 'search-wsl', name: 'dsh-remote-wsl/search-tool' },
        { id: 'shell-wsl', name: 'dsh-remote-wsl/shell-provider' },
        { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' },
        { id: 'wsl-command-policy', name: 'dsh-remote-wsl/command-policy' },
      ],
    },
    { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
  ];
}

test('声明的替换不算漂移（tool-fs 组内还在 / tool-fs-search→search-wsl / tool-pwsh 不挂）', () => {
  const drift = presetDrift(standard(), wsl());
  assert.deepEqual(drift.missing, []);
  assert.deepEqual(drift.extra, []);
  assert.equal(drift.orderMismatch, false);
  assert.equal(presetDriftSummary(drift), null);
});

test('缺一行 ⇒ 报出来（0.3.0-alpha.1 真实漂移：tool-cordis / tool-document 那两个位置）', () => {
  const rows = wsl().filter((row) => row.id !== 'tool-jobs');
  const drift = presetDrift(standard(), rows);
  assert.deepEqual(drift.missing, ['tool-jobs']);
  assert.match(String(presetDriftSummary(drift)), /缺行 tool-jobs/);
});

test('改名的行缺失时，报的是"原名⇒新名"（不是含糊的缺一行）', () => {
  const rows = wsl().map((row) => {
    if (row.group !== true) return row;
    return { ...row, config: row.config.filter((child) => child.id !== 'search-wsl') };
  });
  const drift = presetDrift(standard(), rows);
  assert.deepEqual(drift.missing, ['tool-fs-search⇒search-wsl']);
});

test('多一行（plan 外）⇒ 报出来（interrupt_agent 那一类"多出工具"的形态）', () => {
  const rows = [...wsl(), { id: 'tool-extra', name: '@deepseek-ai/dsh-tool-extra' }];
  const drift = presetDrift(standard(), rows);
  assert.deepEqual(drift.extra, ['tool-extra']);
  assert.match(String(presetDriftSummary(drift)), /多行 tool-extra/);
});

test('顶层顺序变了 ⇒ 单独报（顺序 = 工具目录顺序，也算漂移）', () => {
  const rows = [wsl()[2], wsl()[0], wsl()[1]];
  const drift = presetDrift(standard(), rows);
  assert.equal(drift.orderMismatch, true);
  assert.match(String(presetDriftSummary(drift)), /顶层顺序不同/);
});

test('包名/子路径变了（id 不变）⇒ 报出来（这正是 0.2.2 那次漂移的形态）', () => {
  // 上游把 `…/list-agents` 子路径并回主包时，**id 没变、只有 name 变** —— 只比 id 的判据对它是瞎的。
  const rows = standard().map((row) =>
    row.id === 'tool-jobs' ? { ...row, name: '@deepseek-ai/dsh-tool-jobs/legacy-subpath' } : row,
  );
  const drift = presetDrift(rows, wsl());
  assert.equal(drift.missing.length, 0, 'id 还在，不该报缺行');
  assert.equal(drift.renamed.length, 1);
  assert.match(String(presetDriftSummary(drift)), /包名不同 tool-jobs/);
});

test('声明改名的行（tool-fs-search⇒search-wsl）不报"包名不同"', () => {
  const drift = presetDrift(standard(), wsl());
  assert.deepEqual(drift.renamed, []);
});

test('severity 分级：缺行/包名不同=告警；多行/顺序不同=只记录（用户可能自定义过 standard）', () => {
  assert.equal(presetDriftSevere(presetDrift(standard(), wsl())), false);
  assert.equal(presetDriftSevere(presetDrift(standard(), wsl().filter((r) => r.id !== 'tool-jobs'))), true);
  const extraOnly = presetDrift(standard(), [...wsl(), { id: 'x-extra', name: 'x' }]);
  assert.equal(presetDriftSevere(extraOnly), false, '多一行不该升级成告警');
});

test('parseEntryList：!!js 保留为 __jsExpr，不求值（求值需要宿主 realm）', async () => {
  const rows = await parseEntryList("- id: tool-bash\n  name: '@deepseek-ai/dsh-tool-bash'\n  disabled: !!js process.platform === 'win32'\n");
  assert.deepEqual(rows[0].disabled, { __jsExpr: "process.platform === 'win32'" });
});

test('parseEntryList：非 entry-list ⇒ 明确抛错（不返回半截）', async () => {
  await assert.rejects(() => parseEntryList('just-a-scalar\n'), /did not parse as an entry list/);
});

test('pickBundledSkillDir：版本与宿主不符的副本要被跳过（不是"能解到就用"）', () => {
  // 场景：在别的项目目录里跑，`process.cwd()` 那条锚点解到了那个项目里的同名包（0.2.2-rc.5）。
  const resolved: Record<string, string | null> = {
    'anchor:self': null,
    'anchor:cwd': '/other/project/node_modules/@deepseek-ai/dsh-agent-preset/package.json',
    'anchor:exe': '/desktop/app.asar/dsh/node_modules/@deepseek-ai/dsh-agent-preset/package.json',
  };
  const versions: Record<string, string> = {
    '/other/project/node_modules/@deepseek-ai/dsh-agent-preset/package.json': '0.2.2-rc.5',
    '/desktop/app.asar/dsh/node_modules/@deepseek-ai/dsh-agent-preset/package.json': '0.3.0-alpha.1',
  };
  const dirs = pickBundledSkillDir({
    anchors: ['anchor:self', 'anchor:cwd', 'anchor:exe'],
    hostVersion: '0.3.0-alpha.1',
    resolvePkg: (a) => resolved[a] ?? null,
    isDir: () => true,
    readVersion: (p) => versions[p] ?? null,
  });
  // 用 path.join 拼期望值：Windows 上是反斜杠（判据本身用 path.join，跨平台）
  assert.deepEqual(dirs, [join('/desktop/app.asar/dsh/node_modules/@deepseek-ai/dsh-agent-preset', 'skills')]);
  assert.match(String(dirs), /app\.asar/, '必须选宿主自己那份，不是在别处解析到的旧副本');
});

test('pickBundledSkillDir：宿主版本读不到时放行（不能因为诊断不到就连技能一起丢）', () => {
  const dirs = pickBundledSkillDir({
    anchors: ['a'],
    hostVersion: null,
    resolvePkg: () => '/x/node_modules/@deepseek-ai/dsh-agent-preset/package.json',
    isDir: () => true,
    readVersion: () => '0.3.0-alpha.1',
  });
  assert.deepEqual(dirs, [join('/x/node_modules/@deepseek-ai/dsh-agent-preset', 'skills')]);
});

test('pickBundledSkillDir：目录不存在/全部解析不到 ⇒ null（不猜路径）', () => {
  assert.equal(
    pickBundledSkillDir({ anchors: ['a'], hostVersion: null, resolvePkg: () => '/x/pkg.json', isDir: () => false, readVersion: () => 'v' }),
    null,
  );
  assert.equal(
    pickBundledSkillDir({ anchors: ['a', 'b'], hostVersion: 'v', resolvePkg: () => null, isDir: () => true, readVersion: () => 'v' }),
    null,
  );
});
