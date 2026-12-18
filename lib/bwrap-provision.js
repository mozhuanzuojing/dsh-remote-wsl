/**
 * dsh-remote-wsl / bwrap-provision —— 无 sudo 准备 bubblewrap（exec-host 受限 bash 的 runner）。
 *
 * 为什么需要：官方 exec-host 在 workspace-write/read-only 下运行 bash 需要 WSL 内的 `bwrap`；
 * 没有时每次受限 bash 都以 `SANDBOX_UNAVAILABLE` 失败。系统 apt 安装需要 sudo；本模块走
 * `apt-get download bubblewrap` → `dpkg-deb -x` → 安装到 `$HOME/.local/bin/bwrap`（exec-host
 * 启动脚本已把 `~/.local/bin` 前置到 PATH）。适用于带 apt-get/dpkg-deb 的 Debian/Ubuntu 系发行版。
 *
 * 安全约束：
 *  · 脚本全部是固定文本，不拼接任何用户输入（distro 名只进 wsl.exe argv，由 runWsl 负责）；
 *  · 只写入用户目录 `~/.local/bin/bwrap`，不调用 sudo，不覆盖系统路径；
 *  · 临时目录由 mktemp 创建，退出时清理；不自动 `apt-get update`（不碰系统 apt 状态）。
 *
 * @module dsh-remote-wsl/bwrap-provision
 */
import { runWsl as defaultRunWsl, shellPreamble } from './wsl-io.js';
/**
 * 生成在 WSL 里执行的固定安装脚本。`preamble` 可注入用于单测；生产默认用 shellPreamble(cfg)。
 */
export function bwrapInstallScript(cfg, { preamble } = {}) {
    const pre = typeof preamble === 'function' ? preamble(cfg) : preamble ?? shellPreamble(cfg);
    return `${pre}echo 'remote-wsl: preparing bubblewrap for exec-host sandbox'
for p in /usr/bin/bwrap /bin/bwrap /usr/local/bin/bwrap "$HOME/.local/bin/bwrap"; do
  if [ -x "$p" ] && "$p" --version >/dev/null 2>&1; then
    echo "BWRAP_ALREADY=$p"
    "$p" --version 2>&1 | head -1
    exit 0
  fi
done
for c in apt-get dpkg-deb; do
  if ! command -v "$c" >/dev/null 2>&1; then
    echo "remote-wsl: 缺少 $c —— 当前发行版不能用 apt 包无 sudo 安装 bubblewrap" >&2
    exit 10
  fi
done
tmp="$(mktemp -d "\${TMPDIR:-/tmp}/dsh-rwsl-bwrap.XXXXXX")" || {
  echo 'remote-wsl: 无法创建临时目录' >&2
  exit 11
}
cleanup() {
  if [ -n "\${tmp:-}" ] && [ -d "$tmp" ]; then rm -rf -- "$tmp"; fi
}
trap cleanup EXIT
cd "$tmp" || exit 11
if ! apt-get download bubblewrap; then
  echo 'remote-wsl: apt-get download bubblewrap 失败（检查网络/apt 源；本流程不自动 apt-get update）' >&2
  exit 12
fi
deb="$(find "$tmp" -maxdepth 1 -type f -name 'bubblewrap_*.deb' -print -quit)"
if [ -z "$deb" ]; then
  echo 'remote-wsl: apt-get download 成功但没有找到 bubblewrap_*.deb' >&2
  exit 13
fi
mkdir -p "$tmp/root" || exit 14
if ! dpkg-deb -x "$deb" "$tmp/root"; then
  echo 'remote-wsl: 解包 bubblewrap 失败' >&2
  exit 15
fi
src="$tmp/root/usr/bin/bwrap"
if [ ! -x "$src" ]; then
  echo 'remote-wsl: 解包后没有找到 usr/bin/bwrap' >&2
  exit 16
fi
mkdir -p "$HOME/.local/bin" || exit 17
install -m 0755 "$src" "$HOME/.local/bin/bwrap" || exit 18
echo "BWRAP_INSTALLED=$HOME/.local/bin/bwrap"
"$HOME/.local/bin/bwrap" --version
`;
}
/** 从一次 runWsl 结果生成给模型/用户看的结果文本（纯函数，便于单测）。 */
export function summarizeBwrapInstall(res = {}) {
    const stdout = String(res.stdout ?? '').trim();
    const stderr = String(res.stderr ?? '').trim();
    const exitCode = res.exitCode;
    if (exitCode === 0) {
        if (/^BWRAP_ALREADY=/m.test(stdout)) {
            return `bubblewrap is already available in WSL.\n${stdout}`;
        }
        const installed = /^BWRAP_INSTALLED=(.+)$/m.exec(stdout)?.[1]?.trim();
        return [
            installed
                ? `bubblewrap installed to ${installed} without sudo (exec-host 启动时会把 ~/.local/bin 前置到 PATH)。`
                : 'bubblewrap provisioning finished.',
            stdout,
            '验证：wsl_exec command="~/.local/bin/bwrap --version"；exec-host 启动脚本已把 ~/.local/bin 前置到 PATH，后续 bash 调用应可直接使用；若当前连接尚未看到它，请重新选择主机或重启会话。',
        ].filter(Boolean).join('\n');
    }
    const reason = res.timedOut
        ? 'timed out'
        : res.aborted
            ? 'aborted'
            : `exit ${exitCode == null ? 'unknown' : exitCode}`;
    return [
        `could not install bubblewrap without sudo (${reason}).`,
        stdout,
        stderr,
        'Manual fallback (Debian/Ubuntu): sudo apt-get update && sudo apt-get install -y bubblewrap',
        'No-sudo fallback: apt-get download bubblewrap && mkdir -p /tmp/bw && dpkg-deb -x bubblewrap_*.deb /tmp/bw && install -D -m755 /tmp/bw/usr/bin/bwrap ~/.local/bin/bwrap',
        '验证：wsl_exec command="~/.local/bin/bwrap --version"；仍失败时运行 wsl_doctor 看发行版/目标/bwrap 检查。',
    ].filter(Boolean).join('\n');
}
/**
 * 在 WSL 里准备 bubblewrap（先检查已有路径；没有则 apt 包解包到用户目录）。
 * @param cfg normalizeConfig 后的配置
 * @param opts.run/opts.signal/opts.timeoutMs 依赖注入与取消
 * @returns `{ ok, exitCode, stdout, stderr, timedOut, aborted, text }`；不抛出 runWsl 的基础设施结果
 */
export async function installBwrap(cfg, { run, signal, timeoutMs = 300000 } = {}) {
    const runner = typeof run === 'function' ? run : defaultRunWsl;
    const res = await runner(cfg, bwrapInstallScript(cfg), { timeoutMs, signal });
    const ok = res?.exitCode === 0;
    return { ...res, ok, text: summarizeBwrapInstall(res) };
}
