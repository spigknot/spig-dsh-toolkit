// General Configs client: each small feature follows only its own switch, and
// the to-do reminder reaches the open Session the way the composer would.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const MESSAGE = 'Mantenha a to-do list aberta e atualizada até o fim.';
const source = ['general-configs/settings-gear', 'general-configs/todo-reminder', 'general-configs-client']
  .map(file => readFileSync(new URL(`../src/client/${file}.js`, import.meta.url), 'utf8')).join('\n');
const tick = () => new Promise(resolve => setImmediate(resolve));

// One component instance with just the hooks these components use.
function createReact() {
  let cells = [], cursor = 0, cleanups = [];
  const cell = init => { const i = cursor++; if (!(i in cells)) cells[i] = init(); return i; };
  return {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState(initial) {
      const i = cell(() => initial);
      return [cells[i], next => { cells[i] = typeof next === 'function' ? next(cells[i]) : next; }];
    },
    useRef(initial) { return cells[cell(() => ({ current: initial }))]; },
    useEffect(fn) { const i = cell(() => null); if (cells[i] === null) { cells[i] = true; cleanups.push(fn()); } },
    render(component, props) { cursor = 0; return component(props); },
    unmount() { for (const off of cleanups) off?.(); cells = []; cleanups = []; },
  };
}

function find(node, match) {
  if (!node || typeof node !== 'object') return undefined;
  if (match(node)) return node;
  for (const child of node.children ?? []) { const hit = find(child, match); if (hit) return hit; }
}

function harness({ rpc, sessions, asyncDispose } = {}) {
  const React = createReact();
  const slots = new Map(), tabs = [], calls = [], missing = new Set();
  const saved = { sidebarBottom: { settingsGear: true }, conversationHeader: { todoReminder: true } };
  const connection = { rpc: { async call(_, method, payload) {
    calls.push([method, payload]);
    if (rpc) return rpc(method, payload, saved);
    for (const [section, values] of Object.entries(payload)) Object.assign(saved[section], values);
    return { ok: true, value: { settings: structuredClone(saved) } };
  } } };
  function context() {
    const cleanups = [];
    const ctx = {
      get: name => ({ connection, sessions })[name],
      effect(fn) { const off = fn(); if (off) cleanups.push(off); },
      locale: { register: () => () => {}, bind: () => (key, params) => params ? `${key}:${params.message}` : key },
      slots: {
        inject: (_, install) => ctx.effect(install),
        register(options, component) {
          assert.ok(!slots.has(options.name), `${options.name} registered twice`);
          slots.set(options.name, { options, component });
          return () => slots.delete(options.name);
        },
      },
      plugin(def) {
        const child = context();
        def.apply(child);
        cleanups.push(child.dispose);
        return { dispose: () => asyncDispose ? asyncDispose().then(child.dispose) : child.dispose() };
      },
      dispose() { while (cleanups.length) cleanups.pop()(); },
    };
    return ctx;
  }
  const root = context();
  const client = new Function(`${source}\nreturn createGeneralConfigsClient`)()(() => React);
  client.apply(root, { registerSettingsTab(tab) { tabs.push(tab); return () => tabs.splice(tabs.indexOf(tab), 1); } });
  const GEAR = 'settings.launcher', REMINDER = 'conversation.session.header.utilities';
  return {
    React, slots, tabs, calls, saved, missing, dispose: root.dispose,
    mounted: () => ({ gear: slots.has(GEAR), reminder: slots.has(REMINDER) }),
    page() { return React.render(tabs[0].component, tabs[0].inject()); },
    // The message editor as its own instance, so its draft survives renders.
    editor() {
      const EditorReact = createReact();
      const { Options } = new Function(`${source}\nreturn createGeneralTodoReminder`)()(EditorReact);
      const { preferences } = tabs[0].inject();
      const render = () => EditorReact.render(Options, { preferences, saving: false, t: key => key });
      const button = label => find(render(), node => node.type === 'button' && node.children.includes(label));
      return {
        text: () => find(render(), node => node.type === 'textarea').props.value,
        type(value) { find(render(), node => node.type === 'textarea').props.onChange({ target: { value } }); },
        save: () => button('todoReminderMessageSave').props,
        reset: () => button('todoReminderMessageReset').props,
      };
    },
    toggle(feature) {
      const row = find(this.page(), node => node.props['data-spig-general-feature'] === feature);
      const control = find(row, node => typeof node.type === 'function');
      return control.props.onChange(!control.props.checked);
    },
    reminder(sessionId, session) {
      const { options, component } = slots.get(REMINDER);
      const tree = React.render(component, { sessionId, useSession: select => select(session), ...options.inject() });
      return find(tree, node => node.type === 'button');
    },
  };
}

test('each feature follows only its own switch', async () => {
  const h = harness();
  assert.deepEqual(h.mounted(), { gear: true, reminder: true }, 'on before the host answers');
  await tick();
  await h.toggle('todo-reminder');
  await tick();
  assert.deepEqual(h.mounted(), { gear: true, reminder: false });
  assert.deepEqual(h.saved, { sidebarBottom: { settingsGear: true }, conversationHeader: { todoReminder: false } });
  await h.toggle('settings-gear');
  await tick();
  assert.deepEqual(h.mounted(), { gear: false, reminder: false });
  await h.toggle('todo-reminder');
  await tick();
  assert.deepEqual(h.mounted(), { gear: false, reminder: true });
  h.dispose();
  assert.equal(h.slots.size, 0);
  assert.equal(h.tabs.length, 0);
});

