import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('../src/client/archive-manager-client.js', import.meta.url), 'utf8');
const createArchiveManagerClient = new Function('window', `${source}\nreturn createArchiveManagerClient;`)(new EventTarget());

function mountPanel(rpc, ctx, navigator, factory = createArchiveManagerClient) {
  const cleanup = new Map();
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
      if (!prev || !deps || deps.some((d, k) => !Object.is(d, prev[k]))) {
        state[i] = deps ?? [];
        effects.push(() => { cleanup.get(i)?.(); cleanup.set(i, fn()); });
      }
    },
    useSyncExternalStore: (_s, get) => get(),
  };
  react.useMemo = fn => fn();
  const mod = factory(() => react);
  const render = () => {
    cursor = 0;
    const tree = mod.ArchiveManagerPanel({ ctx, rpc, navigator });
    const run = effects; effects = [];
    for (const fn of run) fn();
    return tree;
  };
  return { render, mod, unmount() { for (const stop of cleanup.values()) stop?.(); cleanup.clear(); } };
}

function find(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children ?? []) find(child, predicate, out);
  return out;
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

for (const mounted of [false, true]) for (const [label, action] of [['Unarchive & open', 'unarchive'], ['Move to trash', 'trash']]) {
  test(`${action} completion ${mounted ? 'refreshes the active panel' : 'cannot refresh or navigate after unmount'}`, async t => {
    const pending = Promise.withResolvers();
    const events = [];
    const { render, unmount } = mountPanel(async method => {
      events.push(method);
      if (method === 'spig-archive.listArchived') return { items: [{ sessionId: 's1', title: 'Synthetic' }] };
      if (method === `spig-archive.${action}`) return pending.promise;
      return {};
    }, { get: () => undefined }, { open: id => events.push(`open:${id}`) });
    t.after(unmount);
    render(); await flush();
    const button = find(render(), n => n.type === 'button' && n.children.includes(label))[0];
    assert.ok(button, label);
    button.props.onClick();
    assert.equal(events.at(-1), `spig-archive.${action}`);
    if (!mounted) unmount();
    events.length = 0;
    pending.resolve({ entryId: 'e1' });
    await flush();
    assert.deepEqual(events, mounted ? ['spig-archive.projects', ...(action === 'unarchive' ? ['open:s1'] : [])] : []);
  });
}

test('the user can copy a workspace path instead of getting false success when no opener exists', async () => {
  const project = { id: 'w1', title: 'Alpha', path: '/tmp/example', archivedCount: 1 };
  const { render } = mountPanel(async (method) => {
    if (method === 'spig-archive.projects') return { projects: [project] };
    if (method === 'spig-archive.listArchived') return { items: [] };
    if (method === 'spig-archive.openWorkspaceFolder') return { opened: false, via: 'unavailable', path: project.path };
    return {};
  }, { get: () => undefined });
  render(); await flush();
  const select = find(render(), n => n.type === 'select' && n.children.some(c => c?.props?.value === 'w1'))[0];
  select.props.onChange({ target: { value: 'w1' } });
  const open = find(render(), n => n.type === 'button' && n.children.includes('Open folder'))[0];
  open.props.onClick(); await flush();
  const tree = render();
  assert.equal(find(tree, n => n.children.includes('Opened workspace folder.')).length, 0);
  assert.equal(find(tree, n => n.type === 'input' && n.props.readOnly && n.props.value === project.path).length, 1);
});

test('a retained backup after a move is visible with a copyable Host path', async () => {
  const backup = '/tmp/synthetic-recovery/retained';
  const { render } = mountPanel(async (method) => {
    if (method === 'spig-archive.capabilities') return { canMoveSession: true };
    if (method === 'spig-archive.projects') return { projects: ['w1', 'w2'].map(id => ({ id, title: id, path: `/tmp/${id}`, archivedCount: 1 })) };
    if (method === 'spig-archive.listArchived') return { items: [{ sessionId: 's1', workspaceId: 'w1', title: 'Test' }] };
    if (method === 'spig-archive.moveSession') return { moved: true, toWorkspaceTitle: 'w2', backupRetained: backup };
    return {};
  }, { get: () => undefined });
  render(); await flush(); render(); await flush();
  const move = find(render(), n => n.type === 'button' && n.children.includes('Move'))[0];
  assert.ok(move); move.props.onClick();
  const target = find(render(), n => n.type === 'select' && n.props.onBlur)[0];
  assert.ok(target); target.props.onChange({ target: { value: 'w2' } }); await flush();
  const tree = render();
  assert.equal(find(tree, n => n.type === 'input' && n.props.readOnly && n.props.value === backup).length, 1);
  assert.ok(find(tree, n => n.type === 'span' && /backup/i.test(n.children[0])).length);
});

