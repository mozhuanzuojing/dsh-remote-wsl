// WSL 工作区文件拖拽的纯函数契约：mention 语法与 WSL UNC 路径边界（node --test）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fileNameOfTreePath,
  isNormalizableWslUncFile,
  wslFileReference,
  WORKSPACE_FILE_DRAG_MIME,
} from '../src/client/client.workspace-drag.ref.ts';

const HYBRID = String.raw`\\wsl.localhost\Ubuntu\home\g\proj/README.md`;

test('MIME 与 DSH 的 Files / application/x-dsh-file 不同（不占用主对话框已有拖拽通道）', () => {
  assert.equal(WORKSPACE_FILE_DRAG_MIME, 'application/x-dsh-remote-wsl-file');
  assert.notEqual(WORKSPACE_FILE_DRAG_MIME, 'Files');
  assert.notEqual(WORKSPACE_FILE_DRAG_MIME, 'application/x-dsh-file');
});

test('只接受带发行版与文件段的 WSL UNC 文件路径', () => {
  assert.equal(isNormalizableWslUncFile(HYBRID), true);
  // 旧主机名 wsl$、主机名大小写、正斜杠写法、发行版名带空格
  assert.equal(isNormalizableWslUncFile(String.raw`\\WSL$\Ubuntu\home\g/a.txt`), true);
  assert.equal(isNormalizableWslUncFile('//wsl.localhost/Ubuntu/home/g/a.txt'), true);
  assert.equal(isNormalizableWslUncFile(String.raw`\\wsl.localhost\My Distro\home/a.txt`), true);
});

test('自动识别/归一化：正斜杠、扩展 UNC 前缀、缺前导 \\、多余前导斜杠都规范成反斜杠 UNC', () => {
  const expected = String.raw`@\\wsl.localhost\Ubuntu\home\g\proj\README.md`;
  for (const input of [
    HYBRID,
    '//wsl.localhost/Ubuntu/home/g/proj/README.md',
    String.raw`\\?\UNC\wsl.localhost\Ubuntu\home\g\proj/README.md`,
    '//?/UNC/wsl.localhost/Ubuntu/home/g/proj/README.md',
    String.raw`\\.\UNC\wsl.localhost\Ubuntu\home\g\proj/README.md`,
    String.raw`\\?\wsl.localhost\Ubuntu\home\g\proj/README.md`,
    String.raw`\\wsl.localhost/Ubuntu/home/g/proj/README.md`,
    String.raw`wsl.localhost\Ubuntu\home\g\proj/README.md`,
    'wsl.localhost/Ubuntu/home/g/proj/README.md',
    String.raw`\wsl.localhost\Ubuntu\home\g\proj/README.md`,
    '/wsl.localhost/Ubuntu/home/g/proj/README.md',
    String.raw`\\\\wsl.localhost\Ubuntu\home\g\proj/README.md`,
  ]) {
    assert.equal(isNormalizableWslUncFile(input), true, `应识别 ${JSON.stringify(input)}`);
    const reference = wslFileReference(input);
    assert.equal(reference?.ref, expected, `应归一化 ${JSON.stringify(input)}`);
    assert.equal(reference?.label, 'README.md', `label 应来自归一化后的路径：${JSON.stringify(input)}`);
  }
});

test('wsl$ 旧主机名自动识别且保留，不强制改写成 wsl.localhost', () => {
  for (const input of [
    String.raw`\\wsl$\Ubuntu\home\g\proj/README.md`,
    String.raw`wsl$\Ubuntu\home\g\proj/README.md`,
    String.raw`\\?\UNC\wsl$\Ubuntu\home\g\proj/README.md`,
    '//wsl$/Ubuntu/home/g/proj/README.md',
  ]) {
    const reference = wslFileReference(input);
    assert.equal(reference?.ref, String.raw`@\\wsl$\Ubuntu\home\g\proj\README.md`, input);
    assert.equal(reference?.label, 'README.md', input);
  }
});

test('本机盘符、普通网络共享、POSIX 路径、发行版根、空值都不被增强', () => {
  for (const value of [
    String.raw`C:\proj\a.txt`,
    String.raw`\\server\share\a.txt`,
    '/home/g/proj/a.txt',
    String.raw`\\wsl.localhost\Ubuntu`,
    '\\\\wsl.localhost\\Ubuntu\\',
    '',
    null,
    undefined,
    42,
  ]) {
    assert.equal(isNormalizableWslUncFile(value), false, `不应接受 ${JSON.stringify(value)}`);
    assert.equal(wslFileReference(value), undefined, `不应生成引用 ${JSON.stringify(value)}`);
  }
});

