/**
 * 已安装 DSH 的工作区文件拖拽契约门禁。
 *
 * 为什么需要它：内置 `sidebar-files` 没有拖拽钩子，本插件在文档层增强它的文件行；
 * 这依赖 DSH 0.3.0-rc.2 的 DOM 标记、会话输入门面与附件 drop 的 MIME 闭集。DSH 升级后
 * 若这些形状变了，这里必须红，提醒维护者重新核对，而不是让拖拽静默失效或侵占系统文件拖拽。
 *
 * 读取 app.asar 需要 Electron 的 asar-aware fs：普通 Node 运行本脚本时，若有
 * DSH_NODE_EXECUTABLE 就以 ELECTRON_RUN_AS_NODE=1 重新执行自身。
 *
 * 用法：
 *   npm run check:drag-contract            严格：无 DSH 环境退出 2
 *   npm run check:drag-contract:optional   验证链用：无 DSH_NODE_EXECUTABLE 时明确 SKIP（退出 0）
 *   DSH_DRAG_CONTRACT_REQUIRED=1 时 --optional 也不允许 SKIP（退出 2）
 * 退出码：0 全过（或明确 SKIP）；1 有断言失败；2 环境缺失（读不到已安装 DSH）。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const optional = process.argv.includes("--optional") && process.env.DSH_DRAG_CONTRACT_REQUIRED !== "1";

if (process.versions.electron === undefined) {
  const exe = process.env.DSH_NODE_EXECUTABLE;
  if (!exe) {
    if (optional) {
      console.log(
        "SKIP 未检出 DSH_NODE_EXECUTABLE：本机没有可读取的已安装 DSH（app.asar），文件树/投放契约未运行。SKIP 不是通过；设 DSH_DRAG_CONTRACT_REQUIRED=1 可把 SKIP 变红。",
      );
      process.exit(0);
    }
    console.error(
      "ABORT: 本门禁要读取已安装 DSH（app.asar）。请设置 DSH_NODE_EXECUTABLE（DeepSeek Harness.exe）后重跑。",
    );
    process.exit(2);
  }
  const result = spawnSync(exe, [fileURLToPath(import.meta.url)], {
    stdio: "inherit",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  if (result.error) {
    console.error(`ABORT: 无法以 ELECTRON_RUN_AS_NODE 启动 DSH_NODE_EXECUTABLE：${result.error.message}`);
    process.exit(2);
  }
  process.exit(result.status ?? 2);
}

/** 优先 DSH_INSTALL_DIR；未设置时从 DSH_NODE_EXECUTABLE 同级的 resources/app.asar 推导。 */
function locateInstallDir(): string | undefined {
  const declared = process.env.DSH_INSTALL_DIR;
  if (declared && existsSync(join(declared, "package.json"))) return declared;
  const exe = process.env.DSH_NODE_EXECUTABLE;
  if (exe) {
    const derived = join(
      dirname(exe),
      "resources",
      "app.asar",
      "dsh",
      "node_modules",
      "@deepseek-ai",
      "dsh",
    );
    if (existsSync(join(derived, "package.json"))) return derived;
  }
  return undefined;
}

const installDir = locateInstallDir();
if (installDir === undefined) {
  console.error(
    "ABORT: 找不到已安装的 @deepseek-ai/dsh。设置 DSH_INSTALL_DIR，或确保 DSH_NODE_EXECUTABLE 指向 DeepSeek Harness.exe（将从同级 resources/app.asar/dsh 推导）。",
  );
  process.exit(2);
}
const scopeDir = resolve(installDir, "..");
let version = "unknown";
try {
  version = JSON.parse(readFileSync(join(installDir, "package.json"), "utf8")).version;
} catch {
  /* 版本只做说明，不影响契约断言 */
}

interface Check {
  readonly label: string;
  readonly file: string;
  readonly contains?: readonly string[];
  readonly matches?: RegExp;
}

