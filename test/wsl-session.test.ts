import test from 'node:test';
import assert from 'node:assert/strict';
import { createWslSession } from '../src/client/wsl-session.ts';

function harness(options: any = {}) {
  const calls: string[] = [];
  const signal = { name: 'test-signal' };
  let openAttempts = 0;
  const nav = options.noNav ? undefined : {
    async openSession(id: string) {
      openAttempts += 1;
      calls.push(`open:${id}:${openAttempts}`);
      if (openAttempts <= (options.openFailures || 0)) throw new Error(`open failure ${openAttempts}`);
    },
  };
  const api = {
    async addWorkspace(input: any, gotSignal: any) {
      calls.push(`workspace:${input.path}:${gotSignal === signal}`);
      return options.workspace === undefined
        ? { ok: true, id: 'ws-1', uncPath: '\\\\wsl.localhost\\debian-u8-1\\home\\g' }
        : options.workspace;
    },
    async newSession(input: any, gotSignal: any) {
      calls.push(`new:${input.path}:${input.workspaceId || 'none'}:${gotSignal === signal}`);
      if (options.newSessionError) throw options.newSessionError;
      return options.created === undefined
        ? { ok: true, sessionId: 'sess-1', workspaceId: 'ws-1', cwd: '/home/g', hostRequested: 'wsl-debian-u8-1', hostApplied: true, host: 'wsl-debian-u8-1', hostCwd: '/home/g' }
        : options.created;
    },
  };
  const ctx = { get(name: string) { return name === 'uiWorkspace' ? nav : undefined; } };
  return { calls, signal, ctx, api, getOpenAttempts: () => openAttempts };
}

test('createWslSession：addWorkspace → newSession → openSession，按顺序并透传 signal', async () => {
  const h = harness();
  const result = await createWslSession({ ctx: h.ctx, api: h.api, path: '/home/g/project', signal: h.signal, retryDelay: async () => {} });
  assert.deepEqual(h.calls, [
    'workspace:/home/g/project:true',
    'new:/home/g/project:ws-1:true',
    'open:sess-1:1',
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, 'sess-1');
  assert.equal(result.opened, true);
  assert.equal(result.openError, null);
  assert.equal(result.hostApplied, true);
  assert.equal(result.host, 'wsl-debian-u8-1');
  assert.equal(result.hostCwd, '/home/g');
  assert.equal(result.workspaceId, 'ws-1');
  assert.equal(result.cwd, '/home/g');
});

test('createWslSession：openSession 前几次失败会重试，成功即停止', async () => {
  const h = harness({ openFailures: 2 });
  const delays: number[] = [];
  const result = await createWslSession({
    ctx: h.ctx, api: h.api, path: '/home/g', retryDelay: async (attempt: number) => { delays.push(attempt); },
  });
  assert.equal(h.getOpenAttempts(), 3);
  assert.deepEqual(delays, [0, 1]);
  assert.equal(result.opened, true);
  assert.equal(result.openError, null);
});

test('createWslSession：openSession 重试耗尽仍如实返回 opened:false 与失败原因', async () => {
  const h = harness({ openFailures: 99 });
  const delays: number[] = [];
  const result = await createWslSession({
    ctx: h.ctx, api: h.api, path: '/home/g', attempts: 3, retryDelay: async (attempt: number) => { delays.push(attempt); },
  });
  assert.equal(h.getOpenAttempts(), 3);
  assert.deepEqual(delays, [0, 1]);
  assert.equal(result.opened, false);
  assert.equal(result.openError, 'open failure 3');
  assert.equal(result.sessionId, 'sess-1', 'session remains created even when opening fails');
});

test('createWslSession：无 uiWorkspace 服务时不假装打开，但会话结果仍保留', async () => {
  const h = harness({ noNav: true });
  const result = await createWslSession({ ctx: h.ctx, api: h.api, path: '/home/g' });
  assert.equal(result.opened, false);
  assert.equal(result.openError, null);
  assert.equal(result.sessionId, 'sess-1');
});

test('createWslSession：addWorkspace 失败只去掉 workspaceId，不阻断 newSession', async () => {
  const h = harness({ workspace: { ok: false, error: 'not registered', id: 'ignored' } });
  const result = await createWslSession({ ctx: h.ctx, api: h.api, path: '/home/g', retryDelay: async () => {} });
  assert.equal(h.calls[1], 'new:/home/g:none:false');
  assert.equal(result.sessionId, 'sess-1');
});

test('createWslSession：回退字段来自 workspace 或 path，hostApplied=false 不伪装成 true', async () => {
  const h = harness({
    created: { sessionId: '', hostApplied: false },
    workspace: { ok: true, id: 'ws-x', uncPath: '\\\\wsl.localhost\\distro\\home\\g' },
  });
  const result = await createWslSession({ ctx: h.ctx, api: h.api, path: '/original' });
  assert.equal(result.sessionId, '');
  assert.equal(result.hostApplied, false);
  assert.equal(result.workspaceId, 'ws-x');
  assert.equal(result.cwd, '\\\\wsl.localhost\\distro\\home\\g');
  assert.equal(result.opened, false);
});

test('createWslSession：newSession 抛错直接向上抛，不伪造成功', async () => {
  const h = harness({ newSessionError: new Error('newSession exploded') });
  await assert.rejects(
    () => createWslSession({ ctx: h.ctx, api: h.api, path: '/home/g' }),
    /newSession exploded/,
  );
});

