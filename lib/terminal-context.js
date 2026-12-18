/**
 * 用户终端从 terminalController.userLaunch 传到 subprocess.spawnTerminal 的进程内标记。
 * 只放在 env 对象上（Symbol 键，不会被 child_process 传给子进程）；用来把 WSL 用户终端
 * 与官方 Agent 终端（带 DSH_SHELL / DSH_PTY_SESSION_ID 等标记）区分开，避免后者被终端桥
 * 误改成 unsandboxed WSL bash。
 */
export const WSL_TERMINAL_CONTEXT = Symbol.for('dsh-remote-wsl.wsl-terminal-context');
