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

test('Folders root search queries all folders (`__all__`), paginates, shows folder badges and clears back to gallery', async () => {
  const { render, click, submit, get, calls } = await panel({
    listSafe: ({ folderId, term, cursor }) => {
      if (folderId === '__all__' && term === 'deploy') {
        if (!cursor) {
          return {
            items: [{ entryId: 'e1', sessionId: 's1', revision: 1, title: 'Prod deploy', folderId: 'safe', folderPath: 'Safe', description: '', snippet: 'deploy script', projectTitle: 'Alpha', savedAt: 1 }],
            nextCursor: 'all-p2',
          };
        }
        return {
          items: [{ entryId: 'e2', sessionId: 's2', revision: 1, title: 'Bug deploy', folderId: 'f', folderPath: 'Bugs', description: '', snippet: 'deploy fix', projectTitle: 'Alpha', savedAt: 2 }],
        };
      }
      return { items: [] };
    },
  });
  await click('folders', 'tab');
  assert.equal(calls.some(c => c.key === 'listSafe'), false, 'root gallery must not call listSafe before search');
  assert.ok(get('input', 'folder-search'), 'search input must be visible at Folders root');
  await submit('folder-search', 'deploy');
  assert.deepEqual(calls.filter(c => c.key === 'listSafe').at(-1).payload, { folderId: '__all__', term: 'deploy' });
  assert.match(text(render()), /Prod deploy/);
  assert.match(text(render()), /deploy script/);
  await click('continue-folder-search');
  assert.deepEqual(calls.filter(c => c.key === 'listSafe').at(-1).payload, { folderId: '__all__', term: 'deploy', cursor: 'all-p2' });
  assert.match(text(render()), /Bug deploy/);
  // Clearing returns to root folder gallery:
  find(render(), n => n.type === 'button' && n.children.includes('Clear'))[0].props.onClick();
  render(); await flush(); render();
  assert.ok(get('folder', 'safe'));
  assert.doesNotMatch(text(render()), /Prod deploy/);
});

test('subfolders can be created inside a folder, navigated via breadcrumbs, block parent deletion, and show in picker', async () => {
  const folderList = [{ id: 'work', name: 'Work', count: 0 }, { id: 'other', name: 'Other', count: 0 }];
  const { render, click, submit, get, calls } = await panel({
    listFolders: () => ({ folders: [...folderList] }),
    createFolder: (payload) => {
      const created = { id: 'sub1', name: payload.name, ...(payload.parentId ? { parentId: payload.parentId } : {}), count: 0 };
      folderList.push(created);
      return created;
    },
    listSafe: ({ folderId, term }) => {
      if (folderId === 'work' && term === 'jwt') {
        return { items: [{ entryId: 'e-sub', sessionId: 's-sub', revision: 1, title: 'JWT bug', folderId: 'sub1', folderPath: 'Work / Auth', description: '', snippet: 'jwt expired', projectTitle: 'Alpha', savedAt: 1 }] };
      }
      return { items: [] };
    },
    updateFolder: (p) => (p.action === 'delete' ? { id: p.folderId, deleted: true } : { id: p.folderId, name: p.name }),
  });
  await click('folders', 'tab');
  await click('work', 'folder');
  await click('new-subfolder');
  await submit('folder-name', 'Auth');
  assert.deepEqual(calls.find(c => c.key === 'createFolder').payload, { name: 'Auth', parentId: 'work' });
  // Subfolder tile appears inside Work:
  assert.ok(get('folder', 'sub1'));
  // Parent folder with subfolder cannot be deleted:
  await click('delete-folder');
  assert.match(text(find(render(), n => n.type === 'dialog')[0]), /subfolders/i);
  assert.equal(find(render(), n => n.props['data-spig-archive-action'] === 'confirm-delete-folder').length, 0);
  find(render(), n => n.type === 'button' && n.children.includes('Cancel'))[0].props.onClick();
  render();
  // Searching inside Work hits items in subfolder and shows subfolder badge:
  await submit('folder-search', 'jwt');
  assert.match(text(render()), /JWT bug/);
  assert.match(text(render()), /Work \/ Auth/);
  // Clicking result folder badge enters subfolder with breadcrumb back to Work:
  await click('open-result-folder');
  assert.ok(get('breadcrumb', 'work'));
  // Deleting empty subfolder navigates back to parent Work:
  await click('delete-folder');
  await click('confirm-delete-folder');
  assert.equal(calls.filter(c => c.key === 'updateFolder').at(-1).payload.folderId, 'sub1');
  assert.match(text(render()), /Work/);
});