for (const mounted of [false, true]) for (const scenario of ['cursor', 'purge']) {
  test(`late ${scenario} failure retries only on a live Archive panel (mounted=${mounted})`, async t => {
    const pending = Promise.withResolvers();
    const events = [];
    const { render, unmount } = mountPanel(async (method, payload) => {
      events.push(method);
      if (method === 'spig-archive.listArchived') return payload.cursor ? pending.promise : { items: [], nextCursor: 'page2' };
      if (method === 'spig-archive.listTrash') return { items: [{ entryId: 'e1', title: 'Synthetic', revision: 1 }] };
      if (method === 'spig-archive.preparePurge') return { entryId: 'e1', token: 'synthetic' };
      if (method === 'spig-archive.confirmPurge') return pending.promise;
      return {};
    }, { get: () => undefined });
    t.after(unmount);
    render(); await flush();
    const click = label => find(render(), n => n.type === 'button' && n.children.includes(label)).at(-1).props.onClick();
    if (scenario === 'cursor') click('Load more');
    else {
      find(render(), n => n.props['data-spig-archive-tab'] === 'trash')[0].props.onClick();
      render(); await flush();
      click('Delete permanently'); await flush();
      click('Delete permanently');
    }
    assert.equal(events.at(-1), scenario === 'cursor' ? 'spig-archive.listArchived' : 'spig-archive.confirmPurge');
    if (!mounted) unmount();
    events.length = 0;
    pending.reject(Object.assign(new Error('synthetic'), { code: 'archive/stale' }));
    await flush();
    assert.deepEqual(events, mounted ? [scenario === 'cursor' ? 'spig-archive.listArchived' : 'spig-archive.listTrash'] : []);
  });
}

test('Archive sidebar barrier survives bundle reevaluation only in the same page', async t => {
  const { buildClientBundle } = await import('../scripts/build.mjs');
  const code = buildClientBundle();
  const prefix = code.slice(0, code.indexOf('window.__ModuleLoader__.load'));
  const evaluate = new Function('window', `${prefix}\nreturn toolkitArchiveWrites; })();`.replace('(() => {', 'return (() => {'));
  const page = new EventTarget();
  const first = evaluate(page);
  const gate = Promise.withResolvers();
  first.pending = gate.promise;
  const reads = [];
  const panels = [];
  t.after(() => { for (const panel of panels) panel.unmount(); first.pending = null; gate.resolve(); });
  for (const [label, target] of [['same', page], ['other', new EventTarget()]]) {
    const factory = new Function('window', 'toolkitArchiveWrites', `${source}\nreturn createArchiveManagerClient;`)(target, evaluate(target));
    const panel = mountPanel(async method => {
      if (method === 'spig-archive.getSettings') reads.push(label);
      return {};
    }, { get: () => undefined }, undefined, factory);
    panels.push(panel);
    panel.render();
  }
  await flush();
  assert.deepEqual(reads, ['other']);
  first.pending = null;
  gate.resolve();
  await flush();
  assert.deepEqual(reads, ['other', 'same']);
});

test('pending sidebar write cannot hide capabilities or trigger a pre-commit GET', async t => {
  const gate = Promise.withResolvers(), writes = { pending: gate.promise };
  const factory = new Function('window', 'toolkitArchiveWrites', `${source}\nreturn createArchiveManagerClient;`)(new EventTarget(), writes);
  let reads = 0;
  const { render, unmount } = mountPanel(async method => {
    if (method === 'spig-archive.capabilities') return { canMoveSession: true };
    if (method === 'spig-archive.projects') return { projects: ['w1','w2'].map(id => ({ id, title: id, path: `/synthetic/${id}` })) };
    if (method === 'spig-archive.listArchived') return { items: [{ sessionId: 's1', workspaceId: 'w1', title: 'Test' }] };
    if (method === 'spig-archive.getSettings') reads++;
    return {};
  }, { get: () => undefined }, undefined, factory);
  t.after(() => { unmount(); gate.resolve(); });
  render(); await flush(); render(); await flush();
  assert.ok(find(render(), n => n.type === 'button' && n.children.includes('Move')).length);
  assert.equal(reads, 0);
  unmount(); gate.resolve(); await flush();
  assert.equal(reads, 0);
});

