import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('../src/client/archive-manager-client.js', import.meta.url), 'utf8');
const createArchiveManagerClient = new Function(`${source}\nreturn createArchiveManagerClient;`)();

function mountPanel(rpc, ctx, factory = createArchiveManagerClient) {
  const state = [];
  let cursor = 0;
  let effects = [];
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(init) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof init === 'function' ? init() : init;
      return [state[i], (next) => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
    },
    useRef(current) { const i = cursor++; if (!(i in state)) state[i] = { current }; return state[i]; },
    useEffect(fn, deps) {
      const i = cursor++;
      const prev = state[i];
      if (!prev || !deps || deps.some((d, k) => !Object.is(d, prev[k]))) { state[i] = deps ?? []; effects.push(fn); }
    },
    useSyncExternalStore: (_s, get) => get(),
  };
  react.useMemo = fn => fn();
  const mod = factory(() => react);
  const render = () => {
    cursor = 0;
    const tree = mod.ArchiveManagerPanel({ ctx, rpc });
    const run = effects; effects = [];
    for (const fn of run) fn();
    return tree;
  };
  return { render, mod };
}

function find(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children ?? []) find(child, predicate, out);
  return out;
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('ArchiveManagerPanel supports sidebarEntry toggle, unarchived tab, and maintenance tab', async () => {
  const calls = [];
  const rpc = async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'spig-archive.capabilities') return { physicalDeleteSupported: true, canCleanOrphans: true, canRebuildCache: true, canMoveSession: true };
    if (method === 'spig-archive.getSettings') return { settings: { sidebarEntry: false } };
    if (method === 'spig-archive.updateSettings') return { settings: { sidebarEntry: payload.sidebarEntry } };
    if (method === 'spig-archive.projects') return { projects: [{ id: 'w1', title: 'Alpha', path: 'D:\\a', archivedCount: 1, unarchivedCount: 1 }] };
    if (method === 'spig-archive.listArchived') return { items: [{ sessionId: 's1', workspaceId: 'w1', title: 'Old', favorite: false }] };
    if (method === 'spig-archive.listUnarchived') return { items: [{ sessionId: 's2', workspaceId: 'w1', title: 'Active', favorite: false }] };
    if (method === 'spig-archive.diagnoseOrphans') return { count: 1, totalSizeBytes: 2048, items: [{ sessionId: 'sub1', parentSessionId: 'gone', sizeBytes: 2048 }] };
    return {};
  };
  const { render } = mountPanel(rpc, { get: () => undefined });
  render(); await flush();
  let tree = render();

  const toggle = find(tree, (n) => n.props['data-spig-archive-setting'] === 'sidebar-entry')[0];
  assert.ok(toggle, 'sidebar entry toggle renders');
  toggle.props.onChange({ target: { checked: true } });
  await flush();
  assert.deepEqual(calls.find((c) => c.method === 'spig-archive.updateSettings')?.payload, { sidebarEntry: true });

  const unarchivedTab = find(tree, (n) => n.props['data-spig-archive-tab'] === 'unarchived')[0];
  unarchivedTab.props.onClick();
  render(); await flush();
  assert.ok(calls.some((c) => c.method === 'spig-archive.listUnarchived'));

  const toolsTab = find(tree, (n) => n.props['data-spig-archive-tab'] === 'tools')[0];
  toolsTab.props.onClick();
  render(); await flush();
  tree = render();
  const scanBtn = find(tree, (n) => n.type === 'button' && (n.children ?? []).join('') === 'Scan orphans')[0];
  assert.ok(scanBtn, 'Scan orphans button renders in Maintenance tab');
  scanBtn.props.onClick();
  await flush();
  assert.ok(calls.some((c) => c.method === 'spig-archive.diagnoseOrphans'));
});

