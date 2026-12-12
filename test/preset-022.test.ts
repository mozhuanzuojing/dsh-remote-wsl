/**
 * 回归：`wsl` preset 的静态拷贝与 DSH 标准 preset 的形状一致。
 *
 * 0.2.2 删除了 `@deepseek-ai/dsh-tool-subagent-control/list-agents` 子路径（list_agents 并入主包），
 * 并把 `dsh-tool-subagent` 的 `modelSelectionSettings` 改成 `modelSelection` + `modelDiscovery`。
 * 0.3.0-alpha.1 又把 `tool-fs.applyPatch` 的默认值改成跟随 `edit`、`customSkillDirs` 显式指向内置技能、
 * `tool-subagent-control.interrupt` 在 standard 里关掉，并新增 `tool-cordis` / `tool-document`。
 * 任何一条回退都会让真实宿主里的 WSL preset 变成 broken（"never started"）或静默丢掉子模型选择 UI，
 * 而单测不跑宿主，所以这里用结构断言把这两个契约钉住。
 *
 * 与**上游 yml** 的逐行对读不在单测里（单测不依赖装好的 dsh）：那是
 * `scripts/check-preset-parity.ts` 的活，它读宿主里真实的 `standard.patch.yml` 并逐行比对。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildWslPresetPlugins, WSL_PRESET_ID } from '../src/preset.ts';

interface Row {
  id?: string;
  name?: string;
  config?: unknown;
  group?: boolean;
  isolate?: unknown;
}

/** Depth-first rows, groups included. */
function flatten(rows: readonly Row[]): Row[] {
  const out: Row[] = [];
  for (const row of rows) {
    out.push(row);
    if (row.group === true && Array.isArray(row.config)) out.push(...flatten(row.config as Row[]));
  }
  return out;
}

function rows(): Row[] {
  return flatten(buildWslPresetPlugins({ distro: 'TestDistro', wslHome: '/home/u', cwd: '/home/u' }) as Row[]);
}

function byId(id: string): Row {
  const row = rows().find((candidate) => candidate.id === id);
  assert.ok(row, `preset 缺少行 ${id}`);
  return row;
}

test('preset id 仍是稳定的 wsl', () => {
  assert.equal(WSL_PRESET_ID, 'wsl');
});

test('0.2.2：不再引用被删除的 tool-subagent-control/list-agents 子路径', () => {
  const offenders = rows()
    .map((row) => row.name)
    .filter((name): name is string => typeof name === 'string' && name.includes('dsh-tool-subagent-control/list-agents'));
  assert.deepEqual(offenders, []);
  assert.equal(rows().some((row) => row.id === 'tool-subagent-list-agents'), false, '不应再有 list-agents 行');
  assert.equal(byId('tool-subagent-control').name, '@deepseek-ai/dsh-tool-subagent-control');
});

test('0.2.2：tool-subagent 使用 modelSelection + modelDiscovery，不再用 modelSelectionSettings', () => {
  const config = byId('tool-subagent').config as Record<string, unknown>;
  assert.equal(config.provider, 'spawn');
  assert.equal(config.toolName, 'subagent');
  assert.equal(config.modelSelection, true);
  assert.equal(config.modelDiscovery, true);
  assert.equal('modelSelectionSettings' in config, false);
});

test('0.3.0-alpha.1：tool-fs 不显式写 applyPatch（跟随上游 `applyPatch ?? edit`）', () => {
  // 0.2.2 的拷贝写死 false，而 0.3.0-alpha.1 的 standard 不再显式写（= 跟随 edit=true）
  // ⇒ 写死 false 会让 WSL preset 比标准模式**少** apply_patch。provider 的 patchText 已可用。
  // 只钉 applyPatch 这一个键（不是整个 config）：将来给 tool-fs 加别的键不该让这条测试误红。
  const config = (byId('tool-fs').config ?? {}) as Record<string, unknown>;
  assert.equal('applyPatch' in config, false, 'tool-fs 不该再写死 applyPatch，否则退回"少一个工具"的漂移');
});

test('0.3.0-alpha.1：tool-subagent-control 关掉 interrupt（standard 同样关）', () => {
  const config = byId('tool-subagent-control').config as Record<string, unknown>;
  // 默认 true ⇒ 不写会**多**出 interrupt_agent 工具，工具目录与标准模式不一致
  assert.equal(config.interrupt, false);
});

test('0.3.0-alpha.1：补齐 tool-cordis 与 tool-document', () => {
  assert.equal(byId('tool-cordis').name, '@deepseek-ai/dsh-tool-cordis');
  assert.equal(byId('tool-document').name, '@deepseek-ai/dsh-tool-document');
});

test('0.3.0-alpha.1：tool-plugin-manager 的 disabled 用与 standard 相同的 !!js 表达式', () => {
  const row = byId('tool-plugin-manager');
  assert.deepEqual(row.disabled, { __jsExpr: "!ctx.get('profileContext')" });
});

test('0.3.0-alpha.1：skill-filesystem 解析到目录才写 customSkillDirs（不猜路径）', () => {
  const withDirs = flatten(buildWslPresetPlugins({ distro: 'TestDistro', wslHome: '/home/u', cwd: '/home/u' }, { skillDirs: ['/opt/dsh/skills'] }) as Row[])
    .find((row) => row.id === 'skill-filesystem');
  assert.deepEqual(withDirs?.config, { customSkillDirs: ['/opt/dsh/skills'] });

  const withoutDirs = flatten(buildWslPresetPlugins({ distro: 'TestDistro', wslHome: '/home/u', cwd: '/home/u' }, { skillDirs: null }) as Row[])
    .find((row) => row.id === 'skill-filesystem');
  // 解析不到就不写：写一个猜的目录会被 skill-filesystem 静默扫空，"没技能"和"指错目录"长得一样
  assert.equal(withoutDirs?.config, undefined);
});

test('0.2.2：plan-mode section 与标准 preset 对齐（decision-complete）', () => {
  const config = byId('plan-mode').config as Record<string, unknown>;
  assert.equal(typeof config.section, 'string');
  assert.match(String(config.section), /decision-complete/);
});
