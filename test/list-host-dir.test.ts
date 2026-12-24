/**
 * `explorer.listHostDir` 的纯函数回归锁：
 * - 直接经 wsl.exe argv 调用，不写 /tmp 临时脚本；
 * - execHostNode 含空格/元字符时仍是独立 argv（不拼 shell）；
 * - 目录 listing 符合官方 DirectoryBrowserListing，截断与隐藏项标记真实。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildListHostDirArgv, hostDirListingOf, HOST_DIR_MAX_ENTRIES } from '../src/explorer.ts';

test('buildListHostDirArgv：wsl.exe 直接 argv，不落临时脚本，node/路径独立传参', () => {
  const nodeCmd = '/opt/node with space/bin/node';
  const path = "/home/g/it's a dir\\sub";
  const built = buildListHostDirArgv({ distro: 'debian-u8-1', execHostNode: nodeCmd }, path, 120);
  assert.equal(built.command, 'wsl.exe');
  assert.deepEqual(built.args.slice(0, 6), ['-d', 'debian-u8-1', '--exec', 'bash', '-c', built.args[5]]);
  assert.match(built.args[5], /export PATH=/);
  assert.match(built.args[5], /exec "\$1" -e "\$2" "\$3" "\$4"/);
  assert.equal(built.args.includes(nodeCmd), true);
  assert.equal(built.args.includes(path), true);
  assert.equal(built.args[built.args.length - 1], '120');
  assert.equal(built.args.some((arg) => arg.includes('/tmp/dsh-rwsl')), false);
  const script = built.args.find((arg) => arg.includes('readdirSync'));
  assert.ok(script);
  assert.match(script, /isSymbolicLink\(\)/);
  assert.match(script, /truncated=names\.length>limit/);
  assert.match(script, /fs\.statSync/);
});

test('buildListHostDirArgv：默认上限 1000，默认 node 为 node', () => {
  const built = buildListHostDirArgv({ distro: 'd', execHostNode: '' }, '/home/g');
  assert.equal(built.args[built.args.length - 2], '/home/g');
  assert.equal(built.args[built.args.length - 1], String(HOST_DIR_MAX_ENTRIES));
  assert.equal(HOST_DIR_MAX_ENTRIES, 1000);
  assert.equal(built.args.includes('node'), true);
});

test('hostDirListingOf：面包屑/隐藏项/截断/过滤坏条目', () => {
  const listing = hostDirListingOf({
    path: '/home/g/project/dsh1',
    home: '/home/g',
    truncated: true,
    entries: [
      { name: 'src', path: '/home/g/project/dsh1/src', hidden: false },
      { name: '.cache', path: '/home/g/project/dsh1/.cache', hidden: true },
      { name: 'bad', path: 42 },
      null,
    ],
  });
  assert.deepEqual(listing, {
    path: '/home/g/project/dsh1',
    home: '/home/g',
    crumbs: [
      { name: '/', path: '/', hidden: false },
      { name: 'home', path: '/home', hidden: false },
      { name: 'g', path: '/home/g', hidden: false },
      { name: 'project', path: '/home/g/project', hidden: false },
      { name: 'dsh1', path: '/home/g/project/dsh1', hidden: false },
    ],
    entries: [
      { name: 'src', path: '/home/g/project/dsh1/src', hidden: false },
      { name: '.cache', path: '/home/g/project/dsh1/.cache', hidden: true },
    ],
    truncated: true,
  });
});

test('hostDirListingOf：根目录与非法返回值', () => {
  assert.deepEqual(hostDirListingOf({ path: '/', entries: [] }), {
    path: '/',
    home: '',
    crumbs: [{ name: '/', path: '/', hidden: false }],
    entries: [],
    truncated: false,
  });
  assert.equal(hostDirListingOf(null), null);
  assert.equal(hostDirListingOf({ path: 'relative', entries: [] }), null);
  assert.equal(hostDirListingOf({ path: '/home/g', entries: 'nope' }), null);
});
