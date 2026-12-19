// Permanent regression tests for the 18-bug Archive Manager audit (client + search-global):
// BUG-05 (client), BUG-06, BUG-09, BUG-10 (client), BUG-11 (client), BUG-12 (client),
// BUG-13, BUG-15, BUG-16, BUG-17, BUG-18.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const archiveSrc = readFileSync(new URL('../src/client/archive-manager-client.js', import.meta.url), 'utf8');
const searchSrc = readFileSync(new URL('../src/client/search-global.js', import.meta.url), 'utf8');
const loadArchive = (fetchImpl = async () => Response.json({ result: { ok: true, value: {} } }), win = new EventTarget()) =>
  new Function('fetch', 'window', 'globalThis', `${archiveSrc}\nreturn createArchiveManagerClient;`)(fetchImpl, win, win);
const loadSearchGlobal = (document) => new Function('document', `${searchSrc}\nreturn createSearchGlobal;`)(document);

function mountPanel(rpc, ctx, factory = loadArchive()) {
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
    useMemo: (fn) => fn(),
    useSyncExternalStore: (_s, get) => get(),
  };
  const mod = factory(() => react);
  const render = () => {
    cursor = 0;
    const tree = mod.ArchiveManagerPanel({ ctx, rpc });
    const run = effects; effects = [];
    for (const fn of run) fn();
    return tree;
  };
  return { render, mod, react, unmount() { for (const stop of cleanup.values()) stop?.(); cleanup.clear(); } };
}

function find(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children ?? []) find(child, predicate, out);
  return out;
}
const text = (node) => (!node || typeof node !== 'object' ? String(node ?? '') : (node.children ?? []).map((c) => (c && typeof c === 'object' ? text(c) : String(c ?? ''))).join(''));
const flush = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const btn = (tree, label) => find(tree, (n) => n.type === 'button' && text(n) === label);

test('BUG-05 & BUG-10 (client): idle preview invalidates on project/days switch, rejects 0 days, aborts late replies, sends currentSessionId', async (t) => {
  const calls = [];
  let delayedA = null;
  const ctx = {
    get: (name) => name === 'uiWorkspace' ? { mainReference: { sessionId: 'open-main' } } : undefined,
  };
  const { render, unmount } = mountPanel(async (method, payload, signal) => {
    calls.push({ method, payload, aborted: signal?.aborted });
    if (method === 'spig-archive.projects') return { projects: [{ id: 'wa', title: 'A', path: '/a', unarchivedCount: 1 }, { id: 'wb', title: 'B', path: '/b', unarchivedCount: 1 }] };
    if (method === 'spig-archive.listUnarchived') return { items: [{ sessionId: payload.workspaceId + '-1', workspaceId: payload.workspaceId, title: 'S' }] };
    if (method === 'spig-archive.idleCandidates') {
      if (delayedA && payload.workspaceId === 'wa') return delayedA.promise;
      return { workspaceId: payload.workspaceId, days: payload.days, items: [{ sessionId: 'cand-' + payload.workspaceId, title: 'Old' }] };
    }
    return {};
  }, ctx);
  t.after(unmount);
  render(); await flush();
  find(render(), (n) => n.props['data-spig-archive-tab'] === 'unarchived')[0].props.onClick();
  render(); await flush(); render();

  // Select project A, test 0 days rejected without calling RPC:
  const select = () => find(render(), (n) => n.type === 'select' && n.children.some((c) => c?.props?.value === 'wa'))[0];
  select().props.onChange({ target: { value: 'wa' } });
  render(); await flush(); render();
  const daysInput = () => find(render(), (n) => n.type === 'input' && n.props.type === 'number')[0];
  daysInput().props.onChange({ target: { value: '0' } });
  render();
  btn(render(), 'Preview idle')[0].props.onClick();
  await flush();
  assert.equal(calls.filter((c) => c.method === 'spig-archive.idleCandidates').length, 0, '0 days must be rejected, never coerced to 30');
  assert.match(text(render()), /1 and 36500/i);

  // Valid days=10 sends currentSessionId and switching to B invalidates preview:
  daysInput().props.onChange({ target: { value: '10' } });
  render();
  btn(render(), 'Preview idle')[0].props.onClick();
  await flush(); render();
  const idleCall = calls.find((c) => c.method === 'spig-archive.idleCandidates');
  assert.equal(idleCall.payload.currentSessionId, 'open-main');
  assert.equal(idleCall.payload.days, 10);
  assert.equal(find(render(), (n) => n.props.role === 'region').length, 1);

  // Switching to project B clears the preview from A:
  select().props.onChange({ target: { value: 'wb' } });
  render(); await flush(); render();
  assert.equal(find(render(), (n) => n.props.role === 'region').length, 0, 'idle preview must clear on project switch');

  // Late response from A arriving after switching to B is ignored:
  select().props.onChange({ target: { value: 'wa' } });
  render(); await flush(); render();
  delayedA = Promise.withResolvers();
  btn(render(), 'Preview idle')[0].props.onClick();
  select().props.onChange({ target: { value: 'wb' } });
  render(); await flush(); render();
  delayedA.resolve({ workspaceId: 'wa', days: 10, items: [{ sessionId: 'stale-a', title: 'Stale A' }] });
  await flush(); render();
  assert.equal(find(render(), (n) => n.props.role === 'region').length, 0, 'late idle response for A must not render under B');

  // Adversarial BUG-05 edge case: changing idleDays while Preview idle is in flight must clear idleLoading:
  select().props.onChange({ target: { value: 'wa' } });
  render(); await flush(); render();
  delayedA = Promise.withResolvers();
  btn(render(), 'Preview idle')[0].props.onClick();
  render();
  assert.equal(btn(render(), 'Preview idle')[0].props.disabled, true);
  daysInput().props.onChange({ target: { value: '20' } });
  render(); await flush(); render();
  assert.equal(btn(render(), 'Preview idle')[0].props.disabled, false, 'changing days mid-flight must not strand Preview idle disabled');
  delayedA.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  await flush(); render();
  assert.equal(btn(render(), 'Preview idle')[0].props.disabled, false);
});

