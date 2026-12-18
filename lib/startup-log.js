/**
 * dsh-remote-wsl / startup-log —— 宿主启动诊断（桌面 GUI 没有可读的 stderr）。
 * 写 `~/.dsh/remote-wsl/startup.log`；任何失败都不能影响主流程。
 * @module dsh-remote-wsl/startup-log
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
/** 追加一行启动诊断。 */
export function logStartup(line) {
    try {
        const dir = path.join(process.env.USERPROFILE ?? os.homedir(), '.dsh', 'remote-wsl');
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(path.join(dir, 'startup.log'), `${new Date().toISOString()} ${line}\n`);
    }
    catch {
        /* 诊断不能影响主流程 */
    }
}
