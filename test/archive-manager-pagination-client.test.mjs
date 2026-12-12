import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// BUG10/BUG11 (client): "Move all to trash" must drain with the SAME query
// fingerprint as the first page (sort/date/favorites), must never trash a
// partial subset when the drain goes stale, the confirmation must disclose a
// filtered scope, and a stale LoadMore cursor must be invalidated + restarted
// instead of looping on the same cursor forever.
globalThis.window ??= { addEventListener() {}, removeEventListener() {} };
const source = readFileSync(new URL('../src/client/archive-manager-client.js', import.meta.url), 'utf8');
const createArchiveManagerClient = new Function(`${source}\nreturn createArchiveManagerClient;`)();

function mountPanel(rpc, ctx) {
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
  const { ArchiveManagerPanel } = createArchiveManagerClient(() => react);
  const render = () => {
    cursor = 0;
    const tree = ArchiveManagerPanel({ ctx, rpc });
    const run = effects; effects = [];
    for (const fn of run) fn();
    return tree;
  };
  return render;
}

function find(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children ?? []) find(child, predicate, out);
  return out;
}
const text = (node) => (!node || typeof node !== 'object' ? String(node ?? '') : (node.children ?? []).map((c) => (c && typeof c === 'object' ? text(c) : String(c ?? ''))).join(''));
const flush = async (n = 1) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const buttonsWith = (tree, label) => find(tree, (n) => n.type === 'button' && text(n) === label);
const items51 = () => Array.from({ length: 51 }, (_, i) => ({ sessionId: `s${i}`, workspaceId: 'w1', title: `T${i}` }));
const staleError = () => Object.assign(new Error('Invalid or stale pagination cursor.'), { code: 'archive/stale' });

function baseRpc(calls, listArchived, trashCalls) {
  return async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'spig-archive.projects') return { projects: [{ id: 'w1', title: 'Alpha', path: 'D:\\a', archivedCount: 51, unarchivedCount: 0 }] };
    if (method === 'spig-archive.listArchived') return listArchived(payload);
    if (method === 'spig-archive.trash') { trashCalls.push(payload.sessionId); return { entryId: `e-${payload.sessionId}`, revision: 1, sessionId: payload.sessionId, workspaceId: payload.workspaceId, state: 'trash' }; }
    return {};
  };
}

test('BUG10: Move-all drains remaining pages with the same sort fingerprint (>50 archived)', async () => {
  const calls = []; const trashCalls = []; const all = items51();
  let firstSort;
  const rpc = baseRpc(calls, (payload) => {
    if (!payload.cursor) {
      firstSort = payload.sort;
      return { items: all.slice(0, 50), nextCursor: 'c1', complete: false };
    }
    // Server fingerprint: cursor only valid with the same sort as page 1.
    if (payload.sort !== firstSort) throw staleError();
    return { items: all.slice(50), nextCursor: undefined, complete: true };
  }, trashCalls);
  const render = mountPanel(rpc, { get: () => undefined });
  render(); await flush(3);
  let tree = render();
  buttonsWith(tree, 'Move all to trash')[0].props.onClick();
  tree = render(); await flush(2);
  const confirm = buttonsWith(tree, 'Move all to trash');
  assert.ok(confirm.length >= 2, 'confirmation dialog renders its own confirm button');
  confirm[confirm.length - 1].props.onClick();
  await flush(80);
  const drain = calls.filter((c) => c.method === 'spig-archive.listArchived' && c.payload.cursor);
  assert.equal(drain[0]?.payload.sort, 'updatedDesc', 'drain replays page-1 sort');
  assert.equal(new Set(trashCalls).size, 51, `all 51 trashed, got ${trashCalls.length}`);
});

test('BUG10: filtered Move-all confirmation discloses filtered scope and trashes only the subset', async () => {
  const calls = []; const trashCalls = [];
  const favorites = ['f1', 'f2'].map((id) => ({ sessionId: id, workspaceId: 'w1', title: id, favorite: true }));
  const rpc = baseRpc(calls, (payload) => {
    if (!payload.favoritesOnly) return { items: [], nextCursor: undefined, complete: true };
    return { items: favorites, nextCursor: undefined, complete: true };
  }, trashCalls);
  const render = mountPanel(rpc, { get: () => undefined });
  render(); await flush(3);
  let tree = render();
  const favToggle = find(tree, (n) => n.type === 'input' && n.props.type === 'checkbox' && !n.props['data-spig-archive-setting'])[0];
  assert.ok(favToggle, 'favorites-only toggle renders');
  favToggle.props.onChange({ target: { checked: true } });
  await flush(3); tree = render(); await flush(3); tree = render();
  buttonsWith(tree, 'Move all to trash')[0].props.onClick();
  tree = render(); await flush(2);
  const dialogText = text(tree);
  assert.match(dialogText, /current filters/i, 'confirmation must disclose the filtered scope, not claim the whole project');
  assert.doesNotMatch(dialogText, /moves all archived conversations of/i, 'filtered scope must not reuse the unfiltered claim');
  const confirm = buttonsWith(tree, 'Move all to trash');
  confirm[confirm.length - 1].props.onClick();
  await flush(10);
  assert.deepEqual([...trashCalls].sort(), ['f1', 'f2'], 'only the filtered subset is trashed (target not expanded)');
});

