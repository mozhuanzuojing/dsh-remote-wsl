// 拖拽文案的独立回落：即使 boot.i18n / 官方 locale 都没就绪，内置字典也必须返回文案而不是裸 key。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DICTS, createTranslator } from '../src/client/client.i18n.ts';

const KEYS = ['drag.dropHere', 'drag.failed'] as const;

test('拖拽文案中英词典逐键存在', () => {
  for (const key of KEYS) {
    assert.equal(typeof DICTS.zh[key], 'string');
    assert.equal(typeof DICTS.en[key], 'string');
    assert.ok(DICTS.zh[key].length > 0);
    assert.ok(DICTS.en[key].length > 0);
  }
});

test('无 locale 服务时内置 translator 返回中文文案，不返回 key', () => {
  const t = createTranslator(null, undefined);
  for (const key of KEYS) {
    assert.equal(t(key), DICTS.zh[key]);
    assert.notEqual(t(key), key);
  }
});

test('locale 已切到英文而官方 translate 尚无字典时，内置回落返回英文文案', () => {
  const localeService = {
    getSnapshot: () => ({ active: 'en' }),
    translate: () => undefined,
  };
  const t = createTranslator(localeService, { documentElement: { lang: 'en' } });
  for (const key of KEYS) {
    assert.equal(t(key), DICTS.en[key]);
    assert.notEqual(t(key), key);
  }
});
