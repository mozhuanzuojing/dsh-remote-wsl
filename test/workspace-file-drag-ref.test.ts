// WSL 工作区文件拖拽的纯函数契约：mention 语法与 WSL UNC 路径边界（node --test）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fileNameOfTreePath,
  isWslUncPath,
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
  assert.equal(isWslUncPath(HYBRID), true);
  // 旧主机名 wsl$、主机名大小写、正斜杠写法、发行版名带空格
  assert.equal(isWslUncPath(String.raw`\\WSL$\Ubuntu\home\g\a.txt`), true);
  assert.equal(isWslUncPath('//wsl.localhost/Ubuntu/home/g/a.txt'), true);
  assert.equal(isWslUncPath(String.raw`\\wsl.localhost\My Distro\home\a`), true);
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
    assert.equal(isWslUncPath(value), false, `不应接受 ${JSON.stringify(value)}`);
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
  // 规范化后的 ref 必须仍是同一个 WSL UNC 路径
  assert.equal(isWslUncPath(reference?.ref.slice(1)), true);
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
  const path = String.raw`\\wsl.localhost\Ubuntu\home\g\plain.md`;
  assert.equal(fileNameOfTreePath(path), 'plain.md');
  assert.equal(wslFileReference(path), undefined);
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
  assert.equal(wslFileReference(String.raw`\\wsl.localhost\Ubuntu\home\g\a"b.txt`), undefined);
  assert.equal(wslFileReference(String.raw`\\wsl.localhost\Ubuntu\home\g\a` + '\u0007' + 'b.txt'), undefined);
  assert.equal(wslFileReference(String.raw`\\wsl.localhost\Ubuntu\home\g\a` + '\u009f' + 'b.txt'), undefined);
  assert.equal(wslFileReference(String.raw`\\wsl.localhost\Ubuntu\home\g\a` + '\nb.txt'), undefined);
});

test('没有文件名的尾部斜杠路径不生成引用', () => {
  assert.equal(wslFileReference(String.raw`\\wsl.localhost\Ubuntu\home\g\dir/`), undefined);
});
