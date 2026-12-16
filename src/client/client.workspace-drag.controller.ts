/**
 * 工作区文件拖拽控制器：无 React / 无模块级 DOM 依赖，可用假 DOM 在 node:test 里复跑。
 *
 * 它只负责：
 * - 只给 `[data-files-navigator]` 内、`data-files-entry="file"` 且能通过 `wslFileReference` 的
 *   行临时设 draggable；dragstart 只写插件自己的 MIME；
 * - 记录 conversation.input.overlay 探针登记的 composer 卡片，在 dragstart 时筛选有效目标；
 * - DropZone 的 drop 经 `drop(sessionId)` 写入会话草稿（`canInsertReferences` → `focus` →
 *   `addReferences`），失败时优先 `notify('error')`，否则发全局 failure 让 shell.overlay 显示 Toast；
 * - dragend / 投放 / 无按键移动 / 失焦 / 卸载时清状态并还原 draggable。
 */
import {
	WORKSPACE_FILE_DRAG_MIME,
	wslFileReference,
	type WorkspaceFileReference,
} from "./client.workspace-drag.ref.ts";

type Listener = () => void;

/** 一个可投放 composer 的屏幕矩形。 */
export interface FileDropTarget {
	readonly sessionId: string;
	readonly left: number;
	readonly top: number;
	readonly width: number;
	readonly height: number;
}

/** 正在进行的拖拽：引用对象 + 拖拽开始那一刻的有效目标。 */
export interface FileDragState {
	readonly reference: WorkspaceFileReference;
	readonly targets: readonly FileDropTarget[];
}

/** 本插件自己的失败提示（shell.overlay 用 Toast 呈现；不依赖被投放会话仍存在）。 */
export interface WorkspaceFileDragFailure {
	readonly text: string;
	readonly sequence: number;
}

/** 供 useSyncExternalStore 读取的稳定快照。 */
export interface WorkspaceFileDragSnapshot {
	readonly drag: FileDragState | undefined;
	readonly failure: WorkspaceFileDragFailure | undefined;
}

export interface WorkspaceFileDragControllerOptions {
	/** window.document；测试里传假 Document。 */
	readonly document: any;
	/** window；监听 blur。 */
	readonly window: any;
	/** 插件 i18n 的 translate（`drag.failed` 等）。 */
	readonly translate: (key: string) => string;
	/** 解析会话输入门面；会话不在/服务不可用时返回 undefined。 */
	readonly resolveInput: (sessionId: string) => any;
	/** 诊断日志出口；默认 console.error。 */
	readonly logError?: (message: string, error?: unknown) => void;
}

export interface WorkspaceFileDragController {
	/**
	 * 登记一个 composer 卡片（由 conversation.input.overlay 的隐藏探针在 effect 里调用）。
	 * @returns 清理器：取消登记该卡片。
	 */
	registerComposer(card: any, sessionId: string): () => void;
	/** 订阅拖拽/失败快照变化（React useSyncExternalStore）。 */
	subscribe(listener: Listener): () => void;
	/** 当前快照（引用稳定：只有变化时才产生新对象）。 */
	getSnapshot(): WorkspaceFileDragSnapshot;
	/** DropZone 认领 drop 后调用：把本次拖拽的引用插入指定会话草稿并收尾。 */
	drop(sessionId: string): void;
	/** 关闭全局失败 Toast（不改变拖拽状态）。 */
	dismissFailure(): void;
	/** 移除监听、还原 draggable、清空登记与状态；幂等。 */
	dispose(): void;
}

function createStore<T>(initial: T) {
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
		set: (next: T, onListenerError: (error: unknown) => void) => {
			if (next === value) return;
			value = next;
			for (const listener of [...listeners]) {
				try {
					listener();
				} catch (error) {
					onListenerError(error);
				}
			}
		},
	};
}

/** 取可调 closest 的事件目标/元素；假 DOM 与真 DOM 都满足。 */
function elementLike(target: any): any | null {
	return target != null && typeof target.closest === "function" ? target : null;
}

/** 文件树行：只在 DSH 右侧栏的 files navigator 内，避免增强其它复用该树的列表。 */
export function fileRowFromTarget(target: any): any | null {
	const element = elementLike(target);
	if (element === null) return null;
	const row = element.closest('li[data-files-entry="file"][data-files-path]');
	if (row == null || row.closest("[data-files-navigator]") === null) return null;
	return row;
}

