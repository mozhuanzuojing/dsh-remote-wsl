/**
 * 新建 WSL 会话的客户端编排（旧资源管理器与新主机工作台共用）。
 *
 * 顺序固定为：登记 UNC 工作区 → 宿主 explorer.newSession 建标准会话并应用官方 exec-host →
 * uiWorkspace.openSession 切主视图。openSession 存在会话表推送竞态，短暂重试；仍失败时
 * 如实返回 opened:false/openError，不把“会话已建但未切过去”说成打开成功。
 */

export interface CreateWslSessionOptions {
  ctx?: any;
  api: any;
  path: string;
  signal?: any;
  attempts?: number;
  retryDelay?: (attempt: number) => Promise<void>;
}

export async function createWslSession(options: CreateWslSessionOptions) {
  const { ctx, api, path, signal } = options;
  const ws = await api.addWorkspace({ path }, signal);
  const nav = ctx && typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined;
  const created = await api.newSession(
    { path, workspaceId: ws && ws.ok === true && ws.id ? ws.id : undefined },
    signal,
  );
  const sessionId = created && typeof created.sessionId === 'string' ? created.sessionId : '';
  let opened = false;
  let openError: any = null;
  if (nav && typeof nav.openSession === 'function' && sessionId.length > 0) {
    const attempts = typeof options.attempts === 'number' && options.attempts > 0 ? options.attempts : 4;
    const delay = options.retryDelay || ((attempt: number) => new Promise((resolve) => setTimeout(resolve, 120 * (attempt + 1))));
    for (let attempt = 0; attempt < attempts && !opened; attempt += 1) {
      try {
        await nav.openSession(sessionId);
        opened = true;
        openError = null;
      } catch (error) {
        openError = error;
        if (attempt < attempts - 1) await delay(attempt);
      }
    }
  }
  return {
    ok: true,
    sessionId: created ? created.sessionId : undefined,
    workspaceId: created && typeof created.workspaceId === 'string' ? created.workspaceId : ws && ws.id ? ws.id : null,
    cwd: created && typeof created.cwd === 'string' && created.cwd.length
      ? created.cwd
      : ws && ws.uncPath ? ws.uncPath : path,
    hostRequested: created && typeof created.hostRequested === 'string' ? created.hostRequested : null,
    hostApplied: created && created.hostApplied === true,
    host: created && typeof created.host === 'string' ? created.host : null,
    hostCwd: created && typeof created.hostCwd === 'string' ? created.hostCwd : null,
    opened,
    openError: openError === null ? null : String(openError && openError.message ? openError.message : openError),
  };
}
