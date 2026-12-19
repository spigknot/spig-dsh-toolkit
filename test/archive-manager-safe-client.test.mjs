import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('../src/client/archive-manager-client.js', import.meta.url), 'utf8');
const createArchiveManagerClient = new Function('window', `${source}\nreturn createArchiveManagerClient;`)(new EventTarget());

// A tiny hook runtime: enough state/effect semantics to drive one panel.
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
  const { ArchiveManagerPanel } = factory(() => react);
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
const text = (node) => (node.children ?? []).map((c) => (c && typeof c === 'object' ? text(c) : String(c ?? ''))).join('');
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('a stale host returning HTTP 404 for folders explains a full restart and blocks writes until reload succeeds', async () => {
  let missing = 'listFolders';
  const fetch = async url => {
    if (url === `/api/spig-archive.${missing}`) return new Response(null, { status: 404 });
    return Response.json({ result: { ok: true, value: { folders: [], items: [] } } });
  };
  const factory = new Function('window', 'fetch', `${source}\nreturn createArchiveManagerClient;`)(new EventTarget(), fetch);
  const render = mountPanel(undefined, undefined, factory);
  const button = label => find(render(), n => n.type === 'button' && n.children.includes(label))[0];
  render(); await flush();
  button('Folders').props.onClick(); render(); await flush();
  assert.match(text(render()), /restart DeepSeek Harness/i);
  assert.equal(button('New folder').props.disabled, true);
  missing = 'createFolder';
  button('Reload').props.onClick(); await flush();
  assert.equal(button('New folder').props.disabled, false);
  button('New folder').props.onClick();
  find(render(), n => n.props['data-spig-archive-input'] === 'folder-name')[0].props.onChange({ target: { value: 'Notes' } });
  find(render(), n => n.props['data-spig-archive-form'] === 'folder-name')[0].props.onSubmit({ preventDefault() {} });
  await flush();
  assert.match(text(find(render(), n => n.type === 'dialog')[0]), /restart DeepSeek Harness/i);
  assert.equal(find(render(), n => n.props['data-spig-archive-input'] === 'folder-name')[0].props.value, 'Notes');
});

async function panel(overrides = {}) {
  const calls = [];
  const folders = [{ id: 'safe', name: 'Safe', count: 1 }, { id: 'f', name: 'Bugs', count: 0 }];
  const entry = { entryId: 'e1', sessionId: 's1', revision: 1, title: 'Keep me', description: '', projectTitle: 'Alpha', savedAt: 1 };
  const render = mountPanel(async (method, payload) => {
    const key = method.slice('spig-archive.'.length);
    calls.push({ key, payload });
    if (overrides[key]) return overrides[key](payload);
    if (key === 'listArchived') return { items: [{ sessionId: 's9', workspaceId: 'ws', title: 'Old' }] };
    if (key === 'listFolders') return { folders: [...folders] };
    if (key === 'listSafe') return { items: payload.folderId === 'safe' ? [{ ...entry, folderId: 'safe' }] : [] };
    if (key === 'createFolder') {
      const folder = { id: 'new', name: payload.name, count: 0 };
      folders.push(folder);
      return folder;
    }
    if (key === 'setDescription') entry.description = payload.description;
    return {};
  });
  const get = (attr, value) => {
    const node = find(render(), n => n.props[`data-spig-archive-${attr}`] === value)[0];
    assert.ok(node, `${attr}=${value}`);
    return node;
  };
  const settle = async () => { render(); await flush(); render(); await flush(); };
  const click = async (value, attr = 'action') => { get(attr, value).props.onClick(); await settle(); };
  const submit = async (type, value) => {
    get('input', type).props.onChange({ target: { value } });
    get('form', type).props.onSubmit({ preventDefault() {} });
    await settle();
  };
  await settle();
  return { calls, render, click, submit, get };
}

test('one destination picker files archived rows and moves between folders with revision checks', async () => {
  const { render, click, calls } = await panel();
  await click('move-to-folder');
  await click('safe', 'folder');
  assert.equal(find(render(), n => n.type === 'li' && text(n).includes('Old')).length, 0);
  await click('folders', 'tab');
  await click('safe', 'folder');
  await click('move-to-folder');
  assert.equal(find(render(), n => n.props['data-spig-archive-folder'] === 'safe').length, 0);
  await click('f', 'folder');
  assert.deepEqual(calls.filter(c => c.key === 'moveToFolder').map(c => c.payload), [
    { folderId: 'safe', items: [{ sessionId: 's9', workspaceId: 'ws' }] },
    { folderId: 'f', items: [{ sessionId: 's1', entryId: 'e1', revision: 1 }] },
  ]);
  assert.ok(!calls.some(c => /purge|trash/i.test(c.key)));
});

test('folder rows edit a blank note, search within one folder and clear the scope on return', async () => {
  const { render, click, submit, get, calls } = await panel();
  await click('folders', 'tab');
  await click('safe', 'folder');
  await click('description');
  const note = 'Sessão de reparo do bug do Antigravity';
  await submit('description', note);
  assert.match(text(render()), /Antigravity/);
  assert.deepEqual(calls.find(c => c.key === 'setDescription').payload, {
    sessionId: 's1', entryId: 'e1', revision: 1, description: note, previous: '',
  });
  await submit('folder-search', 'bug');
  assert.equal(calls.filter(c => c.key === 'listSafe').at(-1).payload.term, 'bug');
  assert.ok(!calls.some(c => c.key === 'searchArchived'));
  await click('all-folders');
  await click('f', 'folder');
  assert.equal(get('input', 'folder-search').props.value, '');
  assert.doesNotMatch(text(render()), /Antigravity/);
});