test('DSH 树 key 的混合分隔符规范成反斜杠 UNC，引用形状与 DSH 文件选择一致', () => {
  const reference = wslFileReference(HYBRID);
  assert.deepEqual(reference, {
    source: 'reference',
    ref: String.raw`@\\wsl.localhost\Ubuntu\home\g\proj\README.md`,
    label: 'README.md',
    appearance: 'file',
    clipboardText: String.raw`@\\wsl.localhost\Ubuntu\home\g\proj\README.md`,
  });
});

test('Linux 文件名中的反斜杠必须拒绝（UNC 无法转义，不能生成指向别的文件的引用）', () => {
  const path = String.raw`\\wsl.localhost\Ubuntu\home\g\proj/a\b.txt`;
  assert.equal(fileNameOfTreePath(path), String.raw`a\b.txt`);
  assert.equal(wslFileReference(path), undefined);
  // 正斜杠根 / 多级子目录同样按文件段处理
  assert.equal(wslFileReference('//wsl.localhost/Ubuntu/home/g/proj/a\\b.txt'), undefined);
  assert.equal(wslFileReference(String.raw`\\wsl.localhost\Ubuntu\home\g\proj/sub/a\b.txt`), undefined);
});

test('没有 DSH 追加 / 的纯反斜杠 UNC 无法证明文件名不含 \\ ⇒ fail-closed', () => {
  for (const path of [
    String.raw`\\wsl.localhost\Ubuntu\home\g\plain.md`,
    String.raw`\\wsl.localhost\Ubuntu\home\g\proj\a\b.txt`,
    String.raw`\\wsl$\Ubuntu\home\g\plain.md`,
    String.raw`\\?\UNC\wsl.localhost\Ubuntu\home\g\plain.md`,
    String.raw`\\?\UNC\wsl.localhost\Ubuntu\home\g\proj\a\b.txt`,
    String.raw`wsl.localhost\Ubuntu\home\g\plain.md`,
    String.raw`wsl.localhost\Ubuntu\home\g\proj\a\b.txt`,
  ]) {
    assert.equal(isNormalizableWslUncFile(path), false, `不应归一化 ${JSON.stringify(path)}`);
    assert.equal(wslFileReference(path), undefined, `不应生成引用 ${JSON.stringify(path)}`);
  }
  // 诊断用的文件名提取仍能工作，但它不再产生引用。
  assert.equal(fileNameOfTreePath(String.raw`\\wsl.localhost\Ubuntu\home\g\plain.md`), 'plain.md');
});

test('含空白的路径用 DSH 的 @"…" 语法，引用仍是可表示的文件路径', () => {
  const path = '//wsl.localhost/Ubuntu/home/g/my project/a b.txt';
  const reference = wslFileReference(path);
  assert.equal(
    reference?.ref,
    String.raw`@"\\wsl.localhost\Ubuntu\home\g\my project\a b.txt"`,
  );
  assert.equal(reference?.label, 'a b.txt');
  assert.equal(reference?.clipboardText, reference?.ref);
});

test('语法无法安全表示的路径返回 undefined，而不是发出一条坏引用', () => {
  // 用带 `/` 的 DSH 树 key 形态，确保确实走到引号/控制字符检查而不是被无 `/` 门控提前拒绝。
  assert.equal(wslFileReference(String.raw`\\wsl.localhost\Ubuntu\home\g\proj/a"b.txt`), undefined);
  assert.equal(wslFileReference(String.raw`\\wsl.localhost\Ubuntu\home\g\proj/a` + '\u0007' + 'b.txt'), undefined);
  assert.equal(wslFileReference(String.raw`\\wsl.localhost\Ubuntu\home\g\proj/a` + '\u009f' + 'b.txt'), undefined);
  assert.equal(wslFileReference(String.raw`\\wsl.localhost\Ubuntu\home\g\proj/a` + '\nb.txt'), undefined);
});

test('没有文件名的尾部斜杠路径不生成引用', () => {
  assert.equal(wslFileReference(String.raw`\\wsl.localhost\Ubuntu\home\g\dir/`), undefined);
});

test('isNormalizableWslUncFile 只承诺可归一化，不等于可生成引用', () => {
  for (const path of [
    String.raw`\\wsl.localhost\Ubuntu\home\g\dir/`,
    String.raw`\\wsl.localhost\Ubuntu\home\g\proj/.`,
    String.raw`\\wsl.localhost\Ubuntu\home\g\proj/..`,
    String.raw`\\wsl.localhost\Ubuntu\home\g\proj/a"b.txt`,
    String.raw`\\wsl.localhost\Ubuntu\home\g\proj/a` + '\u0007' + 'b.txt',
  ]) {
    assert.equal(isNormalizableWslUncFile(path), true, `语法上可归一化：${JSON.stringify(path)}`);
    assert.equal(wslFileReference(path), undefined, `引用级检查拒绝：${JSON.stringify(path)}`);
  }
});
