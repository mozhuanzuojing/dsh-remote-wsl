/**
 * check-preset-parity.ts —— `wsl` preset 与**宿主里真实存在的** standard.patch.yml 的对读门禁。
 *
 * 为什么需要它：`src/preset.ts` 的子插件列表是上游标准 preset 的**静态拷贝**。这种拷贝在两次升级里
 * 都真实漂移过（0.2.2 的 `list-agents` 子路径、0.3.0-alpha.1 的 `applyPatch` 默认值 / `interrupt` /
 * `customSkillDirs` / `tool-cordis` / `tool-document`），而漂移的表现是"WSL 会话里静静少了几个工具"
 * 或"多了一个工具"—— 没有报错，单测也照样绿。所以这里把"与标准一致"写成**可执行的反向断言**：
 *
 *   1. 行集一致：standard 的每一行（除下列声明的替换）在 `wsl` preset 里都必须有，且**顺序一致**
 *      （顺序一致 = 工具目录顺序一致）；`wsl` 也不许多出 plan 外的行。
 *   2. 配置一致：standard 显式写出的每个 config 键，`wsl` 必须写出**相同的值**（这是 applyPatch /
 *      interrupt 那一类漂移的通用捕手）。
 *   3. disabled 一致：布尔值或 `!!js` 表达式逐字相同。
 *
 * 声明的替换（不是漂移）：
 *   · `tool-fs` / `tool-fs-search` 被搬进 `wsl-world` 组：`tool-fs` 行还在（换成 WSL provider），
 *     `tool-fs-search` 换成 `search-wsl`（Windows ripgrep 对 Linux 路径不成立）。
 *   · `tool-bash` / `tool-pwsh` 被搬进 `wsl-world` 组（`tool-pwsh` 直接不挂：WSL 世界里没有 PowerShell）。
 *   · `skill-filesystem.customSkillDirs` 在上游是 `!!js` 表达式，插件在**注册期**解析成真实路径，
 *     值域不同但意图相同 ⇒ 只断言"确实给了目录"。
 *
 * 用法：
 *   node --experimental-strip-types scripts/check-preset-parity.ts [--yml <standard.patch.yml>] [--quiet]
 * 解析顺序：`--yml` → 环境变量 `DSH_PRESET_YML` → 从本仓 resolve `@deepseek-ai/dsh-web-app/presets/standard.patch.yml`。
 * 全都拿不到 ⇒ 明确 SKIP（退出码 0，并打印"未检出 ≠ 通过"），绝不静默当绿。
 * 退出码：0 全过（或 SKIP）；1 有断言失败；2 结构解析失败。
 */
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const argOf = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
};
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const QUIET = argv.includes('--quiet');
/**
 * `DSH_PRESET_YML_REQUIRED=1` ⇒ SKIP 视为失败。
 * 为什么要这个开关：本仓的 `check-syntax` / `check-contract` 是**零依赖**门禁（不需要 `npm install`），
 * 而这个门禁要读装好的 dsh 与 js-yaml ⇒ 干净 clone 上它只能 SKIP。默认 SKIP 可接受（发布流程里显式
 * 指路），但 CI 里"没跑过"绝不能被读成"通过"，所以给一个能把 SKIP 变红的开关。
 */
const SKIP_IS_FAILURE = argv.includes('--required') || process.env.DSH_PRESET_YML_REQUIRED === '1';
/** 环境不满足 ⇒ 明确 SKIP（不是通过）；`DSH_PRESET_YML_REQUIRED=1` 时升级为失败。 */
function skip(message) {
  console.log(`SKIP ${message}`);
  if (SKIP_IS_FAILURE) {
    console.error('FAIL DSH_PRESET_YML_REQUIRED=1 ⇒ 未检出即失败（不允许把"没跑过"当通过）');
    process.exit(1);
  }
  process.exit(0);
}

const fails = [];
const passes = [];
const warns = [];
const must = (cond, label, detail) => {
  if (cond) passes.push(`PASS ${label}`);
  else fails.push(`FAIL ${label}${detail ? `  — ${detail}` : ''}`);
};