test('Trash tab searches only Trash content, renders snippets, paginates, and clears cleanly', async () => {
  const { render, click, submit, get, calls } = await panel({
    listTrash: ({ term, cursor } = {}) => {
      if (!term) return { items: [{ entryId: 't1', sessionId: 's1', revision: 1, state: 'trash', title: 'Trashed A', projectTitle: 'Alpha', trashedAt: 2 }, { entryId: 't2', sessionId: 's2', revision: 1, state: 'trash', title: 'Trashed B', projectTitle: 'Beta', trashedAt: 1 }] };
      if (term === 'secret') {
        if (!cursor) return { items: [{ entryId: 't1', sessionId: 's1', revision: 1, state: 'trash', title: 'Trashed A', snippet: 'contains secret key', projectTitle: 'Alpha', trashedAt: 2 }], nextCursor: 'trash-p2', unreadable: [{ sessionId: 'sx', code: 'archive/unavailable' }] };
        return { items: [{ entryId: 't2', sessionId: 's2', revision: 1, state: 'trash', title: 'Trashed B', snippet: 'another secret', projectTitle: 'Beta', trashedAt: 1 }] };
      }
      return { items: [] };
    },
  });
  await click('trash', 'tab');
  assert.ok(get('input', 'trash-search'));
  assert.match(text(render()), /Trashed A/);
  assert.match(text(render()), /Trashed B/);
  await submit('trash-search', 'secret');
  assert.deepEqual(calls.filter(c => c.key === 'listTrash').at(-1).payload, { term: 'secret' });
  assert.ok(!calls.some(c => c.key === 'searchArchived' || c.key === 'listSafe'));
  assert.match(text(render()), /contains secret key/);
  assert.match(text(render()), /1 conversation\(s\) could not be read/);
  await click('continue-trash-search');
  assert.deepEqual(calls.filter(c => c.key === 'listTrash').at(-1).payload, { term: 'secret', cursor: 'trash-p2' });
  assert.match(text(render()), /another secret/);
  // No-matches state:
  await submit('trash-search', 'nope');
  assert.match(text(render()), /No matches in Trash/);
  // Clear restores full Trash list:
  find(render(), n => n.type === 'button' && n.children.includes('Clear'))[0].props.onClick();
  render(); await flush(); render();
  assert.deepEqual(calls.filter(c => c.key === 'listTrash').at(-1).payload, {});
  assert.match(text(render()), /Trashed A/);
});

test('sessions filed inside a folder can be renamed in-place', async () => {
  const { render, click, submit, get, calls } = await panel({
    renameSession: (p) => ({ sessionId: p.sessionId, title: p.title, seq: 3 }),
  });
  await click('folders', 'tab');
  await click('safe', 'folder');
  await click('rename-session');
  assert.equal(get('input', 'session-title').props.value, 'Keep me');
  await submit('session-title', 'Keep me renamed');
  assert.deepEqual(calls.find(c => c.key === 'renameSession')?.payload, { sessionId: 's1', title: 'Keep me renamed' });
  assert.match(text(render()), /Keep me renamed/);
  assert.doesNotMatch(text(render()), />Keep me</);
});