test('failed first sidebar write rereads instead of publishing false from unknown', async t => {
  const boot = Promise.withResolvers(), fresh = Promise.withResolvers();
  let reads = 0;
  const { render, unmount } = mountPanel(async method => {
    if (method === 'spig-archive.getSettings') return ++reads === 1 ? boot.promise : fresh.promise;
    if (method === 'spig-archive.updateSettings') throw new Error('offline');
    return {};
  }, { get: () => undefined });
  t.after(unmount);
  const toggle = () => find(render(), n => n.props['data-spig-archive-setting'] === 'sidebar-entry')[0].props;
  toggle().onChange({ target: { checked: true } }); await flush();
  assert.equal(toggle().checked, true);
  assert.equal(reads, 2);
  fresh.resolve({ settings: { sidebarEntry: true } }); await flush();
  boot.resolve({ settings: { sidebarEntry: false } }); await flush();
  assert.equal(toggle().checked, true);
});

test('a slow sidebar write remains authoritative after reader timeout; only live readers refresh', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = Promise.withResolvers(), writes = { pending: gate.promise };
  const factory = new Function('window', 'toolkitArchiveWrites', `${source}\nreturn createArchiveManagerClient;`)(new EventTarget(), writes);
  const reads = [];
  const panels = ['gone', 'live'].map(id => mountPanel(async method => {
    if (method === 'spig-archive.getSettings') reads.push(id);
    return { settings: { sidebarEntry: true } };
  }, { get: () => undefined }, undefined, factory));
  for (const panel of panels) { t.after(panel.unmount); panel.render(); }
  t.mock.timers.tick(5001); await flush();
  assert.equal(writes.pending, gate.promise);
  assert.deepEqual(reads, []);
  panels[0].unmount();
  writes.pending = null; gate.resolve(); await flush();
  assert.deepEqual(reads, ['live']);
});

function sidebarHarness() {
  const boot = Promise.withResolvers(), writes = [];
  const { render } = mountPanel(async (method, payload) => {
    if (method === 'spig-archive.getSettings') return boot.promise;
    if (method === 'spig-archive.updateSettings') {
      const request = Promise.withResolvers();
      writes.push({ ...request, value: payload.sidebarEntry });
      return request.promise;
    }
    return { projects: [], items: [] };
  }, { get: () => undefined });
  const toggle = () => find(render(), n => n.props['data-spig-archive-setting'] === 'sidebar-entry')[0].props;
  toggle();
  return { boot, writes, toggle, change: checked => toggle().onChange({ target: { checked } }) };
}

test('a late Archive panel boot cannot undo a saved sidebar change', async () => {
  const { boot, writes, toggle, change } = sidebarHarness();
  change(true);
  await flush();
  writes[0].resolve({ settings: { sidebarEntry: true } });
  await flush();
  boot.resolve({ settings: { sidebarEntry: false } });
  await flush();
  assert.equal(toggle().checked, true);
});

for (const firstSaved of [true, false]) test(`Archive writes in click order and restores confirmed preference on failure (first saved: ${firstSaved})`, async () => {
  const { boot, writes, toggle, change } = sidebarHarness();
  boot.resolve({ settings: { sidebarEntry: false } });
  await flush();
  change(true);
  change(false);
  await flush();
  assert.deepEqual(writes.map(w => w.value), [true]);
  if (firstSaved) writes[0].resolve({ settings: { sidebarEntry: true } });
  else writes[0].reject(new Error('first failed'));
  await flush();
  assert.equal(toggle().checked, false, 'latest click stays visible');
  assert.deepEqual(writes.map(w => w.value), [true, false]);
  writes[1].reject(new Error('second failed'));
  await flush();
  assert.equal(toggle().checked, firstSaved);
});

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
  assert.ok(find(render(), n => n.type === 'button' && n.children.join('').includes('to Trash')).length, 'maintenance only moves to Trash');
});