test('BUG-06: failed load after switching projects clears old rows so Preview cannot unlock Move-all on another project', async (t) => {
  const trashCalls = [];
  const { render, unmount } = mountPanel(async (method, payload) => {
    if (method === 'spig-archive.projects') return { projects: [{ id: 'wa', title: 'Alfa', path: '/a', archivedCount: 1 }, { id: 'wb', title: 'Beta', path: '/b', archivedCount: 1 }] };
    if (method === 'spig-archive.listArchived') {
      if (payload.workspaceId === 'wb') throw new Error('load failed B');
      return { items: [{ sessionId: 'a1', workspaceId: 'wa', title: 'Alpha Row' }] };
    }
    if (method === 'spig-archive.trash') { trashCalls.push(payload); return { entryId: 'e1', revision: 1 }; }
    return {};
  }, { get: () => undefined });
  t.after(unmount);
  render(); await flush(); render();
  const select = () => find(render(), (n) => n.type === 'select' && n.children.some((c) => c?.props?.value === 'wa'))[0];
  select().props.onChange({ target: { value: 'wa' } });
  render(); await flush(); render();
  assert.match(text(render()), /Alpha Row/);

  // Switch to Beta (load fails): Alpha Row must vanish and no Move-all / Trash button may remain.
  select().props.onChange({ target: { value: 'wb' } });
  render(); await flush(); render();
  assert.doesNotMatch(text(render()), /Alpha Row/, 'stale rows from Alfa must not remain under Beta');
  assert.equal(btn(render(), 'Move all to trash').length, 0);
  assert.deepEqual(trashCalls, []);
});

test('BUG-09: unfavoriting a selected row under favoritesOnly prunes selection and does not archive invisible rows', async (t) => {
  const archivedCalls = [];
  const { render, unmount } = mountPanel(async (method, payload) => {
    if (method === 'spig-archive.listUnarchived') {
      return { items: [{ sessionId: 'u1', workspaceId: 'w1', title: 'Fav One', favorite: true }, { sessionId: 'u2', workspaceId: 'w1', title: 'Fav Two', favorite: true }] };
    }
    if (method === 'spig-archive.archive') { archivedCalls.push(payload.sessionId); return { archived: true }; }
    return {};
  }, { get: () => undefined });
  t.after(unmount);
  render(); await flush();
  find(render(), (n) => n.props['data-spig-archive-tab'] === 'unarchived')[0].props.onClick();
  render(); await flush(); render();
  // Enable favoritesOnly:
  const favBox = find(render(), (n) => n.type === 'input' && n.props.type === 'checkbox' && !n.props['data-spig-archive-setting'])[0];
  favBox.props.onChange({ target: { checked: true } });
  render(); await flush(); render();
  // Select all (2):
  btn(render(), 'Select all (2)')[0].props.onClick();
  render();
  assert.equal(btn(render(), 'Archive selected (2)').length, 1);
  // Unfavorite u1:
  find(render(), (n) => n.type === 'button' && n.props['aria-label'] === 'Unfavorite')[0].props.onClick();
  await flush(); render(); render();
  assert.equal(btn(render(), 'Archive selected (1)').length, 1, 'counter must reflect only visible selected row');
  btn(render(), 'Archive selected (1)')[0].props.onClick();
  await flush();
  assert.deepEqual(archivedCalls, ['u2'], 'invisible unfavorited u1 must not be archived');
});

