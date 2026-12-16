/**
 * 把 DSH 内置右侧栏「工作区文件」里的 WSL 文件拖入主对话框。
 *
 * 边界（DSH 0.3.0-rc.2 实测）：
 * - 内置文件树没有 draggable，也没有可供外部插件注册的行拖拽钩子；这里只在
 *   pointerdown 时把「WSL UNC 文件行」的主操作元素临时设为 draggable，不对本机
 *   Windows 文件或其它树（例如变更列表）生效。
 * - 拖拽只写本插件自己的 MIME（WORKSPACE_FILE_DRAG_MIME），从不写 Files /
 *   application/x-dsh-file，因此不会触发 DSH 的附件投放，也不影响系统文件拖入。
 * - 投放用官方 DropZone 原语与 conversation.input.for(...).addReferences：与内置
 *   Session 拖拽同一路径插入引用对象；不会上传或附带文件内容。
 *
 * 兼容性靠 DSH 的以下 DOM/服务契约；scripts/check-workspace-drag-contract.ts 会核对
 * 已安装版本。契约漂移时这里不报错炸页面：找不到行就不会有拖拽（需要靠门禁提前发现）。
 */
import React from "react";
import {
	WORKSPACE_FILE_DRAG_MIME,
	wslFileReference,
	type WorkspaceFileReference,
} from "./client.workspace-drag.ref.ts";

type Listener = () => void;

interface FileDropTarget {
	readonly sessionId: string;
	readonly left: number;
	readonly top: number;
	readonly width: number;
	readonly height: number;
}

interface FileDragState {
	readonly reference: WorkspaceFileReference;
	readonly targets: readonly FileDropTarget[];
}

