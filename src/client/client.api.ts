

		/** host 半 explorer 路由。改这里就是改全客户端唯一的网络出口。 */
		const EXPLORER_ROUTE = "/remote-wsl/api";

		/** 单次调用超时：路由被挂住/网关卡住时，UI 必须在可预期时间内进"读失败"态。 */
		const REQUEST_TIMEOUT_MS = 9000;

		/**
		 * `explorer.daemon` 的**独立预算**：守护启动不是"读一下"。
		 *
		 * host 侧 `ensure` 的耗时结构（`src/daemon-lifecycle.ts`）：等启动锁最多
		 * `daemonLockWaitMs=45000` + 启动并轮询握手最多 `daemonStartTimeoutMs=20000`，冷启动还要
		 * 先把发行版/运行时拉起来。实测（2026-11-21，本机 debian-u8-1）：冷启动 22s（13:50:50 发起 →
		 * 13:51:06 守护 listening，pid 289126），热启动 2s（stop 后 ensure，pid 289985）。
		 *
		 * 为什么必须单独给：9s 的读超时会把**成功但慢**的启动判成失败 —— 面板弹
		 * 「远端守护没有启动起来」，而 20s 后守护其实已经在了（用户视角就是"插件启动不了守护"）。
		 * 读动作仍保持 9s：它们不该等这么久，超时就该快速失败。
		 */
		const DAEMON_TIMEOUT_MS = 120000;

		/**
		 * `explorer.redetect` 的**独立预算**：它同步重探目标（`wsl -l -v` 8s + `$HOME` 10s = 最坏 18s），
		 * 远超读动作的 9s。用读超时会把重探判成"超时失败"⇒ 面板自愈永远失败。给 30s 覆盖最坏情形 + 余量。
		 */
		const REDETECT_TIMEOUT_MS = 30000;
		/** `explorer.listHostDir`：宿主最多等 WSL 启动/扫描 20s；客户端留 5s 余量，不能先用 9s 读超时把慢 WSL 判死。 */
		const LIST_HOST_DIR_TIMEOUT_MS = 25000;

		/** 方法名 → 请求预算（缺省 `REQUEST_TIMEOUT_MS`）。新增长耗时动作时在这里点名，不要动全局值。 */
		const TIMEOUT_BY_METHOD = Object.freeze({
			"explorer.daemon": DAEMON_TIMEOUT_MS,
			"explorer.redetect": REDETECT_TIMEOUT_MS,
			"explorer.listHostDir": LIST_HOST_DIR_TIMEOUT_MS,
		});

		/** 取某方法的请求预算（导出以便单测锁死"daemon ≠ 读动作"这条约束）。 */
		function timeoutForMethod(method) {
			const budget = TIMEOUT_BY_METHOD[method];
			return typeof budget === "number" && budget > 0 ? budget : REQUEST_TIMEOUT_MS;
		}

		/**
		 * 契约里的方法名（逐字）。
		 * ⚠ **这里不是权威**：权威是 host 的 `src/explorer.ts` → `EXPLORER_METHODS`（T4，2026-10-13）。
		 * 手写 bundle 有**零构建**约束（不能 import host、不能跑生成器），所以这里只能保留一份
		 * **字面量投影**；一致性由两道机械门禁保证，不靠人记：
		 *   · `spike/verify/explorer-20261012/arch-t2/tools/check-docs-methods.mjs`（跨任务门禁，断言 client ≡ host）
		 *   · `spike/verify/explorer-20261012/arch-t4/tools/check-explorer-methods.ts`（`--check` 比对 / `--print` 再生成）
		 * 顺序与 host 相同；**改 host 必须同步这里**，否则两道门禁一起红。
		 */
		const METHODS = Object.freeze({
			snapshot: "explorer.snapshot",
			openSession: "explorer.openSession",
			daemon: "explorer.daemon",
			fixPin: "explorer.fixPin",
			listDir: "explorer.listDir",
			listHostDir: "explorer.listHostDir",
			addWorkspace: "explorer.addWorkspace",
			newSession: "explorer.newSession",
			openExternal: "explorer.openExternal",
			diagnose: "explorer.diagnose",
			redetect: "explorer.redetect",
		});

		/** 上表的**投影视图**（唯一用途：让自检/探针脚本按同一来源比对 host 的 `EXPLORER_METHODS`）。 */
		const METHOD_NAMES = Object.freeze(Object.values(METHODS));

		/** daemon 动作白名单。UI 侧不存在 `stop all=true` 这类会连带他人的动作。 */
		const DAEMON_ACTIONS = Object.freeze(["ensure", "stop", "restart"]);

		/**
		 * 故意不存在的方法名：host 对未知方法回 400 + `{ methods }`（src/explorer.ts:530），
		 * 于是它能当"路由是否活着 + 方法清单"的探针用（GET 在浏览器里走不通，见 request()）。
		 */
		const EXPLORER_METHODS_PROBE = "explorer.__probe__";

		/**
		 * 一次 explorer 调用的失败。`kind` 区分「传输没到」「超时」「调用方取消」「host 说不行」
		 * 「协议不成形」，面板据此决定文案与是否重试。
		 */
		class ExplorerApiError extends Error {
			kind: any;
			detail: any;
			constructor(message: any, kind: any = null, detail: any = null) {
				super(message);
				this.name = "ExplorerApiError";
				this.kind = kind;
				this.detail = detail;
			}
		}

		function describe(error) {
			if (error instanceof Error) return error.message;
			return String(error);
		}

		/** 解析响应体：优先 JSON；不是 JSON 就保留原文，便于错误态直接读给人看。 */
		async function readBody(response) {
			const text = await response.text();
			if (!text.length) return { json: null, text: "" };
			try {
				return { json: JSON.parse(text), text };
			} catch {
				return { json: null, text };
			}
		}

		/**
		 * A4：文案走注入的 `t`（由 client.i18n.js 造）。缺省时回落中文原句 ——
		 * 这样 api.js 被脚本/探针直接 require 时行为不变（不把键名当文案）。
		 */
		const FALLBACK_TEXT = {
			"api.timeout": (p) => `explorer 请求超时：${p.ms}ms 内 ${p.route} 没有响应（路由被挂住，或网关卡住）。`,
			"api.aborted": (p) => `${p.route} 的调用已被取消（面板卸载或已有更新的读取）。`,
			"api.abortedBeforeStart": (p) => `${p.route} 的调用在发起前已被取消。`,
			"api.transport": (p) => `无法连接 host 侧 explorer 路由 ${p.route}：${p.detail}`,
			"api.protocol": (p) => `${p.route} 返回了非 JSON 响应（HTTP ${p.status}）：${p.text}`,
			"api.hostFailed": (p) => `explorer 调用失败（HTTP ${p.status}）`,
			"api.argument": (p) => `explorer 调用缺少必填字段 ${p.field}`,
			"api.daemonAction": (p) => `explorer.daemon 不接受动作 ${p.action}（只允许 ${p.allowed}）`,
		};
		const fallbackTranslate = (key, params) => (FALLBACK_TEXT[key] ? FALLBACK_TEXT[key](params || {}) : key);

		/**
		 * 文本里的 **URL 凭据脱敏**（F-37，安全级）：`?token=` / `&access_token=` 的值换成 `***`，
		 * 保留 host:port 与其余参数。
		 *
		 * 为什么 client 侧还要做一遍：host 的 `snapshot.webHosts[].url` 已经脱敏（第一道），
		 * 但面板"复制诊断"复制的是**整份 JSON**，任何未来新增的 URL 字段/历史缓存/其它来源都可能
		 * 再带出凭据 ⇒ 在**渲染与复制这两个出口**统一过一遍，避免"又有人加了字段就漏"。
		 * 纯函数（不碰 DOM/网络），可在脚本里直接断言。
		 *
		 * @param text 任意文本（JSON 串/URL）
		 * @returns 脱敏后的文本（非字符串输入先 String()，null/undefined ⇒ 空串）
		 */
		function redactSecrets(text) {
			if (text === null || text === undefined) return "";
			return String(text).replace(/([?&][A-Za-z0-9_-]*token=)[^&#\s"']*/gi, "$1***");
		}

		/**
		 * 列目录失败是不是「WSL 守护未运行」——决定错误块里要不要露出「启动守护」按钮。
		 *
		 * 判据（按权威度降序）：
		 *  1. host 结构化原因 `detail.reason === 'daemon-down'`（新宿主的唯一权威判据）；
		 *  2. **旧宿主没有 reason** ⇒ 只在"面板已知守护未运行 且 路径不在 /mnt"时兜底：
		 *     `/mnt/*` 走 Windows 原生盘直读，本来就不需要守护，那里失败给「启动守护」是错误建议。
		 *
		 * 为什么不匹配中文句子（"守护未运行"）：`explorerError` 的 `reason` 注释已写明 —— 句子会随
		 * 文案改而漂移，客户端一旦靠句子判断就会静默失效。
		 *
		 * @param error - `ExplorerApiError`（`detail` 是 host 的 `{code,message,detail,reason}` 原体）
		 * @param opts - 兜底信息 `{ daemonDown: boolean, path: string }`
		 */
		function isDaemonDownError(error, opts) {
			const reason = hostReason(error);
			if (reason !== null) return reason === "daemon-down";
			// 兜底只对"host 真的回了话"的失败生效：传输失败/超时/取消时连 host 都没读到，
			// 这种时候给「启动守护」是把责任推错地方（启动也会同样连不上）。
			const kind = error && typeof error.kind === "string" ? error.kind : "host";
			const hostAnswered = kind === "host" || kind === "unknown-method";
			const path = opts && typeof opts.path === "string" ? opts.path : "";
			if (opts && opts.daemonDown === true && hostAnswered && path.length > 0) return !/^\/mnt(\/|$)/.test(path);
			return false;
		}

		/**
		 * snapshot 失败是否「**目标未解析**」（需要重探目标才能恢复）。
		 *
		 * 与 `isDaemonDownError` 同口径：**只认 host 的机器可读 `reason`**（`no-distro` / `no-wsl-home`），
		 * 不匹配中文句子（文案一改就失效）。超时/传输错误的 `detail` 是 Error 对象、无 `reason` ⇒ 返回 false，
		 * 因此不会把网络失败误判成"该重探目标"而反复触发。
		 * 面板的自动重探与「重新探测目标」按钮共用这一处判定（与 host `resolveDistro` 的 failArg 同源）。
		 *
		 * @param error - `ExplorerApiError`（`detail` 是 host 的 `{code,error,detail,reason}` 原体）
		 */
		function isTargetResolutionError(error) {
			const reason = hostReason(error);
			return reason === "no-distro" || reason === "no-wsl-home";
		}

		/** 从 ExplorerApiError 取 host 机器可读 `reason`（`detail.reason`）；无则 null。isDaemonDownError / isTargetResolutionError 共用。 */
		function hostReason(error) {
			const detail = error && typeof error === "object" ? error.detail : null;
			return detail && typeof detail === "object" && typeof detail.reason === "string" ? detail.reason : null;
		}

		/**
		 * 面板「自动启动守护」的纯判定（可单测）：是否应**自动 ensure 一次**。
		 * 仅**已知未运行**（`daemon.running === false`）才拉；未知/缺字段、扫描未核实、已有动作在跑、本段已试过、用户已停止 —— 都不拉。
		 * @param input `{ daemon, actionBusy, busy, attempted, userStopped }`
		 */
		function shouldAutoStartDaemon(input) {
			const d = input && input.daemon;
			if (!d || typeof d !== "object") return false;
			if (d.running !== false) return false;
			if (input.actionBusy === true) return false;
			if (input.busy === true || input.attempted === true) return false;
			if (input.userStopped === true) return false;
			if (d.orphansVerified === false) return false;
			const scan = d.scan;
			if (scan && typeof scan === "object" && scan.ok === false) return false;
			return true;
		}

		/**
		 * 发一次请求并归一化结果。
		 *
		 * 只用 POST：面板与 host 的契约是"POST 调用 + GET 只做方法发现"，换通道要同时改方法表、
		 * 参数体与两侧门禁，收益为零。2026-10-21 更正旧理由（原文断言"webServer 闸门要求请求带
		 * Origin，同源 GET 不带 Origin ⇒ 403"）：host 闸门现在与官方 `dsh-client-connection` 的
		 * `admit()` 同策略 —— `Origin` 缺失时放行（DSH Desktop 的 `dsh-app://app` 转发会剥掉
		 * Origin），只拒绝 `cross-site` 与非同源 Origin；GET 因此也可用了，但面板仍走 POST。
		 * 实测（2026-10-12，3091 实例；闸门修正见 docs/remote-explorer-design.md §4(a)）：
		 *   GET  无 Origin → 旧实现 403；2026-10-21 起放行（只回方法清单，零副作用）
		 *   POST 带 Origin → 200 {"ok":true,"result":{…}}
		 * @param method - 契约方法名。
		 * @param args - 命名参数对象（host 侧按名字取）。
		 * @param options - 可选 `{ signal }`：调用方生命周期（面板卸载/被新读取取代时 abort）。
		 */
		async function request(method, args, options, translate, budgetMs) {
			const tr = typeof translate === "function" ? translate : fallbackTranslate;
			const budget = typeof budgetMs === "number" && budgetMs > 0 ? budgetMs : REQUEST_TIMEOUT_MS;
			const external = options && options.signal ? options.signal : undefined;
			if (external !== undefined && external.aborted) {
				throw new ExplorerApiError(tr("api.abortedBeforeStart", { route: EXPLORER_ROUTE }), "aborted");
			}
			const hasAbort = typeof AbortController === "function";
			const controller = hasAbort ? new AbortController() : null;
			let timedOut = false;
			let timer = null;
			const onExternalAbort = () => {
				if (controller !== null && !controller.signal.aborted) controller.abort();
			};
			if (controller !== null) {
				// 超时：到点即 abort，UI 进"读失败（超时）"，不会永久 loading。
				timer = setTimeout(() => {
					timedOut = true;
					if (!controller.signal.aborted) controller.abort();
				}, budget);
				if (external !== undefined && typeof external.addEventListener === "function") {
					external.addEventListener("abort", onExternalAbort, { once: true });
				}
			}
			const init: any = {
				method: "POST",
				headers: { "content-type": "application/json", accept: "application/json" },
				body: JSON.stringify({ method, args: args === undefined ? {} : args }),
			};
			if (controller !== null) init.signal = controller.signal;
			let response;
			try {
				response = await fetch(EXPLORER_ROUTE, init);
			} catch (error) {
				if (timedOut) {
					throw new ExplorerApiError(
						tr("api.timeout", { ms: budget, route: EXPLORER_ROUTE }),
						"timeout",
						error,
					);
				}
				if (controller !== null && controller.signal.aborted) {
					throw new ExplorerApiError(tr("api.aborted", { route: EXPLORER_ROUTE }), "aborted", error);
				}
				throw new ExplorerApiError(tr("api.transport", { route: EXPLORER_ROUTE, detail: describe(error) }), "transport", error);
			} finally {
				if (timer !== null) clearTimeout(timer);
				if (external !== undefined && typeof external.removeEventListener === "function") {
					external.removeEventListener("abort", onExternalAbort);
				}
			}
			const { json, text } = await readBody(response);
			if (json === null) {
				throw new ExplorerApiError(tr("api.protocol", { route: EXPLORER_ROUTE, status: response.status, text: text.slice(0, 400) }), "protocol", {
					status: response.status,
					text,
				});
			}
			if (json.ok !== true) {
				const message = typeof json.error === "string" && json.error.length ? json.error : tr("api.hostFailed", { status: response.status });
				// host 半对未知方法是 **400**（src/explorer.ts:530，不是 404），404 留给"路由没注册"。
				const kind = Array.isArray(json.methods) ? "unknown-method" : response.status === 404 ? "route-missing" : "host";
				throw new ExplorerApiError(message, kind, json);
			}
			if (!("result" in json)) {
				// 防御：契约里每次成功调用都带 result；缺了就原样交回调用方判。
				return json;
			}
			return json.result;
		}

		/** 断言必填字段，避免把 undefined 当成合法输入发给 host。 */
		function requireString(value, field, translate) {
			if (typeof value !== "string" || value.length === 0) {
				throw new ExplorerApiError((typeof translate === "function" ? translate : fallbackTranslate)("api.argument", { field }), "argument");
			}
			return value;
		}

		/**
		 * 建一个 api 句柄。面板永远只说 api.snapshot()/api.openSession(...)，不自己拼 URL/JSON。
		 * 每个方法都接受可选的 `{ signal }`（面板的生命周期/取代信号）。
		 * @returns 冻结的 api 对象（含 route 与 methods，便于错误态把它显示出来）。
		 */
		function createExplorerApi(i18n) {
			const t = i18n && typeof i18n.t === "function" ? i18n.t : fallbackTranslate;
			/**
			 * 面板当前选中的目标发行版（null = 用 host 配置里的缺省）。
			 * 面板切换时调 setDistro() 写入；每次调用自动带上，五个方法都不必各自拼参数。
			 * 语义：只影响本面板的请求，不写 host 配置（host 侧对每个请求各自校验名字）。
			 */
			let distro = null;
			/** 统一入口：把本包的 t、当前目标发行版与**按方法定的请求预算**透给 request。 */
			const call = (method, args, options) => {
				const base = args && typeof args === "object" ? args : {};
				const merged = distro === null ? base : Object.assign({}, base, { distro });
				return request(method, merged, options, t, timeoutForMethod(method));
			};
			const api = {
				route: EXPLORER_ROUTE,
				methods: METHODS,
				daemonActions: DAEMON_ACTIONS,
				timeoutMs: REQUEST_TIMEOUT_MS,
				/** 守护动作的独立预算（见 `DAEMON_TIMEOUT_MS`）；面板据此显示"启动中"而不是 9s 误判失败。 */
				daemonTimeoutMs: DAEMON_TIMEOUT_MS,
				timeoutForMethod,
				/** 列目录失败是否"守护未运行"（决定错误块里要不要给「启动守护」）。 */
				isDaemonDownError,
				/** snapshot 失败是否"目标未解析"（决定是否自动重探 / 显示「重新探测目标」）。 */
				isTargetResolutionError,
				/** 面板「自动启动守护」纯判定（含 scan/动作/用户停止等守卫）。 */
				shouldAutoStartDaemon,
				/** 诊断/剪贴板出口的凭据脱敏（F-37）：面板渲染 `<pre>` 与"复制诊断"都用同一个实现。 */
				redactSecrets,

				/** 设置/清除目标发行版（null/空串 = 回到 host 配置缺省）。 */
				setDistro(name) {
					distro = typeof name === "string" && name.length > 0 ? name : null;
				},
				getDistro() {
					return distro;
				},

				/** POST 探测：host 注册了路由就会以 `{ok:false, methods:[…]}` 回 400，读回方法清单。 */
				methodCatalogue(options) {
					return call(EXPLORER_METHODS_PROBE, {}, options).then(
						() => METHODS,
						(error) => {
							const detail = error && error.detail;
							const list = detail && Array.isArray(detail.methods) ? detail.methods : null;
							if (list !== null) return list;
							throw error;
						},
					);
				},

				/** → { distros, target, daemon, drift, workspaces, webHosts } */
				snapshot(options, extras) {
					const args = extras && extras.refresh === true ? { refresh: true } : {};
					return call(METHODS.snapshot, args, options);
				},

				/**
				 * A1：把一个 WSL 目录**登记为工作区**（host 半由 host-explorer 实现，契约见 task-23）。
				 * `{path, title?}` → `{ok,id,title,uncPath,alreadyExisted}`；失败走 host 的机器可读
				 * code（`E_ARG`/`E_NOTFOUND`/`E_UNAVAILABLE`）。
				 * 语义提醒：工作区路径是 **UNC ⇒ 文件工具经 9P**，与 `openSession` 的"远端会话"是两条路。
				 */
				/**
				 * 在 WSL 目录建一个标准 DSH 会话并选中 WSL 执行主机；返回
				 * `{ ok, sessionId, cwd, hostRequested, hostApplied, host, hostDisplayName, hostCwd }`。
			 * `hostApplied === true` 是宿主调官方 `execHostPolicy.setAllowedHosts` + `setCurrentHost` 成功的**事实**字段；
			 * 没有 `execHostPolicy` / 主机未注册 / setCurrentHost 失败时宿主直接报错，不返回成功。
				 * 与 openSession 的区别：openSession 只碰 WSL 侧守护，不产生 DSH 会话。
				 *
				 * `workspaceId` 可选：已用 `addWorkspace` 登记过该目录时传它 ⇒ host `create({workspaceId})`
				 * 把会话挂进该工作区（`create` 只收 `workspaceId` 或 `cwd` 之一）。
				 */
				newSession(input: any, options: any) {
					const path = requireString(input && input.path, "path", t);
					const args: any = { path };
					if (input && typeof input.workspaceId === "string" && input.workspaceId.length > 0) args.workspaceId = input.workspaceId;
					return call(METHODS.newSession, args, options);
				},
				addWorkspace(input: any, options: any) {
					const path = requireString(input && input.path, "path", t);
					const args: any = { path };
					if (input && typeof input.title === "string" && input.title.length) args.title = input.title;
					return call(METHODS.addWorkspace, args, options);
				},

				/**
				 * 附到 (distro,path) 的会话。P0 语义：**不预热**——已物化就复用，
				 * 否则 `sessionId: null` + note，界面必须如实显示（不许假装开好了）。
				 */
				openSession(input, options) {
					// ★ F-39：`distro` 这条必填校验**漏传 t** ⇒ 英文界面会弹出中文 fallback 文案
					// （FALLBACK_TEXT 是"没有 i18n 时"的兜底，不该在这条路径生效）。
					const distro = requireString(input && input.distro, "distro", t);
					const path = requireString(input && input.path, "path", t);
					return call(METHODS.openSession, { distro, path }, options);
				},

				/** 守护动作。slot 只在明确给出时透传；**没有** all/bulk 语义。 */
				daemon(input: any, options: any) {
					const action = input && input.action;
					if (DAEMON_ACTIONS.indexOf(action) < 0) {
						// ★ F-39：这句原本是硬编码中文（英文界面照样出中文）。走 i18n，detail 里带原值。
						throw new ExplorerApiError(t("api.daemonAction", { action: JSON.stringify(action), allowed: DAEMON_ACTIONS.join("/") }), "argument");
					}
					const args: any = { action };
					if (input && typeof input.slot === "number") args.slot = input.slot;
					return call(METHODS.daemon, args, options);
				},

				/**
				 * 修 version pin（对齐 `wsl_sync_version` 的 warm+pin；不自动杀守护）。
				 *
				 * T4 决议（2026-10-13）：**host 侧是活表面** —— 它在 `EXPLORER_METHODS` 六方法白名单里、
				 * 有实现（`src/explorer.ts` `fixPin()`）、被 README/设计稿 §4 列出，删它会让
				 * `check-docs-methods.mjs`（host=6）与设计稿方法表一起红 ⇒ **保留，并把用途写清**。
				 * 本包装当前**没有调用者**（面板的 drift 修复入口在 T23/T25 轮被撤下；`rg fixPin client/`
				 * 只剩本文件三处 + `client.i18n.js` 四个 `status.fixPin*` 死键）⇒ 属于"host 活 / client 无门"
				 * 的状态：保留包装是为了面板随时可重新露出，死键清理见 T6（本任务写域不含 panel/i18n）。
				 */
				fixPin(options) {
					return call(METHODS.fixPin, {}, options);
				},

				/**
				 * 列**一层** WSL 目录（A3 目录浏览器）。
				 * 契约（lead 2026-10-12 裁决）：`{ path }` → `{ path, distro, entries:[{name,kind,hidden}] }`；
				 * **一次返回全部条目（含隐藏）**，隐藏文件过滤在 client 侧做（切换即时、不重发请求）。
				 * 只读、零副作用；host 侧不启动发行版。
				 */
				listDir(input, options) {
					const path = requireString(input && input.path, "path", t);
					return call(METHODS.listDir, { path }, options);
				},
				/**
				 * 列一层 WSL 目录（主机工作台目录选择器）：宿主直接在目标 WSL 里用 Node 只读列目录，不依赖常驻守护或 execHosts 服务。
				 * 返回官方 `DirectoryBrowserListing`：`{ path, home, crumbs, entries:[{name,path,hidden}], truncated }`。
				 */
				listHostDir(input, options) {
					const path = requireString(input && input.path, "path", t);
					return call(METHODS.listHostDir, { path }, options);
				},
				/** 在 Windows 侧打开 WSL 文件/目录（VS Code Remote-WSL 或资源管理器）。 */
				openExternal(input: any, options: any) {
					const path = requireString(input && input.path, "path", t);
					const kind = input && input.kind === "file" ? "file" : input && input.kind === "directory" ? "directory" : null;
					if (kind === null) throw new ExplorerApiError(t("api.argument", { field: "kind" }), "argument");
					const args: any = { path, kind };
					if (input && input.app === "explorer") args.app = "explorer";
					return call(METHODS.openExternal, args, options);
				},
				/**
				 * 只读诊断：`{redetect?}` → `{verdict, checks, text, generatedAt, distro, redetect}`。
				 * 探针失败会 200 回来（看 `checks[].status`），**别把 200 当"一切正常"**。
				 */
				diagnose(input: any, options: any) {
					const args: any = {};
					if (input && input.redetect === true) args.redetect = true;
					return call(METHODS.diagnose, args, options);
				},

				/**
				 * 清进程缓存后**重探目标**（distro/wslHome/cwd），原地更新 host live cfg；面板失败自愈用。
				 * 返回 `{ok, problem, notes, previous, current, changed, auto, target}`；探不到目标时 ok:false（不抛）。
				 */
				redetect(options) {
					return call(METHODS.redetect, {}, options);
				},
			};
			return Object.freeze(api);
		}

		export { ExplorerApiError };
		export { EXPLORER_ROUTE };
		export { REQUEST_TIMEOUT_MS };
		export { DAEMON_TIMEOUT_MS };
		export { REDETECT_TIMEOUT_MS };
		export { LIST_HOST_DIR_TIMEOUT_MS };
		export { timeoutForMethod };
		export { isDaemonDownError };
		export { isTargetResolutionError };
		export { shouldAutoStartDaemon };
		export { METHODS as EXPLORER_METHODS };
		export { METHOD_NAMES };
		export { createExplorerApi };
		export { redactSecrets };
