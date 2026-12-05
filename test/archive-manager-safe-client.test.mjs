import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('../src/client/archive-manager-client.js', import.meta.url), 'utf8');
const createArchiveManagerClient = new Function(`${source}\nreturn createArchiveManagerClient;`)();

// A tiny hook runtime: enough state/effect semantics to drive one panel.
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
const text = (node) => (node.children ?? []).map((c) => (typeof c === 'object' ? text(c) : String(c ?? ''))).join('');
const flush = () => new Promise((resolve) => setImmediate(resolve));

for (const lang of ['en', 'pt']) test(`the Safe tab is blue and its rows offer only Move to archive and Unarchive in English (${lang})`, async () => {
  const calls = [];
  const safeEntry = { entryId: 'e1', sessionId: 's1', revision: 1, title: 'Keep me', projectTitle: 'Alpha', savedAt: 1 };
  const rpc = async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'spig-archive.projects') return { projects: [] };
    if (method === 'spig-archive.listArchived') return { items: [{ sessionId: 's9', workspaceId: 'ws', title: 'Old' }] };
    if (method === 'spig-archive.listSafe') return { items: [safeEntry] };
    return {};
  };
  // A real locale: the pt dictionary must not translate any Safe label.
  const locale = { bind: () => (key) => lang === 'pt' && key === 'unarchive' ? 'Desarquivar' : undefined, subscribe: () => () => {}, getSnapshot: () => lang };
  const render = mountPanel(rpc, { get: (k) => (k === 'locale' ? locale : undefined) });
  render(); await flush();
  let tree = render();

  const archivedRow = find(tree, (n) => n.props['data-spig-archive-action'] === 'move-to-safe');
  assert.equal(archivedRow.length, 1, 'archived rows offer Move to Safe');
  assert.equal(text(archivedRow[0]), 'Move to Safe');
  const safeTab = find(tree, (n) => n.props['data-spig-archive-tab'] === 'safe')[0];
  assert.equal(text(safeTab), 'Safe');
  assert.equal(safeTab.props.style.color, '#3b82f6', 'the Safe label is blue');

  safeTab.props.onClick();
  render(); await flush();
  tree = render();
  const list = find(tree, (n) => n.props['data-spig-archive-safe'] === '')[0];
  assert.ok(list, 'the Safe list renders');
  const labels = find(list, (n) => n.type === 'button').map(text);
  assert.deepEqual(labels, ['Move to archive', 'Unarchive']);
  assert.ok(!labels.some((label) => /trash|forever|delete|remove/i.test(label)), 'no delete action inside the Safe');

  find(list, (n) => n.props['data-spig-archive-action'] === 'safe-unarchive')[0].props.onClick();
  await flush();
  assert.deepEqual(calls.find((c) => c.method === 'spig-archive.safeUnarchive')?.payload, { entryId: 'e1', revision: 1 });
  assert.ok(!calls.some((c) => /purge|trash/i.test(c.method) && c.method !== 'spig-archive.listTrash'), 'the Safe never issues a delete or trash call');
});
