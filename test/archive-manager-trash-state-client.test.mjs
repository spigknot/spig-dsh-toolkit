import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Host `listTrash` now surfaces `state: 'purging'` for an entry whose
// permanent deletion was interrupted after the durable reservation
// (beginPurge). The client must warn, refuse restore, offer a
// preparePurge-based retry, and reload the Trash after a confirmPurge
// error without erasing the error message.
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

async function openTrashTab(render) {
  let tree = render();
  await flush(3); tree = render();
  find(tree, (n) => n.props['data-spig-archive-tab'] === 'trash')[0].props.onClick();
  await flush(3); tree = render(); await flush(3); tree = render();
  return tree;
}

test('Delete permanently opens above a long Trash list and cancellation never spends the token', async () => {
  const items = Array.from({ length: 40 }, (_, i) => ({
    entryId: `e${i}`, sessionId: `s${i}`, revision: 1, title: `Session ${i}`, state: 'trash', trashedAt: 1,
  }));
  const calls = [];
  const render = mountPanel(async (method, payload) => {
    calls.push(method);
    if (method === 'spig-archive.listTrash') return { items };
    if (method === 'spig-archive.preparePurge') return {
      ...items.find((item) => item.entryId === payload.entryId), token: 'tok', projectTitle: 'Alpha', physicalDeleteSupported: true,
    };
    return {};
  }, { get: () => undefined });
  const tree = await openTrashTab(render);
  buttonsWith(tree, 'Delete permanently')[0].props.onClick();
  await flush();
  const [dialog] = find(render(), (node) => node.type === 'dialog');
  assert.ok(dialog, 'confirmation must open in the top layer, not inline below the last row');
  let opened = false;
  dialog.props.ref({ showModal() { opened = true; } });
  assert.ok(opened);
  assert.match(text(dialog), /Session 0.*Alpha.*cannot be undone/);
  const [cancel] = buttonsWith(dialog, 'Cancel');
  assert.equal(cancel.props.autoFocus, true);
  cancel.props.onClick();
  assert.equal(find(render(), (node) => node.type === 'dialog').length, 0);
  assert.ok(!calls.includes('spig-archive.confirmPurge'));
});

test('purging entry: warning shown, restore blocked, retry goes through preparePurge + confirmPurge', async () => {
  const calls = [];
  const entries = [
    { entryId: 'e1', sessionId: 's1', revision: 3, title: 'Interrupted', projectTitle: 'Alpha', state: 'purging', trashedAt: 2 },
    { entryId: 'e2', sessionId: 's2', revision: 1, title: 'Normal', projectTitle: 'Alpha', state: 'trash', trashedAt: 1 },
  ];
  const rpc = async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'spig-archive.projects') return { projects: [] };
    if (method === 'spig-archive.listArchived') return { items: [], nextCursor: undefined, complete: true };
    if (method === 'spig-archive.listTrash') return { items: entries };
    if (method === 'spig-archive.preparePurge') return { token: 'tok-retry', entryId: payload.entryId, title: 'Interrupted', workspaceId: 'w1', projectTitle: 'Alpha', physicalDeleteSupported: true };
    if (method === 'spig-archive.confirmPurge') return { entryId: 'e1', state: 'purged', physicallyDeleted: true };
    return {};
  };
  const render = mountPanel(rpc, { get: () => undefined });
  render(); await flush(3);
  const tree = await openTrashTab(render);
  const pageText = text(tree);
  assert.match(pageText, /was interrupted|foi interrompida|em andamento|in progress/i, 'purging row warns that deletion was interrupted/in progress');
  const restores = buttonsWith(tree, 'Restore to archive');
  assert.equal(restores.length, 2);
  assert.equal(restores[0].props.disabled, true, 'restore disabled for purging entry');
  assert.notEqual(restores[1].props.disabled, true, 'restore stays enabled for a normal trash entry');
  restores[0].props.onClick();
  await flush(3);
  assert.ok(!calls.some((c) => c.method === 'spig-archive.restore'), 'clicking restore on a purging entry never reaches the host');

  const retry = buttonsWith(tree, 'Retry deletion');
  assert.equal(retry.length, 1, 'purging entry offers deletion retry instead of plain purge');
  assert.notEqual(retry[0].props.disabled, true, 'retry stays enabled');
  retry[0].props.onClick();
  await flush(3);
  assert.deepEqual(calls.find((c) => c.method === 'spig-archive.preparePurge')?.payload, { entryId: 'e1', revision: 3 });
  let tree2 = render(); await flush(2); tree2 = render();
  buttonsWith(tree2, 'Delete permanently').at(-1).props.onClick();
  await flush(4); tree2 = render();
  assert.deepEqual(calls.find((c) => c.method === 'spig-archive.confirmPurge')?.payload, { token: 'tok-retry' });
  assert.ok(!text(tree2).includes('Interrupted'), 'entry leaves the trash list after successful retry');
});

test('confirmPurge error reloads the Trash (now purging) without erasing the error', async () => {
  const calls = [];
  let listTrashCalls = 0;
  const rpc = async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'spig-archive.projects') return { projects: [] };
    if (method === 'spig-archive.listArchived') return { items: [], nextCursor: undefined, complete: true };
    if (method === 'spig-archive.listTrash') {
      listTrashCalls += 1;
      return { items: [{
        entryId: 'e9', sessionId: 's9', title: 'Fragile', projectTitle: 'Alpha', trashedAt: 1,
        ...(listTrashCalls === 1 ? { state: 'trash', revision: 1 } : { state: 'purging', revision: 2 }),
      }] };
    }
    if (method === 'spig-archive.preparePurge') return { token: 'tok-9', entryId: 'e9', title: 'Fragile', workspaceId: 'w1', projectTitle: 'Alpha', physicalDeleteSupported: true };
    if (method === 'spig-archive.confirmPurge') throw Object.assign(new Error('disk locked during delete'), { code: 'archive/delete-failed' });
    return {};
  };
  const render = mountPanel(rpc, { get: () => undefined });
  render(); await flush(3);
  let tree = await openTrashTab(render);
  buttonsWith(tree, 'Delete permanently')[0].props.onClick();
  await flush(3); tree = render(); await flush(2); tree = render();
  buttonsWith(tree, 'Delete permanently').at(-1).props.onClick();
  await flush(6); tree = render(); await flush(3); tree = render();
  assert.ok(listTrashCalls >= 2, `trash reloaded after confirmPurge error, calls=${listTrashCalls}`);
  assert.match(text(tree), /disk locked during delete/, 'original confirmPurge error survives the reload');
  assert.match(text(tree), /was interrupted|foi interrompida|em andamento|in progress/i, 'reloaded purging row shows the warning');
  assert.equal(buttonsWith(tree, 'Restore to archive')[0].props.disabled, true, 'reloaded purging row blocks restore');
});