test('native All conversations and Archived only exclude Trash even with the Archive shortcut off', async (t) => {
  const ids = ['active', 'trash', 'archived', 'purging'];
  const list = { ids, byId: Object.fromEntries(ids.map(id => [id, { id }])) };
  const archived = new Set(ids.slice(1));
  const native = ({ useSessions }) => useSessions(state => state);
  const entry = { component: native, locale: 'workspace', children: { 'sidebar.workspaces.session.row.action': {} } };
  const disposers = [];
  const ctx = {
    locale: { register() {}, bind: () => key => key },
    effect(fn) { const dispose = fn(); if (dispose) disposers.push(dispose); return dispose; },
    slots: {
      inject: (_, fn) => ctx.effect(fn), register: () => () => {},
      entriesOfSlot: name => name === 'sidebar.workspaces' ? [entry] : [],
      provideRoot: () => () => {},
    },
  };
  let snapshot = { sessionIds: ['trash', 'purging'] };
  const fetch = async url => Response.json({ result: { ok: true, value: url.endsWith('listTrash')
    ? await snapshot : { settings: { sidebarEntry: false } } } });
  const window = new EventTarget();
  const factory = new Function('fetch', 'window', 'globalThis', `${source}\nreturn createArchiveManagerClient;`)(fetch, window, window);
  const rpc = async (method, payload) => {
    if (method === 'spig-archive.listArchived') return { items: [{ sessionId: 'archived', workspaceId: 'ws' }] };
    if (method === 'spig-archive.trash') return { ...payload, entryId: 'e1', revision: 1 };
    if (method === 'spig-archive.restore') return { sessionId: 'archived', state: 'restored' };
    return {};
  };
  const { mod, render } = mountPanel(rpc, ctx, factory);
  mod.apply(ctx);
  t.after(() => disposers.reverse().forEach(fn => fn()));
  const sidebar = () => {
    const result = entry.component({ useSessions: select => select(list), useWorkspaces: select => select({ archivedSessionIds: [...archived] }) });
    return result.type === native ? native(result.props) : result;
  };
  assert.deepEqual(sidebar().ids, ['active'], 'do not flash trashed archives during startup');
  render(); await flush();
  const visible = sidebar();
  // Flat rows use ids; grouped rows and remote search hits look up byId directly.
  assert.deepEqual({ show: visible.ids, only: ids.filter(id => archived.has(id) && visible.byId[id]) },
    { show: ['active', 'archived'], only: ['archived'] });
  assert.equal(list.ids.length, 4);
  assert.equal(list.byId.trash.id, 'trash');
  assert.equal(visible.byId.archived, list.byId.archived);
  const click = async label => {
    const button = find(render(), n => n.type === 'button' && n.children.includes(label)).at(-1);
    assert.ok(button, label);
    button.props.onClick(); await flush();
  };
  const stale = Promise.withResolvers();
  snapshot = stale.promise;
  window.dispatchEvent(new Event('focus'));
  await click('Move to trash');
  assert.deepEqual(sidebar().ids, ['active'], 'move updates the open sidebar');
  stale.resolve({ sessionIds: ['trash', 'purging'] }); await flush();
  assert.deepEqual(sidebar().ids, ['active'], 'a stale focus response cannot bring a row back');
  await click('Undo');
  assert.deepEqual(sidebar().ids, ['active', 'archived'], 'undo restores the archived row');
  await click('Move all to trash');
  await click('Move all to trash');
  assert.deepEqual(sidebar().ids, ['active'], 'bulk move updates the open sidebar');
  snapshot = { sessionIds: ['trash', 'purging'] };
  window.dispatchEvent(new Event('focus')); await flush();
  assert.deepEqual(sidebar().ids, ['active', 'archived'], 'restore in another tab is picked up on focus');
  list.ids = ['active', 'archived'];
  assert.equal(sidebar().byId.trash, undefined, 'retained rows outside ids cannot leak into grouped views');
  disposers.splice(0).reverse().forEach(fn => fn());
  assert.equal(entry.component, native);
});

test('createArchivedNavigator keeps archived session open and restores clearArchivedCurrent on dispose', () => {
  const { createArchivedNavigator } = createArchiveManagerClient(() => ({}));
  let cleared = 0;
  let opened = null;
  const originalClear = () => { cleared += 1; return true; };
  const navigation = {
    clearArchivedCurrent: originalClear,
    openSession(id) { opened = id; },
  };
  const sessions = {
    list: { getSnapshot: () => ({ byId: { s1: { retainedBy: { mainView: 1 } } } }) },
  };
  const ctx = { get: (k) => (k === 'navigation' ? navigation : k === 'sessions' ? sessions : undefined) };
  const nav = createArchivedNavigator(ctx);

  assert.equal(nav.open('s1', { keepArchived: true }), true);
  assert.equal(opened, 's1');
  assert.equal(navigation.clearArchivedCurrent(), false, 'archived session in mainView is kept open');
  assert.equal(cleared, 0);

  nav.dispose();
  assert.equal(navigation.clearArchivedCurrent, originalClear, 'dispose restores original clearArchivedCurrent');
  assert.equal(navigation.clearArchivedCurrent(), true);
  assert.equal(cleared, 1);
});
