import React from 'react';

		function humanSize(value) {
			if (typeof value !== "number" || !Number.isFinite(value)) return "";
			if (value < 1024) return value + " B";
			if (value < 1024 * 1024) return (value / 1024).toFixed(1) + " KB";
			if (value < 1024 * 1024 * 1024) return (value / 1024 / 1024).toFixed(1) + " MB";
			return (value / 1024 / 1024 / 1024).toFixed(1) + " GB";
		}
		function humanMtime(value) {
			const ms = Number(value);
			if (!Number.isFinite(ms)) return "";
			const date = new Date(ms);
			if (Number.isNaN(date.getTime())) return "";
			return date.toISOString().slice(0, 16).replace("T", " ");
		}
		/** 每个目录的滚动位置（模块级：面板重挂/回退都能回到原处）。 */
		const scrollMemory = new Map();
		/** 窗口化几何：行高 32 + gap 2；overscan 4 行。 */
		const ROW_BLOCK = 34, OVERSCAN = 4;
		/**
		 * 找到滚动体（SPEC §7.2.2：列表自己就是滚动体）。判据只用 overflowY，不能要求"此刻
		 * scrollHeight > clientHeight" —— 刚挂载时只有十几行，容器还不可滚动；按旧判据会退化成
		 * 监听 window，虚拟列表撑高后永远收不到 scroll（实测卡在 index 0..23）。
		 */
		function findScrollParent(node) {
			let current = node === null ? null : node;
			while (current !== null && current !== document.body) {
				const style = window.getComputedStyle(current);
				if (/(auto|scroll|overlay)/.test(style.overflowY)) return current;
				current = current.parentElement;
			}
			return null;
		}
		/** 视口窗口（只渲染 start..end）；滚动/尺寸变化用 rAF 合并。小目录不启用，几何与旧实现一致。 */
		function useListWindow(count, listRef, enabled) {
			const [win, setWin] = React.useState(function () {
				return enabled ? { start: 0, end: Math.min(count, OVERSCAN * 4), padTop: 0, padBottom: 0 } : { start: 0, end: count, padTop: 0, padBottom: 0 };
			});
			React.useEffect(
				function () {
					const list = listRef.current;
					if (enabled !== true || list === null || count === 0) {
						setWin({ start: 0, end: enabled === true ? Math.min(count, OVERSCAN * 4) : count, padTop: 0, padBottom: 0 });
						return undefined;
					}
					const scroller = findScrollParent(list);
					let raf = 0;
					const compute = function () {
						raf = 0;
						const listRect = list.getBoundingClientRect();
						const scRect = scroller === null ? null : scroller.getBoundingClientRect();
						const self = scroller === list;
						// ① 列表自己滚（SPEC 常态）⇒ 偏移 = scrollTop；② 列表是外层容器子元素 ⇒ 用视口顶差。
						const viewTop = scroller === null ? -listRect.top : self ? list.scrollTop : scRect.top - listRect.top;
						const height = scroller === null ? window.innerHeight : scroller.clientHeight;
						const first = Math.max(0, Math.floor(viewTop / ROW_BLOCK) - OVERSCAN);
						const last = Math.min(count, Math.ceil((viewTop + height) / ROW_BLOCK) + OVERSCAN);
						const start = Math.min(first, Math.max(0, count - 1));
						const end = Math.max(start, last);
						setWin(function (prev) {
							if (prev.start === start && prev.end === end) return prev;
							return { start, end, padTop: start * ROW_BLOCK, padBottom: Math.max(0, (count - end) * ROW_BLOCK) };
						});
					};
					const schedule = function () {
						if (raf !== 0) return;
						raf = window.requestAnimationFrame(compute);
					};
					compute();
					if (scroller === null) window.addEventListener("scroll", schedule, { passive: true });
					else scroller.addEventListener("scroll", schedule, { passive: true });
					window.addEventListener("resize", schedule);
					let observer = null;
					if (typeof ResizeObserver === "function") {
						observer = new ResizeObserver(schedule);
						observer.observe(list);
						if (scroller !== null) observer.observe(scroller);
					}
					return function () {
						if (raf !== 0) window.cancelAnimationFrame(raf);
						if (scroller === null) window.removeEventListener("scroll", schedule);
						else scroller.removeEventListener("scroll", schedule);
						window.removeEventListener("resize", schedule);
						if (observer !== null) observer.disconnect();
					};
				},
				[count, enabled],
			);
			return win;
		}
		function renderEntries(props) {
			const {
				React, browse, cwd, visibleEntries, searching, search,
				focusIndex, setFocusIndex, jumpTo, joinWslPath, normalizeWslPath,
				icon, t, errorText, listPath, showHidden, hiddenCount, homePathOf,
				VIRTUAL_MIN_ROWS, prefetchDir, cancelPrefetch, run, clearSearch, searchRef, api,
				runDaemon, daemonKnown, daemon, action, activeDistro,
			} = props;
			// ===== P2：行选中 + 右键上下文菜单（VS Code Explorer 风格）=====
			const [selected, setSelected] = React.useState(-1);
			const [ctxMenu, setCtxMenu] = React.useState(null);
			React.useEffect(function () {
				if (ctxMenu === null) return undefined;
				const close = function () { setCtxMenu(null); };
				const onKey = function (e) { if (e.key === "Escape") { e.preventDefault(); setCtxMenu(null); } };
				const timer = window.setTimeout(function () { window.addEventListener("click", close); window.addEventListener("contextmenu", close); }, 0);
				window.addEventListener("keydown", onKey);
				window.addEventListener("scroll", close, true);
				return function () { window.clearTimeout(timer); window.removeEventListener("click", close); window.removeEventListener("contextmenu", close); window.removeEventListener("keydown", onKey); window.removeEventListener("scroll", close, true); };
			}, [ctxMenu]);
			const openCtx = function (event, index, childPath, isDir) { event.preventDefault(); event.stopPropagation(); setSelected(index); setCtxMenu({ x: event.clientX, y: event.clientY, childPath: childPath, isDir: isDir }); };
			const ctxDo = function (fn) { return function (event) { event.stopPropagation(); setCtxMenu(null); fn(); }; };

			// 大目录窗口化：只有条目数超过阈值才启用（hook 必须无条件调用）
			const listRef = React.useRef(null);
			const virtual = VIRTUAL_MIN_ROWS !== undefined && visibleEntries.length > VIRTUAL_MIN_ROWS;
			const win = useListWindow(visibleEntries.length, listRef, virtual);
			/**
			 * 目录滚动位置记忆：持续记录当前目录的 scrollTop，回到该目录时恢复。
			 * 恢复必须等列表真正有内容（ready）再设，否则会被 clamp 到 0（虚拟化占位还没撑起来）。
			 */
			const restoredFor = React.useRef(null);
			React.useEffect(
				function () {
					const list = listRef.current;
					if (list === null) return undefined;
					const scroller = findScrollParent(list);
					if (scroller === null) return undefined;
					const key = cwd === null ? "/" : cwd;
					const onScroll = function () {
						scrollMemory.set(key, scroller.scrollTop);
					};
					scroller.addEventListener("scroll", onScroll, { passive: true });
					if (browse.status === "ready" && restoredFor.current !== key) {
						restoredFor.current = key;
						const target = scrollMemory.get(key);
						window.requestAnimationFrame(function () {
							scroller.scrollTop = typeof target === "number" && target > 0 ? target : 0;
						});
					}
					return function () {
						scroller.removeEventListener("scroll", onScroll);
					};
				},
				[cwd, browse.status, visibleEntries.length],
			);
			/** 把某个 index 的行滚进视口并聚焦（虚拟化下未渲染的行要先滚动再聚焦）。 */
			const focusRowAt = function (index) {
				const list = listRef.current;
				if (list === null) return;
				const scroller = findScrollParent(list);
				const listRect = list.getBoundingClientRect();
				const scRect = scroller === null ? { top: 0, bottom: window.innerHeight } : scroller.getBoundingClientRect();
				const top = index * ROW_BLOCK;
				const self = scroller === list;
				const viewTop = scroller === null ? -listRect.top : self ? list.scrollTop : scRect.top - listRect.top;
				const viewBottom = viewTop + (scroller === null ? window.innerHeight : scroller.clientHeight);
				if (top < viewTop || top + 32 > viewBottom) {
					const delta = top + 32 > viewBottom ? top + 32 - viewBottom + 8 : top - viewTop - 8;
					if (scroller === null) window.scrollBy(0, delta);
					else scroller.scrollTop += delta;
				}
				window.requestAnimationFrame(function () {
					const node = list.querySelector('[data-index="' + index + '"]');
					if (node !== null) node.focus();
				});
			};
			const copyPath = function (childPath) {
				return run(
					'copy:' + childPath,
					() =>
						typeof navigator !== "undefined" && navigator.clipboard
							? navigator.clipboard.writeText(childPath)
							: Promise.reject(new Error(t("row.copyNoClipboard"))),
					{ describe: () => t("browser.copied", { path: childPath }) },
				);
			};
			const slice = virtual ? visibleEntries.slice(win.start, win.end) : visibleEntries;
			const rows = slice.map(function (entry, offset) {
				const index = (virtual ? win.start : 0) + offset;
				const childPath = cwd === null ? entry.name : joinWslPath(cwd, entry.name);
				const isDir = entry.kind === "dir";
				const isCurrent = isDir && cwd !== null && normalizeWslPath(childPath) === cwd;
				const focused = focusIndex === index;
				return React.createElement(
					"div",
					{
						key: 'entry:' + entry.name,
						className:
							"dsh-rw-row" +
							(isDir ? " dsh-rw-row--dir" : "") +
							(isCurrent ? " dsh-rw-row--current dsh-rw-current" : "") +
							(focused ? " dsh-rw-row--focus" : "") +
							(selected === index ? " dsh-rw-row--selected" : ""),
						tabIndex: focused ? 0 : -1,
						role: "listitem",
						"aria-label": t(isDir ? "browser.rowAriaDir" : "browser.rowAriaFile", { name: entry.name }),
						"aria-current": isCurrent ? "true" : undefined,
						"aria-setsize": visibleEntries.length,
						"aria-posinset": index + 1,
						"data-index": index,
						"data-path": childPath,
						onFocus: function () { if (focusIndex !== index) setFocusIndex(index); setSelected(index); },
						onClick: function (event) {
								if (event.defaultPrevented) return;
								setSelected(index);
								if (typeof setFocusIndex === "function") setFocusIndex(index);
							},
							onDoubleClick: function (event) {
								if (event.defaultPrevented) return;
								event.preventDefault();
								setSelected(-1);
								if (isDir) { jumpTo(childPath); return; }
								if (typeof api.openExternal === "function") run("open:" + childPath, function () { return api.openExternal({ path: childPath, kind: "file", app: "vscode" }); }, { describe: function () { return t("row.opened", { path: childPath }); } });
							},
							onContextMenu: function (event) { openCtx(event, index, childPath, isDir); },
						onKeyDown: function (event) {
							onListKey(event, index);
						},
						onMouseEnter: isDir ? function () { prefetchDir(childPath); } : undefined,
						onMouseLeave: isDir ? cancelPrefetch : undefined,
					},
					icon(isDir ? "folder" : "file"),
					React.createElement("span", { className: "dsh-rw-rowname", title: childPath, dir: "ltr" }, entry.name),
					React.createElement(
						"span",
						{ className: "dsh-rw-rowmeta", "aria-hidden": "true" },
						React.createElement("span", { className: "dsh-rw-rowsize" }, isDir ? "" : humanSize(entry.size)),
						React.createElement("span", { className: "dsh-rw-rowtime" }, isDir ? "" : humanMtime(entry.mtimeMs)),
					),
					entry.hidden === true ? React.createElement("span", { className: "dsh-rw-badge" }, t("browser.hiddenBadge")) : null,
					React.createElement(
						"span",
						{ className: "dsh-rw-rowacts" },
						isDir
							? React.createElement(
									"button",
									{
										type: "button",
										className: "dsh-rw-link",
										"aria-label": t("browser.enterDir", { path: childPath }),
										title: t("browser.enterDirTitle", { path: childPath }),
										onClick: function (event) {
											// 行本身点击即进入 ⇒ 按钮必须阻止冒泡，否则会导航两次
											event.stopPropagation();
											jumpTo(childPath);
										},
									},
									t("browser.enter"),
								)
							: null,
						React.createElement(
							"button",
							{
								type: "button",
								className: "dsh-rw-link",
								"aria-label": t("row.openAria", { path: childPath }),
								title: t("row.openTitle", { path: childPath }),
								onClick: function (event) {
									event.stopPropagation();
									if (typeof api.openExternal !== "function") return;
									run(
										"open:" + childPath,
										() => api.openExternal({ path: childPath, kind: isDir ? "directory" : "file", app: "vscode" }),
										{ describe: () => t("row.opened", { path: childPath }) },
									);
								},
							},
							t("row.open"),
						),
						React.createElement(
							"button",
							{
								type: "button",
								className: "dsh-rw-link",
								"aria-label": t("browser.copyPath"),
								title: t("browser.copyPath"),
								onClick: function (event) {
									event.stopPropagation();
									copyPath(childPath);
								},
							},
							t("row.copy"),
						),
					),
				);
			});
			/**
			 * 键盘：容器与行共用一套语义。
			 * @param event - keydown。
			 * @param explicitIndex - 行上触发时传该行 index；容器触发时省略（用 focusIndex）。
			 */
			const onListKey = function (event: any, explicitIndex?: any) {
				const count = visibleEntries.length;
				if (count === 0) {
					if (event.key === "/" && searchRef !== null && searchRef.current !== null) {
						event.preventDefault();
						searchRef.current.focus();
					}
					return;
				}
				const current = typeof explicitIndex === "number" ? explicitIndex : focusIndex;
				const page = 8;
				const go = function (next) {
					const clamped = Math.min(count - 1, Math.max(0, next));
					event.preventDefault();
					setFocusIndex(clamped);
					focusRowAt(clamped);
				};
				if (event.key === "ArrowDown") return go(current < 0 ? 0 : current + 1);
				if (event.key === "ArrowUp") return go(current < 0 ? count - 1 : current - 1);
				if (event.key === "Home") return go(0);
				if (event.key === "End") return go(count - 1);
				if (event.key === "PageDown") return go((current < 0 ? 0 : current) + page);
				if (event.key === "PageUp") return go((current < 0 ? 0 : current) - page);
				if (event.key === "Enter") {
					const targetIndex = current < 0 ? 0 : current;
					const entry = visibleEntries[targetIndex];
					if (entry === undefined) return;
					event.preventDefault();
					if (entry.kind === "dir") { setSelected(-1); jumpTo(joinWslPath(cwd, entry.name)); }
					else { const fp = joinWslPath(cwd, entry.name); if (typeof api.openExternal === "function") run("open:" + fp, function () { return api.openExternal({ path: fp, kind: "file", app: "vscode" }); }, { describe: function () { return t("row.opened", { path: fp }); } }); }
					return;
				}
				if (event.key === "Backspace" && cwd !== null && cwd !== "/") {
					event.preventDefault();
					jumpTo(cwd.replace(/\/[^/]+$/, "") || "/");
					return;
				}
				if (event.key === "/") {
					event.preventDefault();
					if (searchRef !== null && searchRef.current !== null) searchRef.current.focus();
					return;
				}
				if (event.key === "Escape" && searching === true) {
					event.preventDefault();
					clearSearch();
				}
			};
			const buildCtxMenu = function () {
				if (ctxMenu === null) return null;
				const c = ctxMenu;
				const items = [
					{ key: "open", label: c.isDir ? t("menu.open") : t("row.open"), on: function () { if (c.isDir) jumpTo(c.childPath); else copyPath(c.childPath); } },
					{ key: "vscode", label: t("menu.openInEditor"), on: function () { if (typeof api.openExternal === "function") run("open:" + c.childPath, function () { return api.openExternal({ path: c.childPath, kind: c.isDir ? "directory" : "file", app: "vscode" }); }, { describe: function () { return t("row.opened", { path: c.childPath }); } }); } },
					{ key: "copy", label: t("menu.copyPath"), on: function () { copyPath(c.childPath); } },
					{ key: "refresh", label: t("menu.refresh"), on: function () { if (cwd !== null) listPath(cwd, { force: true }); } },
				];
				const vw = typeof window !== "undefined" ? window.innerWidth : 9999;
				const vh = typeof window !== "undefined" ? window.innerHeight : 9999;
				const left = Math.min(c.x, vw - 210);
				const top = Math.min(c.y, vh - 170);
				return React.createElement("div", { className: "dsh-rw-ctxmenu", role: "menu", "aria-label": t("menu.title"), style: { left: left + "px", top: top + "px" }, onContextMenu: function (e) { e.preventDefault(); } },
					items.map(function (it) { return React.createElement("button", { key: it.key, type: "button", role: "menuitem", className: "dsh-rw-ctxitem", onClick: ctxDo(it.on) }, it.label); }),
				);
			};
			const homePath = homePathOf(props.target, cwd);
			let content;
			if (browse.status === "loading" && browse.entries.length === 0) {
				const skeletonWidths = [120, 90, 160, 110, 140];
				content = React.createElement(
					"div",
					{ className: "dsh-rw-skeleton", role: "status", "aria-label": t("browser.loadingAria") },
					skeletonWidths.map((width, i) =>
						React.createElement(
							"div",
							{ key: 'sk:' + i, className: "dsh-rw-skeleton-row", "aria-hidden": "true" },
							React.createElement("span", { className: "dsh-rw-skeleton-icon" }),
							React.createElement("span", { className: "dsh-rw-skeleton-bar", style: { width } }),
						),
					),
					React.createElement("span", { className: "dsh-rw-hint" }, t("browser.listing", { path: cwd === null ? "" : cwd })),
				);
			} else if (browse.status === "error") {
				// 守护未运行 ⇒ 错误块里直接给「启动守护」：用户看到报错的这一处就是修复入口，
				// 点完 ensure 成功再自动重试列目录 —— 不必让用户去别处找按钮，或跑去执行 wsl_daemon 工具。
				// 判据优先 host 的 `detail.reason==='daemon-down'`，旧宿主则按"已知守护未运行 + 非 /mnt"兜底。
				const daemonDown = typeof api.isDaemonDownError === "function" && api.isDaemonDownError(browse.error, {
					daemonDown: daemonKnown === true && !(daemon !== null && daemon !== undefined && daemon.running === true),
					path: cwd === null ? "" : cwd,
				});
				const starting = action !== null && action !== undefined && action.busy === "daemon:ensure";
				const startDaemon = function () {
					// 必须带上面板当前选中的发行版：面板切过目标时，api 的读请求走 setDistro 的那个，
					// 这里若不带 distro 就只启"配置默认发行版"的守护 —— 启动成功了、重试列目录仍然失败（假成功）。
					const wantDistro = typeof activeDistro === "string" && activeDistro.length > 0 ? { distro: activeDistro } : undefined;
					const pendingRun = runDaemon("ensure", undefined, wantDistro);
					if (pendingRun !== null && pendingRun !== undefined && typeof pendingRun.then === "function") {
						pendingRun.then(function (result) {
							// 只有真的成功才重试列目录；失败时主句由动作结果条（failStart）给出，这里不抢话。
							if (result !== null && result !== undefined && result.ok !== false && cwd !== null) listPath(cwd, { force: true });
						});
					}
				};
				content = React.createElement(
					"div",
					{ className: "dsh-rw-error", role: "alert" },
					React.createElement("div", { className: "dsh-rw-error-title" }, icon("error"), t("browser.listError", { path: cwd === null ? "?" : cwd })),
					daemonDown ? React.createElement("div", { className: "dsh-rw-error-body" }, starting === true ? t("browser.daemonStartingHint") : t("browser.daemonDownHint")) : null,
					React.createElement(
						"details",
						{ className: "dsh-rw-note-details" },
						React.createElement("summary", null, t("note.detailSummary")),
						React.createElement("pre", { className: "dsh-rw-note-detail" }, errorText(browse.error)),
					),
					React.createElement(
						"div",
						{ className: "dsh-rw-error-actions" },
						daemonDown
							? React.createElement(
									"button",
									{ type: "button", className: "dsh-rw-btn dsh-rw-btn--primary", disabled: starting === true, onClick: startDaemon, "aria-label": t("browser.startDaemonAria"), title: t("browser.startDaemonAria") },
									starting === true ? t("status.startBusy") : t("status.start"),
								)
							: null,
						React.createElement(
							"button",
							{ type: "button", className: "dsh-rw-btn", onClick: () => cwd !== null && listPath(cwd, { force: true }), "aria-label": t("browser.listRetry"), title: t("browser.listRetry") },
							t("error.retry"),
						),
					),
				);
			} else if (browse.status === "ready" && rows.length === 0) {
				content =
					searching === true
						? React.createElement(
								"div",
								{ className: "dsh-rw-empty" },
								React.createElement("div", { className: "dsh-rw-hint" }, t("browser.searchNoMatch", { query: String(search).trim() })),
								React.createElement(
									"button",
									{ type: "button", className: "dsh-rw-btn", onClick: () => { clearSearch(); if (searchRef !== null && searchRef.current !== null) searchRef.current.focus(); }, "aria-label": t("browser.searchClear"), title: t("browser.searchClear") },
									t("browser.searchClear"),
								),
							)
						: React.createElement(
								"div",
								{ className: "dsh-rw-empty" },
								React.createElement(
									"div",
									{ className: "dsh-rw-hint" },
									showHidden ? t("browser.emptyAll") : t("browser.emptyVisible", { hidden: hiddenCount > 0 ? t("browser.emptyHiddenHint", { count: hiddenCount }) : "" }),
								),
								React.createElement("div", { className: "dsh-rw-hint" }, t("empty.nextStep")),
								React.createElement(
									"button",
									{ type: "button", className: "dsh-rw-btn", onClick: () => jumpTo(homePath), "aria-label": t("empty.home"), title: t("empty.home") },
									icon("home"),
									t("empty.home"),
								),
							);
			} else {
				content = React.createElement(
					React.Fragment,
					null,
					virtual ? React.createElement("div", { className: "dsh-rw-vpad", style: { height: win.padTop }, "aria-hidden": "true" }) : null,
					rows,
					virtual ? React.createElement("div", { className: "dsh-rw-vpad", style: { height: win.padBottom }, "aria-hidden": "true" }) : null,
				);
			}
			return React.createElement(
				"div",
				{
					ref: listRef,
					className: "dsh-rw-entries",
					role: "list",
					tabIndex: 0,
					onKeyDown: function (event) {
						onListKey(event);
					},
					"aria-label": t("browser.entriesAria", { path: cwd === null ? "" : cwd }),
					"aria-busy": browse.status === "loading" ? "true" : undefined,
				},
				content,
				ctxMenu === null ? null : buildCtxMenu(),
			);
		}
		/**
		 * 作为**真正的组件**挂载（不是父组件里直接调用）：
		 * 列表内部有 useState/useEffect；若在 renderBrowser 的条件分支里直接调用，
		 * 首帧（快照未到）不调用、后续帧调用 ⇒ hooks 数量变化 ⇒ React error 310。
		 */
		function Entries(props) {
			return renderEntries(props);
		}
		export { Entries };
		export { renderEntries };
