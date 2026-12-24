/**
 * 目录选择框闪烁回归锁（2026-12-24）：
 * 官方 directory.browser.dialog 的 DirectoryBrowser 以 [open, navigate, supersede] 为依赖重置并加载目录；
 * navigate 依赖 listDirectory 的函数身份。所有者每次渲染都传新的内联 listDirectory 时，
 * 工作台任何重渲染都会重置对话框、重新扫描 ⇒ 表现为闪烁 / 一直「加载中」。
 * 这里锁住 listDirectory 由 React.useCallback 按稳定依赖产出，且传给 Factory 的是这个稳定引用。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/client/host-center.ts', import.meta.url), 'utf8');

test('目录选择框：listDirectory 必须用 useCallback 固定身份，不能每次渲染内联新建', () => {
  assert.match(src, /const listPickerDir = React\.useCallback\(/, '缺少稳定的 listDirectory 回调');
  assert.match(src, /\[api, cwd, pickerBase\]/, 'useCallback 的依赖必须是稳定值（api / 当前目录 / 兜底目录）');
  assert.match(src, /listDirectory:\s*listPickerDir\b/, 'Factory 必须收到 memo 后的引用');
  assert.equal(/listDirectory:\s*\(path/.test(src), false, '不得再传内联箭头函数给 directory.browser.dialog');
});

test('对话框焦点管理：useDialogFocus 不把 onClose 放进 effect 依赖（与官方 useModalLayer 同形）', () => {
  assert.match(src, /const onCloseRef = React\.useRef\(onClose\)/, 'onClose 应放进 ref');
  assert.match(src, /onCloseRef\.current\(\)/, 'Escape 应调用最新的 onClose');
  assert.match(src, /\}, \[open, ref, initialSelector\]\)/, 'effect 只依赖 open / ref / initialSelector');
  assert.equal(/\[open, ref, onClose, initialSelector\]/.test(src), false, 'onClose 不得作为 effect 依赖导致焦点重置');
});
