/**
 * 把 DSH 内置右侧栏「工作区文件」里的 WSL 文件拖入主对话框：React / DSH 槽位接线。
 *
 * 控制器（DOM 监听、门控、目标筛选、投放、清理、失败状态）在
 * `client.workspace-drag.controller.ts`，可在 node:test 用假 DOM 复跑。本文件只做：
 * - 用 conversation.input.overlay 的隐藏探针登记每个会话的 composer 卡片；
 * - 用 shell.overlay + DSH 原生 DropZone 呈现投放目标，失败时用 DSH Toast 兜底；
 * - 把插件 ctx 的会话输入访问包成 controller 的 resolveInput。
 */
import React from "react";
import {
	createWorkspaceFileDragController,
	type WorkspaceFileDragController,
	type WorkspaceFileDragSnapshot,
} from "./client.workspace-drag.controller.ts";

function primitives(): any {
	return typeof window === "undefined" ? null : (window as any).__dshRwUI ?? null;
}

/** 解析会话输入门面；会话不在或服务不可用时返回 undefined（由 controller 决定如何反馈）。 */
function resolveSessionInput(ctx: any, sessionId: string): any {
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
}

/**
 * 安装拖拽（浏览器里、`window.__dshRwUI` 已就绪后调用；插件入口第一行已加载）。
 *
 * @param ctx - 插件 client 上下文（slots 等）；会话输入服务在每次事件里按需取。
 * @param t - 插件 i18n 的 translate；即使面板 chunk 加载失败也由调用方保证不返回裸 key。
 * @returns 卸载清理：释放控制器监听、还原临时 draggable、释放槽位。
 */
export function installWorkspaceFileDrag(ctx: any, t: (key: string) => string): () => void {
	if (typeof document === "undefined" || typeof window === "undefined") return () => {};
	const UI = primitives();
	if (UI === null || typeof UI.DropZone !== "function") {
		// 依赖注入失败要可见：不静默假装支持拖拽。
		console.error("[dsh-remote-wsl] 工作区文件拖拽未启用：DSH ui-primitives 的 DropZone 不可用");
		return () => {};
	}
	let controller: WorkspaceFileDragController;
	try {
		controller = createWorkspaceFileDragController({
			document,
			window,
			translate: t,
			resolveInput: (sessionId) => resolveSessionInput(ctx, sessionId),
		});
	} catch (error) {
		console.error("[dsh-remote-wsl] 工作区文件拖拽未启用：控制器安装失败", error);
		return () => {};
	}
	const slotDisposers: Array<() => void> = [];
	let disposed = false;

	/** conversation.input.overlay（session scope）里的隐藏探针：拿到该会话的 composer 卡片。 */
	function ComposerProbe(props: any): any {
		// 本仓不依赖 @types/react，React 是 any；useRef 不能用类型参数。
		const probe = React.useRef(null) as { current: HTMLSpanElement | null };
		const sessionId = props?.sessionId;
		React.useEffect(() => {
			if (disposed || typeof sessionId !== "string" || sessionId === "") return undefined;
			const card = probe.current?.closest("[data-composer-card]");
			return card == null ? undefined : controller.registerComposer(card, sessionId);
		}, [sessionId]);
		return React.createElement("span", {
			ref: probe,
			hidden: true,
			"data-dsh-remote-wsl-file-drop-probe": "",
		});
	}

	/** shell.overlay：拖拽中在有效 composer 上盖 DSH 原生 DropZone；失败时显示 Toast。 */
	function FileDropZones(props: any): any {
		const Portal = props.useDocumentPortal();
		const snapshot: WorkspaceFileDragSnapshot = React.useSyncExternalStore(
			controller.subscribe,
			controller.getSnapshot,
		);
		const drag = snapshot.drag;
		let zones: any = null;
		if (drag !== undefined && drag.targets.length > 0) {
			const Icon = UI.ReferenceIconRegular;
			const icon = typeof Icon === "function" ? React.createElement(Icon, { kind: "file", size: 20 }) : null;
			zones = React.createElement(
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
						onDrop: () => controller.drop(target.sessionId),
					}),
				),
			);
		}
		let toast: any = null;
		if (snapshot.failure !== undefined) {
			if (typeof UI.Toast === "function") {
				toast = React.createElement(UI.Toast, {
					key: snapshot.failure.sequence,
					text: snapshot.failure.text,
					onDone: controller.dismissFailure,
				});
			} else {
				// Toast 原语缺失时也不能静默：至少把失败文字写进控制台。
				console.error(
					"[dsh-remote-wsl] 工作区文件拖拽失败，但 ui-primitives 的 Toast 不可用：",
					snapshot.failure.text,
				);
			}
		}
		if (zones === null && toast === null) return null;
		return React.createElement(React.Fragment, null, zones, toast);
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

	return () => {
		if (disposed) return;
		disposed = true;
		controller.dispose();
		for (const dispose of slotDisposers.splice(0)) {
			try {
				dispose();
			} catch (error) {
				console.error("[dsh-remote-wsl] 工作区文件拖拽：清理槽位失败", error);
			}
		}
	};
}
