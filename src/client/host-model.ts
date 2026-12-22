/**
 * Remote-WSL 主机工作台的纯数据口径（无 React / 无 DOM）。
 *
 * 只做投影与快照的归一化；任何缺失字段都保留为空 / 未知，不伪造在线、已对齐或 0 个会话。
 */

export interface HostContext {
  readonly kind: 'local' | 'wsl' | 'other';
  readonly name: string;
  readonly cwd: string;
  readonly handle: string | null;
}

/**
 * 把官方 workingDirectory / workingDirectoryHost 投影归一成 header chip 使用的主机上下文。
 * 不调用网络；未知的非 WSL 主机保留原 handle，由调用方决定是否显示。
 */
export function hostContextFromProjection(host: any, workingDirectory: any): HostContext {
  const id = host && typeof host.id === 'string' ? host.id : '';
  const cwd = host && typeof host.cwd === 'string' && host.cwd
    ? host.cwd
    : typeof workingDirectory === 'string' ? workingDirectory : '';
  if (!id) return { kind: 'local', name: '', cwd, handle: null };
  if (id.startsWith('wsl-')) return { kind: 'wsl', name: `WSL · ${id.slice(4)}`, cwd, handle: id };
  return { kind: 'other', name: id, cwd, handle: id };
}

/**
 * 只整理 explorer.snapshot 的已知字段；任何缺失字段都保留为空 / 未知，不伪造状态。
 */
export function summarizeSnapshot(snapshot: any) {
  const isObject = (v: any) => v !== null && typeof v === 'object';
  const daemon = isObject(snapshot && snapshot.daemon) ? snapshot.daemon : null;
  const keys = daemon && Array.isArray(daemon.keys) ? daemon.keys : [];
  const sessions = daemon && Array.isArray(daemon.sessions) ? daemon.sessions.filter(isObject) : [];
  const drift = isObject(snapshot && snapshot.drift) ? snapshot.drift : null;
  const proxy = isObject(snapshot && snapshot.proxy) ? snapshot.proxy : null;
  const target = isObject(snapshot && snapshot.target) ? snapshot.target : {};
  const distros = snapshot && Array.isArray(snapshot.distros) ? snapshot.distros.filter(isObject) : [];
  const active = distros.find((row: any) => row && row.name === target.distro) || null;
  const driftState = drift && drift.drifted === true
    ? 'drifted'
    : drift && drift.drifted === false
      ? 'aligned'
      : 'unknown';
  return {
    daemon,
    // 三态：true=运行中、false=明确未运行、null=没有读到守护状态（不能当作未运行）。
    daemonRunning: daemon && typeof daemon.running === 'boolean' ? daemon.running : null,
    daemonSlot: typeof daemon?.slot === 'number' ? daemon.slot : null,
    keys,
    sessions,
    drift,
    driftState,
    drifted: driftState === 'drifted',
    proxy,
    target,
    distros,
    active,
  };
}

/** 守护停止 / 重启会影响到的活跃会话数；未知时返回 null（不把未知写成 0）。 */
export function activeSessionCount(snapshot: any): number | null {
  const d = snapshot && snapshot.daemon;
  if (!d || typeof d !== 'object' || !Array.isArray(d.keys)) return null;
  return d.keys.length;
}

/**
 * 常驻守护动作的返回值判定：host 的 stop 未完成时走 200 + `{ ok:false, notes:[原因] }`，
 * 不会抛异常；只有 `ok === true` 才能算成功。返回 null 表示成功，返回字符串表示失败原因（可能为空串）。
 */
export function daemonFailureText(result: any): string | null {
  if (result && typeof result === 'object' && result.ok === true) return null;
  const parts: string[] = [];
  if (result && typeof result === 'object') {
    if (typeof result.error === 'string' && result.error) parts.push(result.error);
    if (Array.isArray(result.notes)) {
      for (const note of result.notes) {
        if (typeof note === 'string' && note && !parts.includes(note)) parts.push(note);
      }
    }
  }
  return parts.join('\n');
}
