// 工作区文件拖拽控制器的可执行反向断言（node:test + 假 DOM，不需要浏览器/DSH）。
// 这些测试守住 review 指出的不变量：只增强 navigator 内的 WSL 文件行、只写独立 MIME、
// 目标必须是可编辑/可插入的最上层 composer、drop 插入引用、清理 draggable、失败可见。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWorkspaceFileDragController,
  fileRowFromTarget,
  mainActionOf,
  showsEditableDraft,
} from '../src/client/client.workspace-drag.controller.ts';
import {
  WORKSPACE_FILE_DRAG_MIME,
  wslFileReference,
} from '../src/client/client.workspace-drag.ref.ts';

const WSL_FILE = String.raw`\\wsl.localhost\Ubuntu\home\g\proj/README.md`;
const SPACED_FILE = String.raw`\\wsl.localhost\Ubuntu\home\g\proj/hello world.md`;
const BACKSLASH_NAME_FILE = String.raw`\\wsl.localhost\Ubuntu\home\g\proj/a\b.txt`;

class FakeNode {
  parent: FakeNode | null = null;
  children: FakeNode[] = [];
  get firstElementChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  appendChild<T extends FakeNode>(child: T): T {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  contains(node: any): boolean {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parent;
    }
    return false;
  }
  closest(selector: string): FakeElement | null {
    let current: any = this;
    while (current) {
      if (typeof current.matches === 'function' && current.matches(selector)) return current;
      current = current.parent;
    }
    return null;
  }
}

/** 只实现控制器用到的少数 CSS 复合选择器：tag? + [attr] / [attr="value"] 序列。 */
class FakeElement extends FakeNode {
  tagName: string;
  attrs = new Map<string, string>();
  isConnected = true;
  rect = { left: 0, top: 0, width: 0, height: 0 };
  constructor(tag: string, attrs: Record<string, string> = {}) {
    super();
    this.tagName = tag.toUpperCase();
    for (const [name, value] of Object.entries(attrs)) this.attrs.set(name, value);
  }
  matches(selector: string): boolean {
    const match = /^([a-zA-Z0-9_-]*)((?:\[[^\]]+\])*)$/.exec(selector.trim());
    if (match === null) throw new Error(`FakeElement: unsupported selector ${selector}`);
    if (match[1] && this.tagName !== match[1].toUpperCase()) return false;
    for (const attr of match[2].matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)) {
      const [, name, value] = attr;
      if (!this.attrs.has(name)) return false;
      if (value !== undefined && this.attrs.get(name) !== value) return false;
    }
    return true;
  }
  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  get draggable(): boolean {
    return this.attrs.get('draggable') === 'true';
  }
  getBoundingClientRect() {
    return { ...this.rect };
  }
  querySelector(selector: string): FakeElement | null {
    for (const child of this.children as any[]) {
      if (child instanceof FakeElement) {
        if (child.matches(selector)) return child;
        const found = child.querySelector(selector);
        if (found !== null) return found;
      }
    }
    return null;
  }
}

