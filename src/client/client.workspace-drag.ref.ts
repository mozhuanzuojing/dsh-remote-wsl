/**
 * WSL 工作区文件拖入主对话框：纯函数部分（无 React / DOM 依赖，Node 单测直接导入）。
 *
 * 文件引用是 `ReferenceInsert` 对象，`ref` 是 DSH `@file` mention 语法；发送后它就是普通
 * 提示词文本，模型必须自己调用文件工具读取内容，不会附带文件字节。
 */

/** 只用于本插件发起的拖拽；不占用 DSH 的 Files / application/x-dsh-file。 */
export const WORKSPACE_FILE_DRAG_MIME = "application/x-dsh-remote-wsl-file";

/** 与 DSH `ReferenceInsert` 里文件引用一致的最小形状。 */
export interface WorkspaceFileReference {
	readonly source: "reference";
	readonly ref: string;
	readonly label: string;
	readonly appearance: "file";
	readonly clipboardText: string;
}

/**
 * 归一化后的 WSL UNC 文件：必须是带发行版与文件段的 `\\wsl.localhost\<distro>\…`
 * 或 `\\wsl$\<distro>\…`。
 */
const WSL_UNC_FILE = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/][^\\/]+[\\/][\s\S]+$/i;

/** Win32 扩展 UNC 前缀：`\\?\UNC\`、`//?/UNC/`、`\\.\UNC\`；也接受直接挂在 server 前的 `\\?\`。 */
const EXTENDED_UNC_PREFIX = /^[\\/]{2}[?.][\\/](?:UNC[\\/])?/i;

/**
 * 把 DSH 文件树 key 的 WSL UNC 写法归一成规范的反斜杠 UNC；不接受的路径返回 undefined。
 *
 * 接受的写法：
 * - `\\wsl.localhost\<distro>\…` / `\\wsl$\<distro>\…`（DSH 树 key 的反斜杠根 + `/` 子路径）
 * - `//wsl.localhost/<distro>/…`、`\\wsl.localhost/<distro>/…` 等正/混合分隔符（子路径边界之后无反斜杠）
 * - `\\?\UNC\…`、`//?/UNC/…`、`\\.\UNC\…`、`\\?\wsl.localhost\…` 的扩展前缀先被去掉
 * - 缺少前导 `\\`、多余前导斜杠的写法会自动补齐/规范；`wsl$` 保留原主机名
 *
 * 不建议归一化的 POSIX `/home/…`、Windows 盘符 `C:\…`、普通 SMB UNC 返回 undefined。
 *
 * 反斜杠/子路径不变量：DSH 树 key 是「UNC 根 + `/` + 子路径」。没有 `/` 就没有可信的
 * DSH 子路径边界：纯反斜杠中 Linux 文件名的字面 `\` 与 UNC 分隔符无法区分，所以 fail-closed。
 * 有 `/` 时，在**第一个 `/` 之后**出现 `\` 同样 fail-closed（Linux 文件名里的 `\` 会被
 * Windows/`parseUnc` 当成分隔符，指向另一个文件）。通过后才把所有 `/` 规范成 `\` 并返回。
 */
function normalizeWslUncPath(path: unknown): string | undefined {
	if (typeof path !== "string" || path.length === 0) return undefined;
	const withoutExtended = path.replace(EXTENDED_UNC_PREFIX, "");
	const relative = withoutExtended.replace(/^[\\/]+/, "");
	const canonical = `\\\\${relative}`;
	if (!WSL_UNC_FILE.test(canonical)) return undefined;
	const boundary = canonical.indexOf("/");
	if (boundary < 0) return undefined;
	if (canonical.slice(boundary + 1).includes("\\")) return undefined;
	return canonical.replace(/\//g, "\\");
}

/**
 * @returns 路径是否能通过 WSL UNC 写法归一化（要求带 `/` 子路径边界；拒绝无 `/` 的纯反斜杠、
 * 发行版根、盘符、普通共享或 POSIX）。**只表示可归一化，不表示可生成引用**：空文件名
 * （如尾部 `/`）、`.`/`..`、双引号/控制字符由 `wslFileReference` 的 label 与字符检查再拒绝。
 */
export function isNormalizableWslUncFile(path: unknown): boolean {
	return normalizeWslUncPath(path) !== undefined;
}

/**
 * 从 DSH 文件树 key 取文件名。
 *
 * DSH 0.3.0-rc.2 的 `childPath` 以 `/` 追加子项，所以 UNC 根的混合路径形如
 * `\\wsl.localhost\Ubuntu\home\g\proj/README.md`。取最后一个 `/` 之后的部分得到显示名；
 * 带 `/` 且子路径含 `\` 的键会由 `normalizeWslUncPath` 明确拒绝。没有 `/` 时退回最后
 * 一个 `\`，仅用于诊断（`wslFileReference` 的门控会拒绝无 `/` 输入）。
 */
export function fileNameOfTreePath(path: string): string {
	const slash = path.lastIndexOf("/");
	if (slash >= 0) return path.slice(slash + 1);
	const backslash = path.lastIndexOf("\\");
	return backslash >= 0 ? path.slice(backslash + 1) : path;
}

/**
 * 把文件树的 WSL 文件路径变成 DSH 文件引用对象。
 *
 * 输入先经 `normalizeWslUncPath` 自动识别：`wsl$`、正/混合斜杠、`\\?\UNC\` 扩展前缀、
 * 缺前导 `\\`、多余前导斜杠等写法都会归成规范反斜杠 UNC（必须带 DSH 的 `/` 子路径边界）。
 * 输出 `ref` 是反斜杠 UNC（与桌面端从资源管理器拖入时 host 给出的路径同形），这样模型
 * 收到的 `@…` 与发送后由 DSH 解析的文件引用一致。含空白时用 DSH 的 `@"…"` 语法；含双引号
 * 或控制字符时语法无法安全表示，返回 undefined。
 *
 * 反斜杠不变量：DSH 树 key 是「UNC 根 + `/` + 子路径」，只有 `/` 是 DSH 追加的分隔符；
 * 根里的 `\` 是 UNC 的原生分隔符。没有 `/` 的纯反斜杠 UNC 无法证明文件名不含 `\`，拒绝。
 * 带 `/` 的路径里，子路径一旦出现 `\`，它要么是 Linux 文件名里的字面反斜杠（UNC 没有
 * 转义，发送后会被 `parseUnc`/Windows 当目录分隔符，指向另一个文件），要么来自歧义混合
 * 写法——同样 fail-closed 返回 undefined（与 `src/unc-path.ts` 的 `wslUncPath` 拒绝不变量同源）。
 *
 * @param path - 文件树行 `data-files-path` 的原始值。
 * @returns 引用对象；不是 WSL UNC 文件路径或语法不可表示时为 undefined。
 */
export function wslFileReference(path: unknown): WorkspaceFileReference | undefined {
	const canonical = normalizeWslUncPath(path);
	if (canonical === undefined) return undefined;
	const label = fileNameOfTreePath(canonical);
	if (label === "" || label === "." || label === "..") return undefined;
	if (/[\u0000-\u001f\u007f-\u009f"]/u.test(canonical)) return undefined;
	const mention = /\s/u.test(canonical) ? `@"${canonical}"` : `@${canonical}`;
	return {
		source: "reference",
		ref: mention,
		label,
		appearance: "file",
		clipboardText: mention,
	};
}