// ── 定位 standard.patch.yml ───────────────────────────────────────────────────
function locateYml() {
  const explicit = argOf('yml') ?? (process.env.DSH_PRESET_YML || null);
  if (explicit) {
    const p = resolve(explicit);
    return existsSync(p) ? { path: p, how: '显式指定' } : { error: `--yml 指向的文件不存在：${p}` };
  }
  // 只用本仓自己的锚点：`process.cwd()` 锚点在"在别的项目目录里跑本脚本"时会 resolve 到**别处**的
  // dsh-web-app（其它版本/别的工作区），读到的 yml 就不是这台宿主的真值 —— 那种"对了个错的文件"的绿
  // 比不跑更坏。解不到就 SKIP，让人显式 --yml。
  const bases = [import.meta.url];
  for (const base of bases) {
    try {
      const require = createRequire(base);
      const p = require.resolve('@deepseek-ai/dsh-web-app/presets/standard.patch.yml');
      if (existsSync(p)) return { path: p, how: '从本仓 resolve @deepseek-ai/dsh-web-app' };
    } catch {
      /* 试下一个锚点 */
    }
  }
  return {
    error:
      '未检出 standard.patch.yml（本仓 node_modules 里没有 @deepseek-ai/dsh-web-app）⇒ SKIP：' +
      '未检出 ≠ 通过。指一条真路再跑：--yml <...>/dsh-web-app/presets/standard.patch.yml',
  };
}

const located = locateYml();
if (located.error) {
  skip(located.error);
}

// ── 解析（与 variant-register 同一方言：JSON_SCHEMA + `!!js` 类型）────────────────
// js-yaml 走 optional-import 纪律（与 `variant-register` 同款）：依赖没装时**明确 SKIP**，
// 不能把 ERR_MODULE_NOT_FOUND 抛成非零退出 —— 那会让"没装依赖"看起来像"对读失败"，
// 也会破坏本仓"语法/契约门禁零依赖"的承诺（干净 clone 上 `npm run verify` 直接红）。
let ns;
try {
  ns = await import('js-yaml');
} catch (e) {
  skip(`js-yaml 未安装（先 \`npm install\` 才能做对读）⇒ SKIP，不是通过：${e?.message ?? e}`);
}
const load = ns.load ?? ns.default?.load;
const Type = ns.Type ?? ns.default?.Type;
const JsonSchema = ns.JSON_SCHEMA ?? ns.default?.JSON_SCHEMA;
if (typeof load !== 'function' || typeof Type !== 'function' || typeof JsonSchema?.extend !== 'function') {
  console.error('ABORT: js-yaml 的 { load, Type, JSON_SCHEMA } 不可用（依赖形态变了）');
  process.exit(2);
}
const jsType = new Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: (data) => typeof data === 'string',
  construct: (data) => ({ __jsExpr: data }),
});
let parsed;
try {
  parsed = load(readFileSync(located.path, 'utf8'), { schema: JsonSchema.extend(jsType) });
} catch (e) {
  console.error(`ABORT: 解析 ${located.path} 失败：${e?.message ?? e}`);
  process.exit(2);
}

/** 从 patch 文档里取 `preset-standard` 那一行的 plugins 数组。 */
function standardRowsOf(doc) {
  const list = Array.isArray(doc) ? doc : [];
  for (const patch of list) {
    const inserts = Array.isArray(patch?.insert) ? patch.insert : [];
    for (const row of inserts) {
      if (row?.id === 'preset-standard' && Array.isArray(row?.config?.plugins)) return row.config.plugins;
    }
  }
  return null;
}

const STANDARD = standardRowsOf(parsed);
if (!STANDARD) {
  console.error('ABORT: 文档里找不到 insert[].id=preset-standard 的 config.plugins（上游结构变了）');
  process.exit(2);
}

// ── 本仓 preset ───────────────────────────────────────────────────────────────
const { buildWslPresetPlugins } = await import(pathToFileURL(join(ROOT, 'src/preset.ts')).href);
const parity = await import(pathToFileURL(join(ROOT, 'src/preset-parity.ts')).href);
const WSL = buildWslPresetPlugins({ distro: 'ParityDistro', wslHome: '/home/u', cwd: '/home/u' });

const { RENAMED, INTENTIONALLY_ABSENT, presetDrift, flattenRows, rowId } = parity;
const drift = presetDrift(STANDARD, WSL);

