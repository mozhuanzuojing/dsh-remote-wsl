/**
 * preset-alias：旧 wsl / wsl-<mode> preset id 只注册标准组合的兼容别名，不恢复旧 fs/shell/provider。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerLegacyAliases, isLegacyWslPreset, parseComposition } from '../src/preset-alias.ts';

function fakePresets(rows) {
  const registered = new Map();
  const baseDocs = {
    standard: '- id: tool-fs\n  name: "@deepseek-ai/dsh-tool-fs"\n',
    code: '- id: tool-fs\n  name: "@deepseek-ai/dsh-tool-fs"\n- id: tool-cordis\n  name: "@deepseek-ai/dsh-tool-cordis"\n',
  };
  return {
    registered,
    service: {
      async list() { return rows; },
      async readDocument(id) { if (!(id in baseDocs)) throw new Error('unknown base ' + id); return { content: baseDocs[id], name: id === 'standard' ? 'Standard' : 'Code' }; },
      async register(def) { registered.set(def.id, def); return async () => registered.delete(def.id); },
    },
  };
}

test('isLegacyWslPreset：只认 wsl 与 wsl-*', () => {
  for (const id of ['wsl', 'wsl-standard', 'wsl-code']) assert.equal(isLegacyWslPreset(id), true, id);
  for (const id of ['standard', 'code', '', null, 'wsomething']) assert.equal(isLegacyWslPreset(id), false, String(id));
});

test('registerLegacyAliases：为 wsl 与每个健康基础 preset 注册同构别名', async () => {
  const h = fakePresets([{ id: 'standard', name: 'Standard' }, { id: 'code', name: 'Code' }]);
  const r = await registerLegacyAliases(h.service);
  assert.deepEqual(r.failures, []);
  assert.deepEqual(r.registered, ['wsl', 'wsl-standard', 'wsl-code']);
  const code = h.registered.get('wsl-code');
  assert.deepEqual(code.plugins, await parseComposition('- id: tool-fs\n  name: "@deepseek-ai/dsh-tool-fs"\n- id: tool-cordis\n  name: "@deepseek-ai/dsh-tool-cordis"\n'));
  assert.match(code.name, /兼容/);
  assert.match(code.description, /不替换 fs\/shell/);
});

test('registerLegacyAliases：已有同名或坏的基础 preset 跳过，不覆盖', async () => {
  const h = fakePresets([{ id: 'standard', name: 'Standard' }, { id: 'code', name: 'Code', broken: 'x' }, { id: 'wsl-standard', name: 'old' }]);
  const r = await registerLegacyAliases(h.service);
  assert.deepEqual(r.registered, ['wsl']);
  assert.ok(r.skipped.includes('wsl-standard'));
});

test('registerLegacyAliases：没有 agentPresets register ⇒ 明确失败列表，不抛', async () => {
  const r = await registerLegacyAliases({});
  assert.deepEqual(r.registered, []);
  assert.match(r.failures[0], /unavailable/);
});

test('parseComposition：解析 !!js 表达式为 __jsExpr，不执行代码', async () => {
  const rows = await parseComposition('- id: x\n  name: y\n  config:\n    value: !!js "1 + 1"\n');
  assert.deepEqual(rows[0].config.value, { __jsExpr: '1 + 1' });
});