test('move-to-folder picker renders a collapsible folder tree instead of flattening subfolders', async () => {
  const treeFolders = [
    { id: 'work', name: 'Work', count: 2 },
    { id: 'auth', name: 'Auth', parentId: 'work', count: 1 },
    { id: 'oauth', name: 'OAuth', parentId: 'auth', count: 0 },
    { id: 'billing', name: 'Billing', parentId: 'work', count: 0 },
    { id: 'other', name: 'Other', count: 3 },
  ];
  const { render, click, get, calls } = await panel({
    listFolders: () => ({ folders: [...treeFolders] }),
  });
  await click('move-to-folder');
  // Root level only on open: Work and Other visible; nested subfolders collapsed:
  assert.ok(get('picker-tree', 'root'));
  assert.ok(get('folder', 'work'));
  assert.ok(get('folder', 'other'));
  assert.equal(find(render(), n => n.props['data-spig-archive-folder'] === 'auth').length, 0);
  assert.equal(find(render(), n => n.props['data-spig-archive-folder'] === 'oauth').length, 0);
  assert.equal(find(render(), n => n.props['data-spig-archive-folder'] === 'billing').length, 0);
  assert.equal(get('tree-toggle', 'work').props['aria-expanded'], false);
  assert.equal(find(render(), n => n.props['data-spig-archive-tree-toggle'] === 'other').length, 0);
  // Expand Work -> shows direct children (Auth, Billing), grandchild OAuth still collapsed:
  await click('work', 'tree-toggle');
  assert.equal(get('tree-toggle', 'work').props['aria-expanded'], true);
  assert.ok(get('folder', 'auth'));
  assert.ok(get('folder', 'billing'));
  assert.equal(find(render(), n => n.props['data-spig-archive-folder'] === 'oauth').length, 0);
  // Expand Auth -> shows OAuth nested at depth 2:
  await click('auth', 'tree-toggle');
  assert.ok(get('folder', 'oauth'));
  assert.equal(find(render(), n => n.props['data-spig-archive-tree-depth'] === 2).length, 1);
  // Collapse Work -> hides nested descendants again:
  await click('work', 'tree-toggle');
  assert.equal(find(render(), n => n.props['data-spig-archive-folder'] === 'auth').length, 0);
  assert.equal(find(render(), n => n.props['data-spig-archive-folder'] === 'oauth').length, 0);
  // Re-expand Work (Auth stays remembered while open) and move into OAuth:
  await click('work', 'tree-toggle');
  await click('oauth', 'folder');
  assert.deepEqual(calls.filter(c => c.key === 'moveToFolder').map(c => c.payload), [
    { folderId: 'oauth', items: [{ sessionId: 's9', workspaceId: 'ws' }] },
  ]);
});

test('move-to-folder tree keeps current parent expandable to reach subfolders and prunes empty current leaves', async () => {
  const treeFolders = [
    { id: 'work', name: 'Work', count: 1 },
    { id: 'auth', name: 'Auth', parentId: 'work', count: 1 },
    { id: 'other', name: 'Other', count: 0 },
  ];
  const workEntry = { entryId: 'ew', sessionId: 'sw', revision: 1, title: 'In Work', description: '', projectTitle: 'Alpha', savedAt: 1, folderId: 'work' };
  const authEntry = { entryId: 'ea', sessionId: 'sa', revision: 2, title: 'In Auth', description: '', projectTitle: 'Alpha', savedAt: 2, folderId: 'auth' };
  const { render, click, get, calls } = await panel({
    listFolders: () => ({ folders: [...treeFolders] }),
    listSafe: ({ folderId }) => ({ items: folderId === 'work' ? [workEntry] : folderId === 'auth' ? [authEntry] : [] }),
  });
  // Moving from Work (which has subfolder Auth): Work is a non-selectable expandable branch:
  await click('folders', 'tab');
  await click('work', 'folder');
  await click('move-to-folder');
  const dialog = () => find(render(), n => n.type === 'dialog')[0];
  assert.equal(find(dialog(), n => n.props['data-spig-archive-folder'] === 'work').length, 0);
  assert.ok(find(dialog(), n => n.props['data-spig-archive-tree-branch'] === 'work').length === 1);
  assert.equal(find(dialog(), n => n.props['data-spig-archive-folder'] === 'auth').length, 0);
  await click('work', 'tree-branch');
  assert.equal(find(dialog(), n => n.props['data-spig-archive-folder'] === 'auth').length, 1);
  find(dialog(), n => n.props['data-spig-archive-folder'] === 'auth')[0].props.onClick();
  render(); await flush(); render(); await flush();
  assert.deepEqual(calls.filter(c => c.key === 'moveToFolder').at(-1).payload, {
    folderId: 'auth', items: [{ sessionId: 'sw', entryId: 'ew', revision: 1 }],
  });
  // Moving from leaf subfolder Auth (only child of Work): Auth is pruned and Work has no empty toggle:
  await click('auth', 'folder');
  await click('move-to-folder');
  assert.equal(find(dialog(), n => n.props['data-spig-archive-folder'] === 'auth').length, 0);
  assert.equal(find(dialog(), n => n.props['data-spig-archive-folder'] === 'work').length, 1);
  assert.equal(find(dialog(), n => n.props['data-spig-archive-tree-toggle'] === 'work').length, 0);
  find(dialog(), n => n.props['data-spig-archive-folder'] === 'work')[0].props.onClick();
  render(); await flush(); render(); await flush();
  assert.deepEqual(calls.filter(c => c.key === 'moveToFolder').at(-1).payload, {
    folderId: 'work', items: [{ sessionId: 'sa', entryId: 'ea', revision: 2 }],
  });
});