const checks: readonly Check[] = [
  {
    label: "sidebar-files 的 file 行带 data-files-entry / data-files-path（directory 行不算）",
    file: "dsh-client-ui-sidebar-files/src/client/FileTree.tsx",
    matches: /<li className=\{css\.item\} data-files-entry="file" data-files-path=\{entry\.path\}>/,
  },
  {
    label: "file 行结构是 li > div(row) > 主操作 button（插件据此挂临时 draggable）",
    file: "dsh-client-ui-sidebar-files/src/client/FileTree.tsx",
    matches: /<li className=\{css\.item\} data-files-entry="file" data-files-path=\{entry\.path\}>\s*<div className=\{clsx\(css\.row, current && css\.current\)\}>\s*<button type="button" className=\{clsx\(css\.action,/,
  },
  {
    label: "FileNavigator 根节点带 data-files-navigator（限定只增强右侧栏文件树）",
    file: "dsh-client-ui-sidebar-files/src/client/FileNavigator.tsx",
    contains: ["data-files-navigator={paneId}"],
  },
  {
    label: "InputBar 的 composer 卡片带 data-composer-card",
    file: "dsh-client-ui-conversation/src/client/skeleton/InputBar.tsx",
    contains: ["data-composer-card"],
  },
  {
    label: "草稿编辑器带 data-composer-input 与 contentEditable",
    file: "dsh-client-ui-conversation/src/client/input/editor/ComposerContentEditable.tsx",
    contains: ["data-composer-input", "contentEditable"],
  },
  {
    label: "会话输入门面提供 addReferences / canInsertReferences（引用对象插入路径）",
    file: "dsh-client-ui-conversation/src/client/input/facade.ts",
    contains: ["addReferences(references: readonly ReferenceInsert[])", "canInsertReferences()"],
  },
  {
    label: "DSH 官方 Session 拖拽同样走 conversation.input.for + input.addReferences",
    file: "dsh-client-ui-reference/src/client/session-drop.ts",
    contains: ["ctx.conversation.input.for(binding.ctx)", "input.addReferences"],
  },
  {
    label: "附件 drop 的 MIME 闭集只有 Files 与 FILE_DRAG_TOKEN_TYPE（不含插件 MIME）",
    file: "dsh-client-ui-attachment/src/client/drop-events.ts",
    contains: [
      "!dataTransfer.types.includes('Files') && !dataTransfer.types.includes(FILE_DRAG_TOKEN_TYPE)",
    ],
  },
  {
    label: "ui-primitives 导出 DropZone、Toast 与 ReferenceIconRegular（目标/失败提示原语）",
    file: "dsh-client-ui-primitives/src/client/index.ts",
    contains: ["export { DropZone }", "export { Toast }", "ReferenceIconRegular"],
  },
  {
    label: "conversation.input.overlay 仍是 session 作用域 list 槽（隐藏探针登记 composer）",
    file: "dsh-client-ui-conversation/src/client/contract/slots.ts",
    contains: ["'conversation.input.overlay': { kind: 'list'; scope: 'session' }"],
  },
  {
    label: "ui-renderer 的 standard props 仍提供 useDocumentPortal（shell.overlay 的 body portal）",
    file: "dsh-client-ui-renderer/src/client/renderer.ts",
    contains: ["useDocumentPortal: () => Portal"],
  },
];

let failed = 0;
for (const check of checks) {
  const [packageName, ...rest] = check.file.split("/");
  const path = join(scopeDir, packageName ?? "", ...rest);
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${check.label} —— 读不到 ${check.file}`);
    continue;
  }
  const missing = (check.contains ?? []).filter((needle) => !text.includes(needle));
  const patternOk = check.matches === undefined || check.matches.test(text);
  if (missing.length > 0 || !patternOk) {
    failed += 1;
    const detail = [
      ...(missing.length > 0 ? [`缺: ${missing.map((item) => JSON.stringify(item)).join("、")}`] : []),
      ...(patternOk ? [] : ["结构正则不匹配"]),
    ].join("； ");
    console.log(`FAIL ${check.label} —— ${detail}`);
  } else {
    console.log(`PASS ${check.label}`);
  }
}

console.log(`\nDSH 版本 ${version}（本插件开发基线 0.3.0-rc.2）`);
if (failed > 0) {
  console.error(`\n结果：FAIL ｜ ${failed}/${checks.length} 条不满足。请先重新核对 DSH 升级后的文件树/投放契约。`);
  process.exit(1);
}
console.log(`结果：PASS ｜ ${checks.length}/${checks.length} 条契约成立`);
