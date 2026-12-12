/**
 * 回归：`preset-parity` 的漂移判据本身（它是"静态拷贝不许漂"这条不变量的**反向断言**）。
 *
 * 判据必须能抓住 0.3.0-alpha.1 真实发生过的三种漂移：缺一行、多一行、顺序变了；
 * 同时不能把"声明的替换"（tool-fs-search→search-wsl、tool-pwsh 不挂、wsl-world 组）当成漂移。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { presetDrift, presetDriftSummary, parseEntryList } from '../src/preset-parity.ts';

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

test('parseEntryList：!!js 保留为 __jsExpr，不求值（求值需要宿主 realm）', async () => {
  const rows = await parseEntryList("- id: tool-bash\n  name: '@deepseek-ai/dsh-tool-bash'\n  disabled: !!js process.platform === 'win32'\n");
  assert.deepEqual(rows[0].disabled, { __jsExpr: "process.platform === 'win32'" });
});

test('parseEntryList：非 entry-list ⇒ 明确抛错（不返回半截）', async () => {
  await assert.rejects(() => parseEntryList('just-a-scalar\n'), /did not parse as an entry list/);
});