test('BUG-11 & BUG-13 (client): searchArchived sends filters/sort, shows incomplete-search message & unreadable count', async (t) => {
  const searchCalls = [];
  const { render, unmount } = mountPanel(async (method, payload) => {
    if (method === 'spig-archive.searchArchived') {
      searchCalls.push(payload);
      return { items: [], complete: false, nextCursor: 'c2', unreadable: [{ sessionId: 'u1', code: 'archive/unavailable' }] };
    }
    return { items: [] };
  }, { get: () => undefined });
  t.after(unmount);
  render(); await flush(); render();
  const favBox = find(render(), (n) => n.type === 'input' && n.props.type === 'checkbox' && !n.props['data-spig-archive-setting'])[0];
  favBox.props.onChange({ target: { checked: true } });
  const searchInput = find(render(), (n) => n.type === 'input' && n.props.type === 'search')[0];
  searchInput.props.onChange({ target: { value: 'needle' } });
  render();
  find(render(), (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
  render(); await flush(); render();

  assert.equal(searchCalls.length >= 1, true);
  assert.equal(searchCalls.at(-1).favoritesOnly, true, 'searchArchived must receive favoritesOnly');
  assert.equal(searchCalls.at(-1).sort, 'updatedDesc', 'searchArchived must receive sort');
  const out = text(render());
  assert.doesNotMatch(out, /No matching archived conversations/, 'incomplete search must not claim zero matches overall');
  assert.match(out, /checked so far/i);
  assert.match(out, /1 conversation\(s\) could not be read/i);
  assert.equal(btn(render(), 'Continue searching').length, 1);
});

test('BUG-12 (client): pending pagination request cannot resurrect a row moved to a folder', async (t) => {
  let listCalls = 0;
  let pendingPage = null;
  const { render, unmount } = mountPanel(async (method) => {
    if (method === 'spig-archive.listArchived') {
      listCalls += 1;
      if (listCalls === 2) return new Promise((resolve) => { pendingPage = resolve; });
      return { items: [{ sessionId: 's1', workspaceId: 'w1', title: 'Row One' }, { sessionId: 's2', workspaceId: 'w1', title: 'Row Two' }], nextCursor: 'p2', complete: false };
    }
    if (method === 'spig-archive.listFolders') return { folders: [{ id: 'f1', name: 'Folder 1', count: 0 }] };
    return { count: 1 };
  }, { get: () => undefined });
  t.after(unmount);
  render(); await flush(); render();
  // Open folder picker on Row One, then trigger Load more while picker is open:
  find(render(), (n) => n.props['data-spig-archive-action'] === 'move-to-folder')[0].props.onClick();
  await flush(); render();
  btn(render(), 'Load more')[0].props.onClick();
  assert.equal(listCalls, 2);
  // Commit moveToFolder while page 2 is still in flight:
  find(render(), (n) => n.props['data-spig-archive-folder'] === 'f1')[0].props.onClick();
  await flush(); render();
  assert.doesNotMatch(text(render()), /Row One/);
  // Stale page 2 resolves containing s1: must be discarded by invalidatePendingList():
  pendingPage({ items: [{ sessionId: 's1', workspaceId: 'w1', title: 'Row One' }, { sessionId: 's3', workspaceId: 'w1', title: 'Row Three' }], complete: true });
  await flush(); render();
  assert.doesNotMatch(text(render()), /Row One/, 'stale listArchived response must never resurrect moved row');
  assert.doesNotMatch(text(render()), /Loading sessions/, 'invalidating pending page must not leave loading stuck');
  assert.equal(btn(render(), 'Load more')[0].props.disabled, false, 'Load more must remain usable after invalidating pending page');
});

test('BUG-15: empty folder can be deleted while search is active, and failed check reports error instead of not-empty', async (t) => {
  let failUnfiltered = false;
  const { render, unmount } = mountPanel(async (method, payload) => {
    if (method === 'spig-archive.listFolders') return { folders: [{ id: 'f1', name: 'EmptyOne', count: 0 }] };
    if (method === 'spig-archive.listSafe') {
      if (failUnfiltered && !payload.term) throw new Error('disk offline');
      return { items: [] };
    }
    if (method === 'spig-archive.updateFolder') return { id: 'f1', deleted: true };
    return {};
  }, { get: () => undefined });
  t.after(unmount);
  render(); await flush();
  find(render(), (n) => n.props['data-spig-archive-tab'] === 'folders')[0].props.onClick();
  render(); await flush(); render();
  find(render(), (n) => n.props['data-spig-archive-folder'] === 'f1')[0].props.onClick();
  render(); await flush(); render();
  // Active search inside empty folder:
  find(render(), (n) => n.props['data-spig-archive-input'] === 'folder-search')[0].props.onChange({ target: { value: 'abc' } });
  find(render(), (n) => n.props['data-spig-archive-form'] === 'folder-search')[0].props.onSubmit({ preventDefault() {} });
  render(); await flush(); render();
  find(render(), (n) => n.props['data-spig-archive-action'] === 'delete-folder')[0].props.onClick();
  await flush(); render();
  assert.equal(find(render(), (n) => n.props['data-spig-archive-action'] === 'confirm-delete-folder').length, 1, 'empty folder must be deletable even with active search term');
  btn(render(), 'Cancel')[0].props.onClick();
  render();

  // Failed occupancy check shows unavailability error, NOT not-empty:
  failUnfiltered = true;
  find(render(), (n) => n.props['data-spig-archive-action'] === 'delete-folder')[0].props.onClick();
  await flush(); render();
  const dialogText = text(find(render(), (n) => n.type === 'dialog')[0]);
  assert.doesNotMatch(dialogText, /Move all sessions out/i);
  assert.match(dialogText, /Could not verify whether this folder is empty/i);
});

test('BUG-16: cache rebuild surfaces skipped, missing source, individual failures, and retries only failed items', async (t) => {
  const rebuildBatches = [];
  const { render, unmount } = mountPanel(async (method, payload) => {
    if (method === 'spig-archive.capabilities') return { canRebuildCache: true };
    if (method === 'spig-archive.diagnoseCaches') {
      return { supported: true, count: 3, items: [{ sessionId: 'ok1', identity: 'i1' }, { sessionId: 'miss1', identity: 'i2' }, { sessionId: 'bad1', identity: 'i3' }] };
    }
    if (method === 'spig-archive.rebuildCaches') {
      rebuildBatches.push(payload.items);
      if (rebuildBatches.length === 1) {
        return {
          rebuiltSessionIds: ['ok1'],
          skippedSessionIds: ['miss1'],
          missingSourceSessionIds: ['miss1'],
          failures: [{ sessionId: 'bad1', stage: 'read', message: 'corrupt jsonl' }],
        };
      }
      return { rebuiltSessionIds: ['bad1'], skippedSessionIds: [], missingSourceSessionIds: [], failures: [] };
    }
    return {};
  }, { get: () => undefined });
  t.after(unmount);
  render(); await flush();
  find(render(), (n) => n.props['data-spig-archive-tab'] === 'tools')[0].props.onClick();
  render(); await flush(); render();
  btn(render(), 'Diagnose cache')[0].props.onClick();
  await flush(); render();
  btn(render(), 'Rebuild 3 entry(ies)')[0].props.onClick();
  await flush(); render();

  const out = text(render());
  assert.match(out, /Rebuilt 1, skipped 0, missing source 1, failed 1/i);
  assert.match(out, /bad1 \[read\]: corrupt jsonl/);
  assert.match(out, /miss1/);
  const retryBtn = find(render(), (n) => n.props['data-spig-archive-action'] === 'retry-cache-failures')[0];
  assert.ok(retryBtn, 'retry-failed button must render');
  retryBtn.props.onClick();
  await flush(); render();
  assert.deepEqual(rebuildBatches[1], [{ sessionId: 'bad1', identity: 'i3' }], 'retry must send only failed items');
});

test('BUG-17 & BUG-18: initial listTrash failure stays fail-closed and Global Search hides folder/Trash titles in show and only modes', async (t) => {
  let filterMode = 'show';
  let listTrashFail = true;
  const ids = ['active', 'arch', 'filed', 'trashed'];
  const summaries = Object.fromEntries(ids.map((id, i) => [id, { id, title: `Needle ${id}`, updatedAt: 100 - i }]));
  const archivedIds = ['arch', 'filed', 'trashed'];
  const nativeSidebar = ({ useSessions }) => useSessions((s) => s);
  const slotEntry = { component: nativeSidebar, locale: 'workspace', children: { 'sidebar.workspaces.session.row.action': {} } };
  const disposers = [];
  const sessions = { list: { getSnapshot: () => ({ ids, byId: summaries }), subscribe: () => () => {} } };
  const workspaces = { list: { getSnapshot: () => ({ items: [], archivedSessionIds: archivedIds, phase: 'ready', state: 'idle' }), subscribe: () => () => {} } };
  const rootCtx = {
    get: (k) => ({ sessions, workspaces }[k]),
    locale: { register() {}, bind: () => (k) => k },
    effect(fn) { const d = fn(); if (d) disposers.push(d); return d; },
    slots: {
      inject: (_, fn) => rootCtx.effect(fn),
      register: () => () => {},
      entriesOfSlot: (name) => (name === 'sidebar.workspaces' ? [slotEntry] : []),
      provideRoot: () => () => {},
    },
  };
  const fetchImpl = async (url) => {
    if (url.endsWith('listTrash')) {
      if (listTrashFail) throw new Error('network error');
      return Response.json({ result: { ok: true, value: { sessionIds: ['filed', 'trashed'] } } });
    }
    return Response.json({ result: { ok: true, value: { settings: { sidebarEntry: false } } } });
  };
  const win = new EventTarget();
  const archiveMod = loadArchive(fetchImpl, win)(() => ({
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useMemo: (fn) => fn(),
    useSyncExternalStore: (_s, get) => get(),
  }));
  archiveMod.apply(rootCtx);
  t.after(() => disposers.reverse().forEach((d) => d()));

  const doc = { defaultView: { localStorage: { getItem: () => JSON.stringify({ archivedFilter: filterMode }) } } };
  const disposeSearch = loadSearchGlobal(doc)(rootCtx, {
    React: { createElement: (...a) => a }, t: (pt) => pt, openFind: async () => {}, scanGlobal: async () => {},
  });
  t.after(disposeSearch);

  // Wait for the initial failing listTrash fetch to settle:
  await flush(5);
  const sidebarIds = () => {
    const res = slotEntry.component({ useSessions: (s) => s({ ids, byId: summaries }), useWorkspaces: (s) => s({ archivedSessionIds: archivedIds }) });
    return (res.type === nativeSidebar ? nativeSidebar(res.props) : res).ids;
  };
  // BUG-18: first fetch failed -> sidebar AND global search stay fail-closed (no archived leaked!):
  assert.deepEqual(sidebarIds(), ['active'], 'BUG-18: failed initial listTrash must keep archived hidden');
  disposeSearch.controller.setTerm('Needle');
  assert.deepEqual(disposeSearch.controller.getState().rows.map((r) => r.id), ['active'], 'BUG-18: global search also stays fail-closed while hidden list is unknown');

  // Now host recovers and focus refreshes:
  listTrashFail = false;
  win.dispatchEvent(new Event('focus'));
  await flush(5);
  assert.deepEqual(sidebarIds(), ['active', 'arch']);

  // BUG-17: in 'show' and 'only' modes, folder & Trash titles MUST remain hidden from Global Search:
  filterMode = 'show';
  assert.deepEqual(disposeSearch.controller.refresh().rows.map((r) => r.id), ['active', 'arch']);
  filterMode = 'only';
  assert.deepEqual(disposeSearch.controller.refresh().rows.map((r) => r.id), ['arch']);
  filterMode = 'default';
  assert.deepEqual(disposeSearch.controller.refresh().rows.map((r) => r.id), ['active']);
});