// DSH 0.2.2-rc.5 navigation.ts: replaceMain selects the reference and closes
// the panel; watchNavigation then reconciles on BOTH sessions and workspaces.
for (const label of ['Open (keep archived)', 'Unarchive & open']) test(`${label} keeps the selected transcript after the panel closes and a stale archive snapshot arrives`, async t => {
  const archived = new Set(['s1', 'other']);
  const workspaces = { list: { getSnapshot: () => ({ archivedSessionIds: [...archived] }) } };
  const sessions = { retainInfo: id => ({ getSnapshot: () => ({ retainedBy: { mainView: Number(uiWorkspace.mainReference?.sessionId === id) } }) }) };
  const uiWorkspace = {
    openSession(sessionId) { this.mainReference = { sessionId }; unmount(); },
    clearArchivedCurrent() {
      if (!archived.has(this.mainReference?.sessionId)) return false;
      this.mainReference = undefined;
      return true;
    },
  };
  const original = uiWorkspace.clearArchivedCurrent;
  const stops = [];
  const ctx = {
    get: key => ({ uiWorkspace, sessions, workspaces })[key],
    effect(fn) { const stop = fn(); if (stop) stops.push(stop); },
    locale: { register() {}, bind: () => k => k }, slots: { inject() {} },
  };
  const factory = new Function('fetch', 'window', `${source}\nreturn createArchiveManagerClient;`)(async () => Response.json({ result: { ok: true, value: {} } }), new EventTarget());
  const writes = [];
  const { render, mod, unmount } = mountPanel(async (method, payload) => {
    if (method === 'spig-archive.listArchived') return { items: [{ sessionId: 's1', title: 'Original' }] };
    if (method === 'spig-archive.unarchive') writes.push(payload.sessionId);
    return {};
  }, ctx, undefined, factory);
  mod.apply(ctx);
  t.after(() => stops.reverse().forEach(fn => fn()));
  render(); await flush();
  find(render(), n => n.type === 'button' && n.children.includes(label))[0].props.onClick();
  await flush();
  assert.deepEqual(writes, label.startsWith('Unarchive') ? ['s1'] : []);
  assert.equal(uiWorkspace.mainReference?.sessionId, 's1');
  uiWorkspace.clearArchivedCurrent();
  assert.equal(uiWorkspace.mainReference?.sessionId, 's1', 'native reconcile must not replace the conversation with an empty selection');
  if (writes.length) {
    archived.delete('s1');
    assert.equal(uiWorkspace.clearArchivedCurrent(), false);
    archived.add('s1'); // an intentional later archive must clear normally
  } else {
    assert.equal(uiWorkspace.clearArchivedCurrent(), false);
    uiWorkspace.openSession('other');
  }
  assert.equal(uiWorkspace.clearArchivedCurrent(), true);
  stops.splice(0).reverse().forEach(fn => fn());
  assert.equal(uiWorkspace.clearArchivedCurrent, original);
});

test('unavailable navigation reports the failure instead of silently claiming a conversation opened', async () => {
  const { render } = mountPanel(async method => method.endsWith('listArchived') ? { items: [{ sessionId: 's1' }] } : {}, { get: () => undefined });
  render(); await flush();
  find(render(), n => n.children.includes('Open (keep archived)'))[0].props.onClick();
  assert.ok(find(render(), n => n.props.role === 'alert' && n.children.some(c => /could not open/i.test(c))).length);
});