/** 行内主操作元素：DSH 渲染为 li > div(row) > button|span(action)。 */
export function mainActionOf(row: any): any | null {
	const action = row?.firstElementChild?.firstElementChild ?? null;
	return action != null && typeof action.contains === "function" ? action : null;
}

/** 草稿编辑器必须仍是可编辑的 contenteditable（拖拽期间可能进入锁定/发送态）。 */
export function showsEditableDraft(card: any): boolean {
	return (
		card != null &&
		typeof card.querySelector === "function" &&
		card.querySelector('[data-composer-input][contenteditable="true"]') !== null
	);
}

/**
 * 创建控制器并挂上文档监听。创建即生效；用完必须调用 `dispose()`。
 */
export function createWorkspaceFileDragController(
	options: WorkspaceFileDragControllerOptions,
): WorkspaceFileDragController {
	const { document: doc, window: win, translate, resolveInput } = options;
	const logError = (message: string, error?: unknown): void => {
		if (typeof options.logError === "function") {
			options.logError(message, error);
			return;
		}
		if (error === undefined) console.error(message);
		else console.error(message, error);
	};
	const store = createStore<WorkspaceFileDragSnapshot>({ drag: undefined, failure: undefined });
	const setSnapshot = (next: WorkspaceFileDragSnapshot): void => {
		store.set(next, (error) => logError("[dsh-remote-wsl] 工作区文件拖拽：订阅者失败", error));
	};
	/** composer 卡片 → 会话 id；由 conversation.input.overlay 的隐藏探针登记。 */
	const composers = new Map<any, string>();
	/** 被本插件临时设成 draggable 的行内主操作元素 → 它原来的 draggable 属性值。 */
	const armed = new Map<any, string | null>();
	let failureSequence = 0;
	let disposed = false;

	const registerComposer = (card: any, sessionId: string): (() => void) => {
		composers.set(card, sessionId);
		return () => {
			if (composers.get(card) === sessionId) composers.delete(card);
		};
	};

	const reportFailureText = (text: string): void => {
		const current = store.getSnapshot();
		setSnapshot({ ...current, failure: { text, sequence: ++failureSequence } });
	};

	/**
	 * 失败反馈：优先用被投放会话的输入门面 `notify('error', …)`；输入门面不存在或没有/抛错
	 * 的 notify 时，发全局 failure（shell.overlay 渲染 Toast），并留下诊断日志——不静默吞错。
	 */
	const showFailure = (input: any, key = "drag.failed"): void => {
		const text = translate(key);
		if (input != null && typeof input.notify === "function") {
			try {
				input.notify("error", text);
				return;
			} catch (error) {
				logError(
					"[dsh-remote-wsl] 工作区文件拖拽：会话提示失败，回落到全局 Toast",
					error,
				);
			}
		} else if (input != null) {
			logError("[dsh-remote-wsl] 工作区文件拖拽：会话输入没有 notify，回落到全局 Toast");
		}
		reportFailureText(text);
	};

	/**
	 * 拖拽开始那一刻的有效投放目标：每个会话一张可编辑草稿、可插入引用、确实在屏幕最上层
	 * 的 composer 卡片。与内置 Session 拖拽同样的命中判据（见 dsh-client-ui-reference/session-drop）。
	 */
	const collectTargets = (): FileDropTarget[] => {
		const targets: FileDropTarget[] = [];
		const seen = new Set<string>();
		for (const [card, sessionId] of composers) {
			if (card == null || typeof card.getBoundingClientRect !== "function" || !card.isConnected) {
				continue;
			}
			if (seen.has(sessionId)) continue;
			const rect = card.getBoundingClientRect();
			if (rect.width <= 0 || rect.height <= 0) continue;
			const top = doc
				.elementsFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
				.find((element: any) => element.closest?.("[data-drop-zone]") === null);
			if (top === undefined || !card.contains(top)) continue;
			if (!showsEditableDraft(card)) continue;
			const input = resolveInput(sessionId);
			if (input?.canInsertReferences?.() !== true) continue;
			seen.add(sessionId);
			targets.push({
				sessionId,
				left: rect.left,
				top: rect.top,
				width: rect.width,
				height: rect.height,
			});
		}
		return targets;
	};

	/** 清除拖拽可视态，并还原所有被我们临时设成 draggable 的文件行。 */
	const finish = (): void => {
		for (const [action, original] of [...armed]) {
			armed.delete(action);
			if (action?.isConnected === false) continue;
			if (original === null) action.removeAttribute("draggable");
			else action.setAttribute("draggable", original);
		}
		const current = store.getSnapshot();
		if (current.drag !== undefined) setSnapshot({ ...current, drag: undefined });
	};

	/**
	 * 把当前拖拽的引用插入某会话草稿。DropZone 已接管 drop；这里只做最后一道有效性检查
	 * （拖拽期间草稿可能进入发送/锁定态，或会话被释放）并走 DSH 的会话输入 API。
	 */
	const drop = (sessionId: string): void => {
		const active = store.getSnapshot().drag;
		if (active === undefined) return;
		const reference = active.reference;
		finish();
		const input = resolveInput(sessionId);
		if (input === undefined) {
			logError(
				`[dsh-remote-wsl] 工作区文件拖拽：会话 ${sessionId} 的输入门面不可用，引用未插入；改用全局 Toast`,
			);
			reportFailureText(translate("drag.failed"));
			return;
		}
		const editable = [...composers].some(
			([card, id]) => id === sessionId && card?.isConnected !== false && showsEditableDraft(card),
		);
		try {
			if (
				!editable ||
				typeof input.canInsertReferences !== "function" ||
				input.canInsertReferences() !== true
			) {
				showFailure(input);
				return;
			}
			input.focus?.();
			if (typeof input.addReferences !== "function" || !input.addReferences([reference])) {
				showFailure(input);
			}
		} catch (error) {
			logError("[dsh-remote-wsl] 工作区文件拖拽：插入引用失败", error);
			showFailure(input);
		}
	};

	const onPointerDown = (event: any): void => {
		if (event.button !== 0) return;
		const row = fileRowFromTarget(event.target);
		if (row === null) return;
		const action = mainActionOf(row);
		if (action === null || event.target == null || !action.contains(event.target)) return;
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

	const onDragStart = (event: any): void => {
		const row = fileRowFromTarget(event.target);
		if (row === null) return;
		const action = mainActionOf(row);
		if (action === null || !armed.has(action)) return;
		const transfer = event.dataTransfer;
		if (transfer == null) return;
		const path = row.getAttribute("data-files-path");
		const reference = wslFileReference(path);
		if (reference === undefined) return;
		try {
			transfer.effectAllowed = "copy";
			transfer.setData(WORKSPACE_FILE_DRAG_MIME, path ?? "");
			const current = store.getSnapshot();
			setSnapshot({ ...current, drag: { reference, targets: collectTargets() } });
		} catch (error) {
			logError("[dsh-remote-wsl] 工作区文件拖拽：写入拖拽数据失败", error);
			finish();
		}
	};

	const onPointerUp = (): void => {
		if (store.getSnapshot().drag === undefined) finish();
	};

	const onDragEnd = (): void => {
		if (store.getSnapshot().drag !== undefined || armed.size > 0) finish();
	};

	const onMouseMove = (event: any): void => {
		// 源节点在拖拽中卸载时 dragend 不会到达；第一次无按键移动就收尾（与内置 Session 拖拽一致）。
		if (store.getSnapshot().drag !== undefined && event.buttons === 0) finish();
	};

	const onBlur = (): void => {
		finish();
	};

	const dismissFailure = (): void => {
		const current = store.getSnapshot();
		if (current.failure !== undefined) setSnapshot({ ...current, failure: undefined });
	};

	const dispose = (): void => {
		if (disposed) return;
		disposed = true;
		doc.removeEventListener("pointerdown", onPointerDown, true);
		doc.removeEventListener("pointerup", onPointerUp, true);
		doc.removeEventListener("pointercancel", onPointerUp, true);
		doc.removeEventListener("dragstart", onDragStart, true);
		doc.removeEventListener("dragend", onDragEnd, true);
		doc.removeEventListener("mousemove", onMouseMove, true);
		win.removeEventListener("blur", onBlur);
		finish();
		composers.clear();
		setSnapshot({ drag: undefined, failure: undefined });
	};

	doc.addEventListener("pointerdown", onPointerDown, true);
	doc.addEventListener("pointerup", onPointerUp, true);
	doc.addEventListener("pointercancel", onPointerUp, true);
	doc.addEventListener("dragstart", onDragStart, true);
	doc.addEventListener("dragend", onDragEnd, true);
	doc.addEventListener("mousemove", onMouseMove, true);
	win.addEventListener("blur", onBlur);

	return {
		registerComposer,
		subscribe: store.subscribe,
		getSnapshot: store.getSnapshot,
		drop,
		dismissFailure,
		dispose,
	};
}