function createDragStore(initial: FileDragState | undefined) {
	let value = initial;
	const listeners = new Set<Listener>();
	return {
		getSnapshot: () => value,
		subscribe: (listener: Listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		set: (next: FileDragState | undefined) => {
			if (next === value) return;
			value = next;
			for (const listener of [...listeners]) {
				try {
					listener();
				} catch (error) {
					console.error("[dsh-remote-wsl] 工作区文件拖拽：订阅者失败", error);
				}
			}
		},
	};
}

function primitives(): any {
	return typeof window === "undefined" ? null : (window as any).__dshRwUI ?? null;
}

function showsEditableDraft(card: Element): boolean {
	return card.querySelector('[data-composer-input][contenteditable="true"]') !== null;
}

/** 文件树行：只在 DSH 右侧栏的 files navigator 内，避免增强其它复用该树的列表。 */
function fileRowFromTarget(target: EventTarget | null): HTMLElement | null {
	if (!(target instanceof Element)) return null;
	const row = target.closest('li[data-files-entry="file"][data-files-path]');
	if (row === null || row.closest("[data-files-navigator]") === null) return null;
	return row as HTMLElement;
}

/** 行内主操作元素：DSH 渲染为 li > div(row) > button|span(action)。 */
function mainActionOf(row: HTMLElement): HTMLElement | null {
	const action = row.firstElementChild?.firstElementChild;
	return action instanceof HTMLElement ? action : null;
}

/**
 * 安装拖拽。必须在浏览器里、且 `window.__dshRwUI` 已就绪后调用（插件入口第一行已加载）。
 *
 * @param ctx - 插件 client 上下文（只读 slots 等）；会话输入服务在每次事件里按需取，允许晚挂载。
 * @param t - 插件 i18n 的 translate（`tr`），用于错误提示与 DropZone 文案。
 * @returns 卸载清理：移除监听、还原临时 draggable、释放槽位、清空拖拽状态。
 */
export function installWorkspaceFileDrag(ctx: any, t: (key: string) => string): () => void {
	if (typeof document === "undefined" || typeof window === "undefined") return () => {};
	const UI = primitives();
	if (UI === null || typeof UI.DropZone !== "function") {
		// 依赖注入失败要可见：不静默假装支持拖拽。
		console.error("[dsh-remote-wsl] 工作区文件拖拽未启用：DSH ui-primitives 的 DropZone 不可用");
		return () => {};
	}
	const doc = document;
	const store = createDragStore(undefined);
	/** composer 卡片 → 会话 id；由 conversation.input.overlay 的隐藏探针登记。 */
	const composers = new Map<Element, string>();
	/** 被本插件临时设成 draggable 的行内主操作元素 → 它原来的 draggable 属性值。 */
	const armed = new Map<HTMLElement, string | null>();
	const slotDisposers: Array<() => void> = [];
	let disposed = false;

	/** 解析会话输入门面；会话不在或服务不可用时返回 undefined（调用方决定是否提示）。 */
	const resolveInput = (sessionId: string): any => {
		try {
			const sessions = typeof ctx.get === "function" ? ctx.get("sessions") : undefined;
			const conversation = typeof ctx.get === "function" ? ctx.get("conversation") : undefined;
			const binding = typeof sessions?.binding === "function" ? sessions.binding(sessionId) : undefined;
			if (binding === undefined || typeof conversation?.input?.for !== "function") return undefined;
			return conversation.input.for(binding.ctx);
		} catch (error) {
			console.error("[dsh-remote-wsl] 工作区文件拖拽：无法解析会话输入", error);
			return undefined;
		}
	};

	const registerComposer = (card: Element, sessionId: string): (() => void) => {
		composers.set(card, sessionId);
		return () => {
			if (composers.get(card) === sessionId) composers.delete(card);
		};
	};

	/**
	 * 拖拽开始那一刻的有效投放目标：每个会话一张可编辑草稿、可插入引用、确实在屏幕最上层
	 * 的 composer 卡片。与内置 Session 拖拽同样的命中判据（见 dsh-client-ui-reference/session-drop）。
	 */
	const collectTargets = (): FileDropTarget[] => {
		const targets: FileDropTarget[] = [];
		const seen = new Set<string>();
		for (const [card, sessionId] of composers) {
			if (!(card instanceof Element) || !card.isConnected) continue;
			if (seen.has(sessionId)) continue;
			const rect = card.getBoundingClientRect();
			if (rect.width <= 0 || rect.height <= 0) continue;
			const top = doc
				.elementsFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
				.find((element) => element.closest("[data-drop-zone]") === null);
			if (top === undefined || !card.contains(top)) continue;
			if (!showsEditableDraft(card)) continue;
			const input = resolveInput(sessionId);
			if (input?.canInsertReferences?.() !== true) continue;
			seen.add(sessionId);
			targets.push({ sessionId, left: rect.left, top: rect.top, width: rect.width, height: rect.height });
		}
		return targets;
	};

	/** 清除拖拽可视态，并还原所有被我们临时设成 draggable 的文件行。 */
	const finish = (): void => {
		store.set(undefined);
		for (const [action, original] of [...armed]) {
			armed.delete(action);
			if (!action.isConnected) continue;
			if (original === null) action.removeAttribute("draggable");
			else action.setAttribute("draggable", original);
		}
	};

	/**
	 * 在会话草稿里插入一个文件引用对象。DropZone 已接管 drop，这里只做最后一道有效性
	 * 检查（拖拽期间草稿可能进入发送/锁定态）并走 DSH 的公开会话输入 API。
	 */
	const dropFile = (sessionId: string, reference: WorkspaceFileReference): void => {
		finish();
		const input = resolveInput(sessionId);
		if (input === undefined) {
			console.error(`[dsh-remote-wsl] 工作区文件拖拽：会话 ${sessionId} 的输入门面不可用，引用未插入`);
			return;
		}
		const editable = [...composers].some(
			([card, id]) => id === sessionId && card.isConnected && showsEditableDraft(card),
		);
		try {
			if (
				!editable ||
				typeof input.canInsertReferences !== "function" ||
				input.canInsertReferences() !== true
			) {
				input.notify?.("error", t("drag.failed"));
				return;
			}
			input.focus?.();
			if (typeof input.addReferences !== "function" || !input.addReferences([reference])) {
				input.notify?.("error", t("drag.failed"));
			}
		} catch (error) {
			console.error("[dsh-remote-wsl] 工作区文件拖拽：插入引用失败", error);
			input.notify?.("error", t("drag.failed"));
		}
	};

	const onPointerDown = (event: PointerEvent): void => {
		if (event.button !== 0) return;
		const row = fileRowFromTarget(event.target);
		if (row === null) return;
		const action = mainActionOf(row);
		if (action === null || !(event.target instanceof Node) || !action.contains(event.target)) return;
		const reference = wslFileReference(row.getAttribute("data-files-path"));
		if (reference === undefined) return;
		if (armed.has(action)) return;
		const original = action.getAttribute("draggable");
		// DSH 将来若自己让行可拖，就让位给原生实现，避免双重 dragstart 处理。
		if (original === "true") return;
		if (original === null && action.draggable === true) return;
		armed.set(action, original);
		action.setAttribute("draggable", "true");
	};

	const onDragStart = (event: DragEvent): void => {
		const row = fileRowFromTarget(event.target);
		if (row === null) return;
		const action = mainActionOf(row);
		if (action === null || !armed.has(action)) return;
		const transfer = event.dataTransfer;
		if (transfer === null) return;
		const path = row.getAttribute("data-files-path");
		const reference = wslFileReference(path);
		if (reference === undefined) return;
		try {
			transfer.effectAllowed = "copy";
			transfer.setData(WORKSPACE_FILE_DRAG_MIME, path ?? "");
			store.set({ reference, targets: collectTargets() });
		} catch (error) {
			console.error("[dsh-remote-wsl] 工作区文件拖拽：写入拖拽数据失败", error);
			finish();
		}
	};

	const onPointerUp = (): void => {
		if (store.getSnapshot() === undefined) finish();
	};

	const onDragEnd = (): void => {
		if (store.getSnapshot() !== undefined || armed.size > 0) finish();
	};

	const onMouseMove = (event: MouseEvent): void => {
		// 源节点在拖拽中卸载时 dragend 不会到达；第一次无按键移动就收尾（与内置 Session 拖拽一致）。
		if (store.getSnapshot() !== undefined && event.buttons === 0) finish();
	};

	const onBlur = (): void => {
		finish();
	};

	/** conversation.input.overlay（session scope）里的隐藏探针：拿到该会话的 composer 卡片。 */
	function ComposerProbe(props: any): any {
		// 本仓不依赖 @types/react，React 是 any；useRef 不能用类型参数。
		const probe = React.useRef(null) as { current: HTMLSpanElement | null };
		const sessionId = props?.sessionId;
		React.useEffect(() => {
			if (disposed || typeof sessionId !== "string" || sessionId === "") return undefined;
			const card = probe.current?.closest("[data-composer-card]");
			return card == null ? undefined : registerComposer(card, sessionId);
		}, [sessionId]);
		return React.createElement("span", {
			ref: probe,
			hidden: true,
			"data-dsh-remote-wsl-file-drop-probe": "",
		});
	}

	/** shell.overlay：拖拽进行中在有效 composer 上盖 DSH 原生 DropZone。 */
	function FileDropZones(props: any): any {
		const Portal = props.useDocumentPortal();
		const drag = React.useSyncExternalStore(store.subscribe, store.getSnapshot);
		if (drag === undefined || drag.targets.length === 0) return null;
		const Icon = UI.ReferenceIconRegular;
		const icon = typeof Icon === "function" ? React.createElement(Icon, { kind: "file", size: 20 }) : null;
		return React.createElement(
			Portal,
			null,
			drag.targets.map((target) =>
				React.createElement(UI.DropZone, {
					key: target.sessionId,
					rect: { left: target.left, top: target.top, width: target.width, height: target.height },
					quiet: true,
					raised: true,
					icon,
					label: t("drag.dropHere"),
					onDrop: () => dropFile(target.sessionId, drag.reference),
				}),
			),
		);
	}

	/** 注册到 DSH 的官方槽；disposer 失败只记录，不让卸载半途崩掉。 */
	const addSlot = (name: string, register: () => unknown): void => {
		try {
			const dispose = ctx.slots.inject(name, () => {
				const result = register();
				if (typeof result === "function") slotDisposers.push(result as () => void);
				return result;
			});
			if (typeof dispose === "function") slotDisposers.push(dispose as () => void);
		} catch (error) {
			console.error(`[dsh-remote-wsl] 工作区文件拖拽：注册槽 ${name} 失败`, error);
		}
	};

	addSlot("conversation.input.overlay", () =>
		ctx.slots.register(
			{
				name: "conversation.input.overlay",
				id: "dsh-remote-wsl.workspace-file-drop-probe",
				order: 1000,
			},
			ComposerProbe,
		),
	);
	addSlot("shell.overlay", () =>
		ctx.slots.register(
			{
				name: "shell.overlay",
				id: "dsh-remote-wsl.workspace-file-drop-zones",
			},
			FileDropZones,
		),
	);

	doc.addEventListener("pointerdown", onPointerDown, true);
	doc.addEventListener("pointerup", onPointerUp, true);
	doc.addEventListener("pointercancel", onPointerUp, true);
	doc.addEventListener("dragstart", onDragStart, true);
	doc.addEventListener("dragend", onDragEnd, true);
	doc.addEventListener("mousemove", onMouseMove, true);
	window.addEventListener("blur", onBlur);

	return () => {
		if (disposed) return;
		disposed = true;
		doc.removeEventListener("pointerdown", onPointerDown, true);
		doc.removeEventListener("pointerup", onPointerUp, true);
		doc.removeEventListener("pointercancel", onPointerUp, true);
		doc.removeEventListener("dragstart", onDragStart, true);
		doc.removeEventListener("dragend", onDragEnd, true);
		doc.removeEventListener("mousemove", onMouseMove, true);
		window.removeEventListener("blur", onBlur);
		finish();
		composers.clear();
		for (const dispose of slotDisposers.splice(0)) {
			try {
				dispose();
			} catch (error) {
				console.error("[dsh-remote-wsl] 工作区文件拖拽：清理槽位失败", error);
			}
		}
	};
}