test('BUG10: stale drain aborts Move-all without trashing a partial subset and restarts pagination', async () => {
  const calls = []; const trashCalls = []; const all = items51();
  let firstPages = 0;
  const rpc = baseRpc(calls, (payload) => {
    if (!payload.cursor) {
      firstPages += 1;
      return { items: all.slice(0, 50), nextCursor: `c${firstPages}`, complete: false };
    }
    throw staleError();
  }, trashCalls);
  const render = mountPanel(rpc, { get: () => undefined });
  render(); await flush(3);
  let tree = render();
  buttonsWith(tree, 'Move all to trash')[0].props.onClick();
  tree = render(); await flush(2);
  const confirm = buttonsWith(tree, 'Move all to trash');
  confirm[confirm.length - 1].props.onClick();
  await flush(10); tree = render();
  assert.equal(trashCalls.length, 0, 'a partial drain must never be trashed under an "all" confirmation');
  assert.ok(firstPages >= 2, 'stale cursor is invalidated and pagination restarts from page 1');
  assert.ok(buttonsWith(tree, 'Load more').length === 1, 'a fresh Load more cursor is available after restart');
});

test('BUG10-rev: changing filters while the Move-all dialog is open closes it (no stale-scope confirm)', async () => {
  const calls = []; const trashCalls = [];
  const two = ['a1', 'a2'].map((id) => ({ sessionId: id, workspaceId: 'w1', title: id }));
  const rpc = baseRpc(calls, () => ({ items: two, nextCursor: undefined, complete: true }), trashCalls);
  const render = mountPanel(rpc, { get: () => undefined });
  render(); await flush(3);
  let tree = render();
  buttonsWith(tree, 'Move all to trash')[0].props.onClick();
  tree = render(); await flush(2);
  assert.ok(buttonsWith(tree, 'Move all to trash').length >= 2, 'dialog open');
  const favToggle = find(tree, (n) => n.type === 'input' && n.props.type === 'checkbox' && !n.props['data-spig-archive-setting'])[0];
  favToggle.props.onChange({ target: { checked: true } });
  await flush(3); tree = render(); await flush(3); tree = render();
  assert.equal(buttonsWith(tree, 'Move all to trash').length, 1, 'filter change closes the stale-scope confirmation');
  assert.equal(trashCalls.length, 0);
});

test('BUG10-rev: Move-all does not trash the previous list while it sits in reload error', async () => {
  const calls = []; const trashCalls = [];
  const two = ['a1', 'a2'].map((id) => ({ sessionId: id, workspaceId: 'w1', title: id }));
  let failNext = false;
  const rpc = baseRpc(calls, () => {
    if (failNext) throw Object.assign(new Error('catalog down'), { code: 'archive/unavailable' });
    return { items: two, nextCursor: undefined, complete: true };
  }, trashCalls);
  const render = mountPanel(rpc, { get: () => undefined });
  render(); await flush(3);
  let tree = render();
  buttonsWith(tree, 'Move all to trash')[0].props.onClick();
  tree = render(); await flush(2);
  assert.ok(buttonsWith(tree, 'Move all to trash').length >= 2, 'dialog open');
  failNext = true;
  buttonsWith(tree, 'Reload')[0].props.onClick();
  await flush(4); tree = render(); await flush(2); tree = render();
  assert.match(text(tree), /Error:/, 'reload error is shown over the previous list');
  const confirm = buttonsWith(tree, 'Move all to trash');
  if (confirm.length >= 2) confirm[confirm.length - 1].props.onClick();
  await flush(8);
  assert.equal(trashCalls.length, 0, 'stale-scope confirm in error state must not trash');
});

test('BUG11: stale LoadMore cursor is invalidated and restarted automatically (no dead loop)', async () => {
  const calls = [];
  let generation = 0;
  const rpc = baseRpc(calls, (payload) => {
    if (!payload.cursor) {
      generation += 1;
      return { items: [{ sessionId: 's1', workspaceId: 'w1', title: 'One' }], nextCursor: `gen${generation}`, complete: false };
    }
    if (payload.cursor === 'gen1') throw staleError();
    return { items: [{ sessionId: 's2', workspaceId: 'w1', title: 'Two' }], nextCursor: undefined, complete: true };
  }, []);
  const render = mountPanel(rpc, { get: () => undefined });
  render(); await flush(3);
  let tree = render();
  buttonsWith(tree, 'Load more')[0].props.onClick();
  await flush(6); tree = render();
  assert.ok(buttonsWith(tree, 'Load more').length === 1, 'fresh cursor offered after stale restart');
  buttonsWith(tree, 'Load more')[0].props.onClick();
  await flush(6); tree = render();
  const pageCalls = calls.filter((c) => c.method === 'spig-archive.listArchived').map((c) => c.payload.cursor ?? null);
  assert.deepEqual(pageCalls, [null, 'gen1', null, 'gen2'], `stale cursor restarted from page 1, got ${JSON.stringify(pageCalls)}`);
  assert.match(text(tree), /Two/, 'second page eventually loads');
});