test('folder exits use the displayed revision and never issue a purge', async () => {
  for (const [action, method] of [['safe-to-archive', 'safeToArchive'], ['safe-unarchive', 'safeUnarchive'], ['folder-to-trash', 'folderToTrash']]) {
    const { render, click, calls } = await panel();
    await click('folders', 'tab');
    await click('safe', 'folder');
    const secondary = find(render(), n => n.type === 'details')[0];
    assert.ok(secondary, 'secondary exits are grouped away from everyday actions');
    assert.ok(find(secondary, n => n.props['data-spig-archive-action'] === action).length);
    await click(action);
    assert.deepEqual(calls.find(c => c.key === method)?.payload, { entryId: 'e1', revision: 1 });
    assert.ok(!calls.some(c => /purge/i.test(c.key)));
    assert.doesNotMatch(text(render()), /Keep me/);
  }
});

test('a late folder response cannot replace another folder; a failed save keeps the draft', async () => {
  const late = Promise.withResolvers();
  const { render, click, submit, get } = await panel({
    listSafe: ({ folderId }) => folderId === 'safe' ? late.promise : { items: [{ title: 'Only here', entryId: 'e2', sessionId: 's2', revision: 1 }] },
    setDescription: () => { throw new Error('Disk unavailable'); },
  });
  await click('folders', 'tab');
  await click('safe', 'folder');
  await click('all-folders');
  await click('f', 'folder');
  late.resolve({ items: [{ title: 'Secret' }] }); await flush();
  assert.doesNotMatch(text(render()), /Secret/);
  await click('description');
  await submit('description', 'Unsaved');
  assert.equal(get('input', 'description').props.value, 'Unsaved');
  assert.match(text(render()), /Disk unavailable/);
});

test('creation inside the picker files the current selection and displays the literal destination name', async () => {
  const { render, click, submit, calls } = await panel();
  find(render(), n => n.type === 'input' && n.props.type === 'checkbox').at(-1).props.onChange();
  await click('move-selected');
  await click('new-folder');
  await submit('folder-name', 'Projetos $&');
  assert.ok(text(render()).includes('Projetos $&'));
  assert.deepEqual(calls.find(c => c.key === 'moveToFolder').payload, {
    folderId: 'new', items: [{ sessionId: 's9', workspaceId: 'ws' }],
  });
});

test('folder results stay scoped across continuation pages and show the applied query', async () => {
  const { render, click, submit, calls } = await panel({
    listSafe: ({ term, cursor }) => !term ? { items: [] } : !cursor
      ? { items: [], nextCursor: 'p2' }
      : { items: [{ title: 'Second page', entryId: 'e2', sessionId: 's2', revision: 1 }] },
  });
  await click('folders', 'tab');
  await click('safe', 'folder');
  await submit('folder-search', 'antigravity');
  assert.ok(!text(render()).includes('No matches'));
  assert.match(text(render()), /antigravity/);
  await click('continue-folder-search');
  assert.deepEqual(calls.filter(c => c.key === 'listSafe').at(-1).payload, { folderId: 'safe', term: 'antigravity', cursor: 'p2' });
  assert.match(text(render()), /Second page/);
});

test('rename and confirm deletion inside any empty folder including Safe', async () => {
  const { click, submit, calls, get } = await panel({ listSafe: () => ({ items: [] }), updateFolder: p => ({ id: p.folderId, name: p.name }) });
  await click('folders', 'tab');
  await click('safe', 'folder');
  await click('rename-folder');
  assert.equal(get('input', 'folder-name').props.value, 'Safe');
  await submit('folder-name', 'Meu arquivo');
  await click('delete-folder');
  assert.equal(calls.filter(c => c.key === 'updateFolder').length, 1);
  await click('confirm-delete-folder');
  assert.deepEqual(calls.filter(c => c.key === 'updateFolder').map(c => c.payload), [
    { action: 'rename', folderId: 'safe', previous: 'Safe', name: 'Meu arquivo' },
    { action: 'delete', folderId: 'safe', previous: 'Meu arquivo' },
  ]);
  assert.ok(!calls.some(c => /purge|trash/i.test(c.key)));
});

test('Folders replaces the Safe tab with a gallery, counts, creation and a path back', async () => {
  const { render, click, submit, get, calls } = await panel();
  await click('folders', 'tab');
  assert.match(text(get('folder', 'safe')), /Safe.*1/);
  assert.match(text(get('folder', 'f')), /Bugs.*0/);
  assert.equal(calls.some(c => c.key === 'listSafe'), false, 'gallery does not load all conversations');
  await click('new-folder');
  await submit('folder-name', 'Correções');
  assert.match(text(get('folder', 'new')), /Correções/);
  await click('safe', 'folder');
  assert.match(text(render()), /Keep me/);
  assert.doesNotMatch(text(render()), /Delete permanently/);
  await click('all-folders');
  assert.doesNotMatch(text(render()), /Keep me/);
  await click('f', 'folder');
  assert.doesNotMatch(text(render()), /Keep me/);
  assert.deepEqual(calls.filter(c => c.key === 'listSafe').map(c => c.payload.folderId), ['safe', 'f']);
});
