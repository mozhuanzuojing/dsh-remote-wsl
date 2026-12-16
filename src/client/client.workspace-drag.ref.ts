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
 * DSH 文件树给出的绝对路径：必须是带发行版与文件段的 WSL UNC
 *（`\\wsl.localhost\<distro>\…` 或 `\\wsl$\<distro>\…`）。
 */
const WSL_UNC_FILE = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/][^\\/]+[\\/][\s\S]+$/i;

/** @returns 是否为可引用的 WSL UNC 文件路径（不是目录根、不是本机盘符或普通网络共享）。 */
export function isWslUncPath(path: unknown): path is string {
	return typeof path === "string" && WSL_UNC_FILE.test(path);
}

/**
 * 从 DSH 文件树 key 取文件名。
 *
 * DSH 0.3.0-rc.2 的 `childPath` 以 `/` 追加子项，所以 UNC 根的混合路径形如
 * `\\wsl.localhost\Ubuntu\home\g\proj/README.md`。取最后一个 `/` 之后的部分得到显示名；
 * 文件名含 `\` 的键会由 `wslFileReference` 明确拒绝（见那边的不变量）。没有 `/` 的
 * 纯 UNC 路径退回最后一个 `\`（只用于诊断，不用于生成引用）。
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
 * `ref` 用规范化的反斜杠 UNC（与桌面端从资源管理器拖入时 host 给出的路径同形），
 * 这样模型收到的 `@…` 与发送后由 DSH 解析的文件引用一致。含空白时用 DSH 的
 * `@"…"` 语法；含双引号或控制字符时语法无法安全表示，返回 undefined。
 *
 * 反斜杠不变量：DSH 树 key 是「UNC 根 + `/` + 子路径」，只有 `/` 是 DSH 追加的分隔符；
 * 根里的 `\` 是 UNC 的原生分隔符。子路径里一旦出现 `\`，它要么是 Linux 文件名里的字面
 * 反斜杠（UNC 没有转义，发送后会被 `parseUnc`/Windows 当目录分隔符，指向另一个文件），
 * 要么来自非 DSH 树 key 的路径。没有 `/` 的纯反斜杠 UNC 也无法证明文件名不含 `\`。
 * 两种都 fail-closed 返回 undefined（与 `src/unc-path.ts` 的 `wslUncPath` 拒绝不变量同源）。
 *
 * @param path - 文件树行 `data-files-path` 的原始值。
 * @returns 引用对象；不是 WSL UNC 文件路径或语法不可表示时为 undefined。
 */
export function wslFileReference(path: unknown): WorkspaceFileReference | undefined {
	if (!isWslUncPath(path)) return undefined;
	const boundary = path.indexOf("/");
	if (boundary < 0) return undefined;
	if (path.slice(boundary + 1).includes("\\")) return undefined;
	const label = fileNameOfTreePath(path);
	if (label === "" || label === "." || label === "..") return undefined;
	const canonical = path.replace(/\//g, "\\");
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