for (const first of [0, 1]) test(`two Archive panels restore navigation exactly, closing ${first} first`, () => {
  const { createArchivedNavigator } = createArchiveManagerClient(() => ({}));
  const original = () => true;
  const navigation = Object.create({ clearArchivedCurrent: original });
  navigation.openSession = () => {};
  const ctx = { get: key => key === 'navigation' ? navigation : undefined };
  const panels = [createArchivedNavigator(ctx), createArchivedNavigator(ctx)];
  panels[0].open('a'); panels[1].open('b');
  panels[first].dispose();
  assert.equal(navigation.clearArchivedCurrent(), true);
  panels[1 - first].dispose();
  assert.equal(navigation.clearArchivedCurrent, original);
  assert.equal(Object.hasOwn(navigation, 'clearArchivedCurrent'), false);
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
    if (method === 'spig-archive.listFolders') return { folders: [{ id: 'safe', name: 'Safe', count: 0 }] };
    if (method === 'spig-archive.listSafe') return { items: [{ sessionId: 'archived', entryId: 'filed', revision: 1 }] };
    if (method === 'spig-archive.trash') return { ...payload, entryId: 'e1', revision: 1 };
    if (method === 'spig-archive.restore') return { sessionId: 'archived', state: 'restored' };
    return {};
  };
  const { mod, render } = mountPanel(rpc, ctx, undefined, factory);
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
  const clickFolder = async () => {
    find(render(), n => n.props['data-spig-archive-folder'] === 'safe')[0].props.onClick();
    render(); await flush();
  };
  await click('Move to folder');
  await clickFolder();
  assert.deepEqual(sidebar().ids, ['active'], 'filing updates the sidebar without waiting for focus');
  assert.equal(sidebar().byId.archived, undefined);
  await click('Folders'); render(); await flush();
  await clickFolder();
  await click('Return to archive');
  assert.deepEqual(sidebar().ids, ['active', 'archived'], 'returning from a folder restores the row');
  await click('Archived'); render(); await flush();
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

test('renaming an archived session updates row and preview title, hides when unsupported, and preserves draft on error', async t => {
  const calls = [];
  let failWith = null;
  const { render, unmount } = mountPanel(async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'spig-archive.capabilities') return { canRenameSession: true };
    if (method === 'spig-archive.projects') return { projects: [{ id: 'w1', title: 'Alpha', path: '/a', archivedCount: 1, unarchivedCount: 1 }] };
    if (method === 'spig-archive.listArchived') return { items: [{ sessionId: 's1', workspaceId: 'w1', title: 'Old Title' }] };
    if (method === 'spig-archive.listUnarchived') return { items: [{ sessionId: 'u1', workspaceId: 'w1', title: 'Active Title' }] };
    if (method === 'spig-archive.preview') return { sessionId: 's1', messages: [{ seq: 1, role: 'user', text: 'hi' }] };
    if (method === 'spig-archive.renameSession') {
      if (failWith) throw failWith;
      return { sessionId: payload.sessionId, title: payload.title.trim(), seq: 9 };
    }
    return {};
  }, { get: () => undefined });
  t.after(unmount);
  render(); await flush(); render(); await flush();

  // Open preview so we also verify preview title updates on rename
  find(render(), n => n.type === 'button' && n.children.includes('Preview'))[0].props.onClick();
  await flush(); render();

  // Click Rename on archived row
  const renameBtn = find(render(), n => n.props['data-spig-archive-action'] === 'rename-session')[0];
  assert.ok(renameBtn, 'Rename button should appear on archived rows');
  renameBtn.props.onClick();
  let tree = render();
  const input = () => find(tree, n => n.props['data-spig-archive-input'] === 'session-title')[0];
  const form = () => find(tree, n => n.props['data-spig-archive-form'] === 'session-title')[0];
  assert.equal(input().props.value, 'Old Title');

  // Stale host 404 shows restart guidance and preserves draft
  failWith = Object.assign(new Error('HTTP 404'), { status: 404 });
  input().props.onChange({ target: { value: 'Renamed Draft' } });
  tree = render();
  form().props.onSubmit({ preventDefault() {} });
  await flush(); tree = render();
  assert.equal(input().props.value, 'Renamed Draft');
  assert.ok(find(tree, n => n.props.role === 'alert' && /restart DeepSeek Harness/i.test(String(n.children[0]))).length);

  // Retry succeeds and updates list + preview title
  failWith = null;
  form().props.onSubmit({ preventDefault() {} });
  await flush(); tree = render();
  assert.equal(find(tree, n => n.type === 'dialog').length, 0);
  assert.deepEqual(calls.filter(c => c.method === 'spig-archive.renameSession').at(-1).payload, { sessionId: 's1', title: 'Renamed Draft' });
  assert.ok(find(tree, n => n.type === 'strong' && n.children.includes('Renamed Draft')).length);
  assert.ok(find(tree, n => n.type === 'strong' && String(n.children[0]).includes('Renamed Draft')).length);

  // Unarchived tab must NOT show the archived-session rename button
  find(tree, n => n.props['data-spig-archive-tab'] === 'unarchived')[0].props.onClick();
  render(); await flush(); tree = render();
  assert.equal(find(tree, n => n.props['data-spig-archive-action'] === 'rename-session').length, 0);

  // Hidden when capabilities.canRenameSession is explicitly false
  const unsupported = mountPanel(async (method) => {
    if (method === 'spig-archive.capabilities') return { canRenameSession: false };
    if (method === 'spig-archive.listArchived') return { items: [{ sessionId: 's1', workspaceId: 'w1', title: 'Locked' }] };
    return {};
  }, { get: () => undefined });
  t.after(unsupported.unmount);
  unsupported.render(); await flush(); unsupported.render(); await flush();
  assert.equal(find(unsupported.render(), n => n.props['data-spig-archive-action'] === 'rename-session').length, 0);
});