must(!drift.orderMismatch, '顶层行 id 序列与 standard 一致（含组；除声明搬进 wsl-world 组的行）', `standard=[${drift.standardTop.join(', ')}] wsl=[${drift.wslTop.join(', ')}]`);
must(drift.missing.length === 0, 'standard 的每一行都在 wsl preset 里（含声明的替换）', `缺失：${drift.missing.join(', ')}`);
// 包名/子路径（0.2.2 那次 `…/list-agents` 子路径并回主包，id 不变、只有 name 变 ⇒ 只比 id 会全绿）
must(drift.renamed.length === 0, '每一行的包名/子路径与 standard 一致（id 不变的改名也要抓）', `不同：${drift.renamed.join('；')}`);
must(drift.extra.length === 0, 'wsl preset 没有 plan 外的行', `多出：${drift.extra.join(', ')}`);

const standardFlat = flattenRows(STANDARD);
const wslById = new Map(flattenRows(WSL).map((row) => [rowId(row), row]));

// 3) 配置与 disabled 一致（漂移的通用捕手）
// 单行值**逐字**比：工具名/开关名拼错、把 `false` 写成 `"false"`，都必须被抓。
// 多行文本（plan-mode 的 section 之类）只做"空白语义"归一：换行/缩进/尾空格不算漂移，措辞变了才算。
const normText = (s) => (s.includes('\n') ? s.trim().replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n\n') : s);
const norm = (v) => {
  if (v && typeof v === 'object' && typeof v.__jsExpr === 'string') return { __jsExpr: v.__jsExpr };
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])]));
  }
  if (Array.isArray(v)) return v.map(norm);
  return typeof v === 'string' ? normText(v) : v;
};
const same = (a, b) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));

for (const stdRow of standardFlat) {
  const id = rowId(stdRow);
  if (INTENTIONALLY_ABSENT.has(id)) continue;
  const wslRow = wslById.get(RENAMED.get(id) ?? id);
  if (!wslRow) continue; // 已在 1) 报过

  if (id === 'tool-fs-search') continue; // 换成 search-wsl：provider 不同，配置不可比

  if (id === 'tool-bash') {
    // standard 写 `!!js process.platform === 'win32'`（win32 上禁用 bash）；WSL 世界里 bash 必须常开。
    must(!wslRow.disabled, 'tool-bash: WSL 世界里启用（不是照抄 win32 的禁用表达式）', `wsl=${JSON.stringify(wslRow.disabled)}`);
  } else {
    must(same(stdRow.disabled, wslRow.disabled), `${id}: disabled 与 standard 一致`, `standard=${JSON.stringify(stdRow.disabled)} wsl=${JSON.stringify(wslRow.disabled)}`);
  }

  const stdCfg = stdRow.config && typeof stdRow.config === 'object' && !Array.isArray(stdRow.config) ? stdRow.config : {};
  const wslCfg = wslRow.config && typeof wslRow.config === 'object' && !Array.isArray(wslRow.config) ? wslRow.config : {};
  for (const key of Object.keys(stdCfg)) {
    if (key === 'customSkillDirs') {
      // 意图一致即可：上游是 `!!js`（值域是表达式），插件在注册期解析成真实路径。
      const dirs = wslCfg.customSkillDirs;
      if (Array.isArray(dirs) && dirs.length > 0) passes.push(`PASS skill-filesystem: customSkillDirs 已给出（${dirs.join(',')}）`);
      else warns.push('WARN skill-filesystem: customSkillDirs 未解析到（环境相关；宿主里通常可解）⇒ WSL 会话少 dsh-doc / dsh-upgrade-plugin');
      continue;
    }
    must(same(stdCfg[key], wslCfg[key]), `${id}.${key} 与 standard 一致`, `standard=${JSON.stringify(stdCfg[key])} wsl=${JSON.stringify(wslCfg[key])}`);
  }
  // 反向：插件多写的 config 键 = 过度规定（applyPatch:false 就是这么漂走的），必须显式声明
  const extraKeys = Object.keys(wslCfg).filter((k) => !(k in stdCfg));
  must(
    extraKeys.length === 0,
    `${id}: 没有 standard 之外显式规定的 config 键（防止把上游默认值写死）`,
    `多写：${extraKeys.join(', ')}`,
  );
}

if (!QUIET) {
  for (const line of passes) console.log(line);
  for (const line of warns) console.log(line);
}
for (const line of fails) console.log(line);
console.log(
  `\nstandard.patch.yml: ${located.path}（${located.how}）\n` +
    `断言：pass=${passes.length} fail=${fails.length} warn=${warns.length}`,
);
process.exit(fails.length === 0 ? 0 : 1);