test('a saved "off" is honored on load', async () => {
  const h = harness({ rpc: async () => ({ ok: true, value: { settings: { sidebarBottom: { settingsGear: false } } } }) });
  await tick();
  assert.deepEqual(h.mounted(), { gear: false, reminder: true });
  h.dispose();
});

test('a refused save keeps the feature as it was and says so', async () => {
  const h = harness({ rpc: async (method, _, saved) => method.endsWith('update')
    ? { ok: false, error: { message: 'disk full' } } : { ok: true, value: { settings: saved } } });
  await tick();
  await h.toggle('settings-gear');
  await tick();
  assert.deepEqual(h.mounted(), { gear: true, reminder: true });
  h.React.unmount();
  const alert = find(h.page(), node => node.props.role === 'alert');
  assert.deepEqual(alert.children, ['saveError']);
  h.dispose();
});

test('a feature turned back on waits for its previous cleanup', async () => {
  const gate = Promise.withResolvers();
  const h = harness({ asyncDispose: () => gate.promise });
  await tick();
  await h.toggle('settings-gear');
  await h.toggle('settings-gear');
  await tick();
  assert.equal(h.slots.size, 2, 'old registration still owns the slot');
  gate.resolve();
  await tick();
  assert.deepEqual(h.mounted(), { gear: true, reminder: true });
  h.dispose();
});

function openSession(snapshot, answer = async () => ({ ok: true, value: { accepted: true } })) {
  const sent = [];
  const session = {
    getSnapshot: () => snapshot,
    prompt(content, mode) { sent.push({ content, mode }); return answer(); },
  };
  return { sent, sessions: { binding: id => id === 's1' ? { session } : undefined } };
}
const idle = { removed: false, running: false, subagent: null };

test('the reminder steers a working agent and queues for an idle one', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [snapshot, mode] of [
    [idle, 'queue'],
    [{ ...idle, running: true }, 'steer'],
    [{ ...idle, running: true, subagent: { address: { mode: 'continuable' } } }, 'steer'],
  ]) {
    const { sent, sessions } = openSession(snapshot);
    const h = harness({ sessions });
    const button = h.reminder('s1', snapshot);
    // Two clicks before any re-render are still one message.
    await Promise.all([button.props.onClick(), button.props.onClick()]);
    assert.deepEqual(sent, [{ content: [{ type: 'text', text: MESSAGE }], mode }]);
    assert.equal(h.reminder('s1', snapshot).props['data-state'], 'sent');
    assert.equal(h.reminder('s2', snapshot).props['data-state'], 'idle', 'another session shows no feedback');
    t.mock.timers.tick(1500);
    const again = h.reminder('s1', snapshot);
    assert.equal(again.props['data-state'], 'idle');
    await again.props.onClick();
    assert.equal(sent.length, 2);
    h.React.unmount();
    h.dispose();
  }
});

test('the reminder reports a message that was not accepted', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const refused = openSession(idle, async () => ({ ok: false, error: { message: 'busy' } }));
  const thrown = openSession(idle, async () => { throw new Error('offline'); });
  for (const [sessions, id] of [[refused.sessions, 's1'], [thrown.sessions, 's1'], [refused.sessions, 'closed'], [undefined, 's1']]) {
    const h = harness({ sessions });
    await h.reminder(id, idle).props.onClick();
    assert.equal(h.reminder(id, idle).props['data-state'], 'error');
    h.React.unmount();
    h.dispose();
  }
});

test('the button sends exactly the saved text, and the default again after a reset', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sent, sessions } = openSession(idle);
  const h = harness({ sessions });
  await tick();
  const editor = h.editor();
  assert.equal(editor.text(), MESSAGE);
  assert.equal(editor.save().disabled, true, 'nothing to save yet');
  assert.equal(editor.reset().disabled, true);
  editor.type('   ');
  assert.equal(editor.save().disabled, true, 'a blank message cannot be sent');
  const custom = ' Atualize a lista.\n\nE siga. ';
  editor.type(custom);
  await editor.save().onClick();
  assert.equal(h.saved.conversationHeader.todoReminderMessage, custom);
  assert.equal(editor.text(), custom);
  h.React.unmount();
  const button = h.reminder('s1', idle);
  assert.equal(button.props.title, `todoReminderHint:${custom}`);
  await button.props.onClick();
  assert.equal(sent[0].content[0].text, custom);
  // A mounted button follows the change without a reload.
  await editor.reset().onClick();
  assert.equal(editor.text(), MESSAGE);
  t.mock.timers.tick(1500);
  const again = h.reminder('s1', idle);
  assert.equal(again.props.title, `todoReminderHint:${MESSAGE}`);
  await again.props.onClick();
  assert.equal(sent[1].content[0].text, MESSAGE);
  h.React.unmount();
  h.dispose();
});

test('a text the host did not keep stays in the box, with an error', async () => {
  // An older host answers ok without the key it does not know.
  const h = harness({ rpc: async () => ({ ok: true, value: { settings: { conversationHeader: { todoReminder: true } } } }) });
  await tick();
  const editor = h.editor();
  editor.type('Outro texto');
  await editor.save().onClick();
  assert.equal(editor.text(), 'Outro texto');
  assert.equal(h.tabs[0].inject().preferences.getSnapshot().error, 'saveError');
  h.dispose();
});

test('the reminder is hidden where no message can be sent', () => {
  const h = harness();
  for (const mode of ['one-shot', 'unknown']) assert.equal(h.reminder('s1', { ...idle, subagent: { address: { mode } } }), undefined);
  assert.equal(h.reminder('s1', { ...idle, removed: true }), undefined);
  assert.ok(h.reminder('s1', idle));
  h.dispose();
});
