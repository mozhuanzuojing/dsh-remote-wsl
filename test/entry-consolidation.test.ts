/**
 * 入口收敛回归锁（2026-12-23，二轮修订）：
 *  - 会话顶部只注册一个统一的 WSL 工作台标签（conversation.view id=remote-wsl），
 *    原来并列的「WSL 主机」「WSL 资源管理器」两个标签合并成一个；
 *  - 唯一主入口 = sidebar.panellist(id=remote-wsl) + main(key=remote-wsl) 这一对；
 *  - 旧资源管理器的文件/工作区能力改为工作台内「文件与工作区」分页，不能丢；
 *  - 会话头 chip 仍是另一个必要入口（只读官方投影，弹层复用工作台）。
 * 这里是源码结构断言：client 入口是 bundle 格式，单测不启动浏览器，用契约文本锁住入口结构。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const indexSrc = readFileSync(new URL('../src/client/index.ts', import.meta.url), 'utf8');
const hostSrc = readFileSync(new URL('../src/client/host-center.ts', import.meta.url), 'utf8');
const i18nSrc = readFileSync(new URL('../src/client/client.i18n.ts', import.meta.url), 'utf8');

test('入口：侧栏图标 + main 面板是一对；会话顶部只保留一个统一的 WSL 标签', () => {
  assert.equal((indexSrc.match(/ctx\.slots\.inject\("sidebar\.panellist"/g) || []).length, 1, '侧栏入口只能有一个');
  assert.equal((indexSrc.match(/ctx\.slots\.inject\("main"/g) || []).length, 1, 'main 面板注册只能有一个');
  assert.match(indexSrc, /id:\s*PANEL_ID/, 'sidebar.panellist 的 id 必须是 PANEL_ID');
  assert.match(indexSrc, /key:\s*PANEL_ID/, 'main 的 key 必须与侧栏 id 同名');
  assert.equal((indexSrc.match(/name:\s*"conversation\.view"/g) || []).length, 1, '会话内只能有一个统一的 WSL 标签');
  assert.equal(/remote-wsl-explorer/.test(indexSrc), false, '旧的第二个「WSL 资源管理器」标签不得再加回来');
  assert.match(indexSrc, /name:\s*"conversation\.view"[\s\S]{0,260}id:\s*PANEL_ID[\s\S]{0,260}order:\s*50[\s\S]{0,260}HostCenterSlot/, '该标签必须指向统一的工作台 HostCenterSlot');
});

test('入口：工作台接住旧资源管理器能力，分页渲染而不能丢功能', () => {
  assert.match(indexSrc, /createHostSurfaces\(ctx, api, i18n, \{ Explorer: createPanel\(ctx, api, i18n\) \}\)/, '旧面板必须作为 Explorer 分页传入工作台');
  assert.match(hostSrc, /panels\?:\s*\{ Explorer\?: any \}/, 'createHostSurfaces 需接受 Explorer 分页');
  assert.match(hostSrc, /React\.createElement\(Explorer, \{\}\)/, '文件与工作区分页必须渲染旧资源管理器');
  assert.match(hostSrc, /role:\s*'tablist'/, '分页容器要有 tablist 语义');
  assert.match(hostSrc, /'hc\.tabHost'/, '主机总览分页标签');
  assert.match(hostSrc, /'hc\.tabFiles'/, '文件与工作区分页标签');
});

test('入口：i18n 中英都有分页文案与统一标签名，旧的资源管理器标签键已清理', () => {
  for (const key of ['hc.tabHost', 'hc.tabFiles', 'hc.tabsLabel', 'view.title']) {
    assert.equal((i18nSrc.match(new RegExp(`"${key.replace('.', '\\.')}"\\s*:`, 'g')) || []).length, 2, `${key} 应在中英字典各出现一次`);
  }
  assert.equal(/"view\.explorerTitle"/.test(i18nSrc), false, '不再保留已撤掉的资源管理器标签文案');
});