class FakeDocument extends FakeNode {
  listeners = new Map<string, Set<(event: any) => void>>();
  elementsFromPoint: (x: number, y: number) => any[] = () => [];
  addEventListener(type: string, listener: (event: any) => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) this.listeners.set(type, (set = new Set()));
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string, event: any = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

class FakeWindow {
  listeners = new Map<string, Set<(event: any) => void>>();
  addEventListener(type: string, listener: (event: any) => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) this.listeners.set(type, (set = new Set()));
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string, event: any = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

class FakeDataTransfer {
  data = new Map<string, string>();
  effectAllowed = 'none';
  setData(type: string, value: string): void {
    this.data.set(type, value);
  }
  getData(type: string): string {
    return this.data.get(type) ?? '';
  }
}

function makeRow(
  path: string,
  { inNavigator = true, tag = 'button' }: { inNavigator?: boolean; tag?: string } = {},
) {
  const row = new FakeElement('li', { 'data-files-entry': 'file', 'data-files-path': path });
  const line = new FakeElement('div');
  const action = new FakeElement(tag);
  const label = new FakeElement('span');
  action.appendChild(label);
  line.appendChild(action);
  row.appendChild(line);
  const box = new FakeElement(inNavigator ? 'aside' : 'div', inNavigator ? { 'data-files-navigator': 'pane' } : {});
  box.appendChild(row);
  return { row, action, label, box };
}

function makeComposer({
  editable = true,
  rect = { left: 100, top: 20, width: 360, height: 120 },
}: { editable?: boolean; rect?: { left: number; top: number; width: number; height: number } } = {}) {
  const card = new FakeElement('div', { 'data-composer-card': 'true' });
  card.rect = rect;
  if (editable) {
    card.appendChild(new FakeElement('div', { 'data-composer-input': 'true', contenteditable: 'true' }));
  }
  return card;
}

function makeInput({
  canInsert = true,
  addResult = true,
  withNotify = true,
  notifyThrows = false,
}: { canInsert?: boolean; addResult?: boolean; withNotify?: boolean; notifyThrows?: boolean } = {}) {
  const state = { canInsert, addResult };
  const calls: any[] = [];
  const input: any = {
    state,
    calls,
    canInsertReferences() {
      calls.push('canInsert');
      return state.canInsert;
    },
    addReferences(references: any[]) {
      calls.push(['addReferences', references]);
      return state.addResult;
    },
    focus() {
      calls.push('focus');
    },
  };
  if (withNotify) {
    input.notify = (level: string, text: string) => {
      calls.push(['notify', level, text]);
      if (notifyThrows) throw new Error('notify failed');
    };
  }
  return input;
}

function makeController() {
  const doc = new FakeDocument();
  const win = new FakeWindow();
  const inputs = new Map<string, any>();
  const logs: Array<{ message: string; error: unknown }> = [];
  const controller = createWorkspaceFileDragController({
    document: doc,
    window: win,
    translate: (key: string) => `T(${key})`,
    resolveInput: (sessionId: string) => inputs.get(sessionId),
    logError: (message: string, error: unknown) => {
      logs.push({ message, error: error instanceof Error ? error.message : error });
    },
  });
  return { doc, win, inputs, logs, controller };
}

/** 让 elementsFromPoint 命中各卡片的中心；blocked 中的卡片被别的元素遮住。 */
function wireTopmost(
  doc: FakeDocument,
  cards: FakeElement[],
  blocked: ReadonlySet<FakeElement> = new Set(),
): void {
  doc.elementsFromPoint = (x: number, y: number) => {
    for (const card of cards) {
      const r = card.getBoundingClientRect();
      if (x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height) {
        return blocked.has(card) ? [new FakeElement('div')] : [card];
      }
    }
    return [];
  };
}

function pointerDown(doc: FakeDocument, target: FakeElement): void {
  doc.fire('pointerdown', { button: 0, target });
}

function dragStart(doc: FakeDocument, target: FakeElement, transfer: FakeDataTransfer): void {
  doc.fire('dragstart', { target, dataTransfer: transfer });
}

test('只增强 [data-files-navigator] 内的 WSL UNC 文件行；本机/共享/树外不改', () => {
  const { doc, controller } = makeController();
  const wsl = makeRow(WSL_FILE);
  const wslNoViewer = makeRow(String.raw`\\wsl.localhost\Ubuntu\home\g\proj/no-viewer.pdf`, { tag: 'span' });
  const local = makeRow(String.raw`C:\proj\README.md`);
  const smb = makeRow(String.raw`\\server\share\README.md`);
  const outside = makeRow(WSL_FILE, { inNavigator: false });
  const backslashName = makeRow(BACKSLASH_NAME_FILE);
  const extendedUnc = makeRow(String.raw`\\?\UNC\wsl.localhost\Ubuntu\home\g\proj/extended.md`);
  const missingLeading = makeRow('wsl.localhost/Ubuntu/home/g/proj/missing-leading.md');

  for (const row of [wsl, wslNoViewer, local, smb, outside, backslashName, extendedUnc, missingLeading]) {
    pointerDown(doc, row.action);
  }
  assert.equal(wsl.action.getAttribute('draggable'), 'true');
  assert.equal(wslNoViewer.action.getAttribute('draggable'), 'true', '无预览文件（span 主操作）也应可拖');
  assert.equal(extendedUnc.action.getAttribute('draggable'), 'true', '扩展 UNC 前缀应自动识别');
  assert.equal(missingLeading.action.getAttribute('draggable'), 'true', '缺前导 \\\\ 的写法应自动补齐');
  assert.equal(local.action.getAttribute('draggable'), null);
  assert.equal(smb.action.getAttribute('draggable'), null);
  assert.equal(outside.action.getAttribute('draggable'), null, 'navigator 外的复用树不增强');
  assert.equal(backslashName.action.getAttribute('draggable'), null, '文件名含 \\ 的 UNC 不可表示，必须拒绝');

  doc.fire('pointerup', {});
  assert.equal(wsl.action.getAttribute('draggable'), null);
  assert.equal(wslNoViewer.action.getAttribute('draggable'), null);
  assert.equal(extendedUnc.action.getAttribute('draggable'), null);
  assert.equal(missingLeading.action.getAttribute('draggable'), null);
  controller.dispose();
});

test('辅助门控：fileRowFromTarget 要 navigator，mainActionOf 取首列，showsEditableDraft 认 contenteditable', () => {
  const inside = makeRow(WSL_FILE);
  const outside = makeRow(WSL_FILE, { inNavigator: false });
  assert.equal(fileRowFromTarget(inside.action), inside.row);
  assert.equal(fileRowFromTarget(outside.action), null);
  assert.equal(fileRowFromTarget(null), null);
  assert.equal(mainActionOf(inside.row), inside.action);
  const editable = makeComposer();
  const readonly = makeComposer({ editable: false });
  assert.equal(showsEditableDraft(editable), true);
  assert.equal(showsEditableDraft(readonly), false);
  assert.equal(showsEditableDraft(null), false);
});

test('dragstart 只写独立 MIME；目标只含可编辑/可插入/未被遮挡的 composer（每会话一个）', () => {
  const { doc, controller, inputs } = makeController();
  inputs.set('s1', makeInput());
  inputs.set('s2', makeInput({ canInsert: false }));
  inputs.set('s3', makeInput());
  inputs.set('s4', makeInput());
  const s1 = makeComposer({ rect: { left: 100, top: 20, width: 360, height: 120 } });
  const s2 = makeComposer({ rect: { left: 500, top: 20, width: 360, height: 120 } });
  const s3 = makeComposer({ editable: false, rect: { left: 100, top: 200, width: 360, height: 120 } });
  const s4 = makeComposer({ rect: { left: 500, top: 200, width: 360, height: 120 } });
  controller.registerComposer(s1, 's1');
  controller.registerComposer(s2, 's2');
  controller.registerComposer(s3, 's3');
  controller.registerComposer(s4, 's4');
  wireTopmost(doc, [s1, s2, s3, s4], new Set([s4]));

  const row = makeRow(String.raw`\\?\UNC\wsl.localhost\Ubuntu\home\g\proj/README.md`);
  const transfer = new FakeDataTransfer();
  pointerDown(doc, row.action);
  dragStart(doc, row.action, transfer);

  const drag = controller.getSnapshot().drag;
  assert.ok(drag, 'dragstart 后应有拖拽状态');
  assert.deepEqual(drag.targets.map((target) => target.sessionId), ['s1']);
  assert.deepEqual({ ...drag.targets[0], sessionId: undefined }, {
    sessionId: undefined,
    left: 100,
    top: 20,
    width: 360,
    height: 120,
  });
  assert.deepEqual([...transfer.data.keys()], [WORKSPACE_FILE_DRAG_MIME]);
  assert.equal(transfer.data.has('Files'), false);
  assert.equal(transfer.data.has('application/x-dsh-file'), false);
  assert.equal(transfer.effectAllowed, 'copy');
  assert.deepEqual(drag.reference, wslFileReference(row.row.getAttribute('data-files-path')));
  assert.equal(drag.reference.ref, String.raw`@\\wsl.localhost\Ubuntu\home\g\proj\README.md`);

  doc.fire('dragend', {});
  assert.equal(controller.getSnapshot().drag, undefined);
  assert.equal(row.action.getAttribute('draggable'), null);
  controller.dispose();
});

test('drop 经 focus → addReferences 插入引用对象，随后清目标并还原 draggable（第二次 drop 无效）', () => {
  const { doc, controller, inputs } = makeController();
  const input = makeInput();
  inputs.set('s1', input);
  const card = makeComposer();
  controller.registerComposer(card, 's1');
  wireTopmost(doc, [card]);
  const row = makeRow(SPACED_FILE);
  const transfer = new FakeDataTransfer();
  pointerDown(doc, row.action);
  dragStart(doc, row.action, transfer);
  assert.ok(controller.getSnapshot().drag);

  input.calls.length = 0;
  controller.drop('s1');
  const focus = input.calls.indexOf('focus');
  const lastCanInsert = input.calls.lastIndexOf('canInsert');
  const addCalls = input.calls.filter((call) => Array.isArray(call) && call[0] === 'addReferences');
  assert.ok(lastCanInsert >= 0 && focus > lastCanInsert, '先确认可插入，再 focus');
  assert.equal(addCalls.length, 1);
  assert.deepEqual(addCalls[0][1], [wslFileReference(SPACED_FILE)]);
  assert.match(addCalls[0][1][0].ref, /^@"\\\\wsl\.localhost\\Ubuntu\\home\\g\\proj\\hello world\.md"$/);
  assert.equal(addCalls[0][1][0].appearance, 'file');
  assert.equal(controller.getSnapshot().drag, undefined);
  assert.equal(controller.getSnapshot().failure, undefined);
  assert.equal(row.action.getAttribute('draggable'), null);

  const callsAfterDrop = input.calls.length;
  controller.drop('s1');
  assert.equal(input.calls.length, callsAfterDrop, '拖拽已收尾，重复 drop 无副作用');
  controller.dispose();
});

test('投放时会话消失：清拖拽、发全局 failure（Toast 数据源）并记录日志；dismiss 清失败', () => {
  const { doc, controller, inputs, logs } = makeController();
  inputs.set('s1', makeInput());
  const card = makeComposer();
  controller.registerComposer(card, 's1');
  wireTopmost(doc, [card]);
  const row = makeRow(WSL_FILE);
  pointerDown(doc, row.action);
  dragStart(doc, row.action, new FakeDataTransfer());
  inputs.delete('s1');

  controller.drop('s1');
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.drag, undefined);
  assert.deepEqual(snapshot.failure, { text: 'T(drag.failed)', sequence: 1 });
  assert.ok(logs.some((log) => log.message.includes('输入门面不可用')));
  assert.equal(row.action.getAttribute('draggable'), null);
  controller.dismissFailure();
  assert.equal(controller.getSnapshot().failure, undefined);
  controller.dispose();
});

test('投放时草稿锁定：有 notify 发会话提示；notify 缺失/抛错则回落全局 failure 并留日志', () => {
  // A：notify 可用 → 会话内提示，不走全局 Toast
  {
    const { doc, controller, inputs } = makeController();
    const input = makeInput();
    inputs.set('s1', input);
    const card = makeComposer();
    controller.registerComposer(card, 's1');
    wireTopmost(doc, [card]);
    const row = makeRow(WSL_FILE);
    pointerDown(doc, row.action);
    dragStart(doc, row.action, new FakeDataTransfer());
    input.state.canInsert = false;
    input.calls.length = 0;
    controller.drop('s1');
    assert.deepEqual(input.calls.filter((call) => Array.isArray(call) && call[0] === 'notify'), [
      ['notify', 'error', 'T(drag.failed)'],
    ]);
    assert.equal(controller.getSnapshot().failure, undefined);
    assert.equal(controller.getSnapshot().drag, undefined);
    controller.dispose();
  }
  // B：没有 notify → 全局 Toast 数据源 + 日志
  {
    const { doc, controller, inputs, logs } = makeController();
    const input = makeInput({ withNotify: false });
    inputs.set('s1', input);
    const card = makeComposer();
    controller.registerComposer(card, 's1');
    wireTopmost(doc, [card]);
    const row = makeRow(WSL_FILE);
    pointerDown(doc, row.action);
    dragStart(doc, row.action, new FakeDataTransfer());
    input.state.canInsert = false;
    controller.drop('s1');
    assert.deepEqual(controller.getSnapshot().failure, { text: 'T(drag.failed)', sequence: 1 });
    assert.ok(logs.some((log) => log.message.includes('没有 notify')));
    controller.dispose();
  }
  // C：notify 抛错 → 全局 Toast 数据源 + 日志
  {
    const { doc, controller, inputs, logs } = makeController();
    const input = makeInput({ notifyThrows: true });
    inputs.set('s1', input);
    const card = makeComposer();
    controller.registerComposer(card, 's1');
    wireTopmost(doc, [card]);
    const row = makeRow(WSL_FILE);
    pointerDown(doc, row.action);
    dragStart(doc, row.action, new FakeDataTransfer());
    input.state.canInsert = false;
    controller.drop('s1');
    assert.deepEqual(controller.getSnapshot().failure, { text: 'T(drag.failed)', sequence: 1 });
    assert.ok(logs.some((log) => log.message.includes('会话提示失败')));
    controller.dispose();
  }
});

test('blur 与 dispose 清理状态和监听；dispose 后事件不再增强行', () => {
  const { doc, win, controller, inputs } = makeController();
  inputs.set('s1', makeInput());
  const card = makeComposer();
  controller.registerComposer(card, 's1');
  wireTopmost(doc, [card]);
  const row = makeRow(WSL_FILE);
  pointerDown(doc, row.action);
  dragStart(doc, row.action, new FakeDataTransfer());
  assert.ok(controller.getSnapshot().drag);

  win.fire('blur');
  assert.equal(controller.getSnapshot().drag, undefined);
  assert.equal(row.action.getAttribute('draggable'), null);

  pointerDown(doc, row.action);
  assert.equal(row.action.getAttribute('draggable'), 'true');
  controller.dispose();
  assert.equal(row.action.getAttribute('draggable'), null);
  assert.deepEqual(controller.getSnapshot(), { drag: undefined, failure: undefined });
  pointerDown(doc, row.action);
  assert.equal(row.action.getAttribute('draggable'), null, 'dispose 后监听应已移除');
});
