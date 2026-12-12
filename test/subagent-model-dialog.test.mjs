import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const dialogSource = new URL("../src/client/subagent-model-dialog.js", import.meta.url);
const clientSource = new URL("../src/client/subagent-selection-client.js", import.meta.url);

const groups = [
  { id: "codex", name: "ChatGPT", models: [
    { id: "gpt-5", name: "GPT-5", reasoning: { efforts: [{ id: "low", name: "Low" }, { id: "high", name: "High" }], defaultEffort: "low" } },
    { id: "gpt-5-mini", name: "GPT-5 mini" },
  ] },
  { id: "deepseek-account", name: "DeepSeek", models: [
    { id: "deepseek-v4-pro", name: "V4 Pro", reasoning: { efforts: [{ id: "xhigh", name: "Extra high" }] } },
  ] },
];
const current = { provider: "codex", model: "gpt-5", reasoningEffort: "low" };
const parentRoute = { provider: "deepseek-account", model: "deepseek-v4-pro" };
const ok = (value) => ({ ok: true, value });
const flush = () => new Promise(resolve => setImmediate(resolve));
function fakeReact() {
  const hooks = [];
  let cursor = 0;
  let effects = [];
  const react = {
    Fragment: "Fragment",
    createElement(type, props, ...children) {
      const merged = { ...(props ?? {}) };
      if (children.length === 1) merged.children = children[0];
      else if (children.length > 1) merged.children = children;
      return { type, props: merged };
    },
    useState(init) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = typeof init === "function" ? init() : init;
      const set = (next) => { hooks[index] = typeof next === "function" ? next(hooks[index]) : next; };
      return [hooks[index], set];
    },
    useEffect(fn) { if (!hooks[cursor++]) { hooks[cursor-1] = true; effects.push(fn); } },
    useMemo(fn) { return hooks[cursor++] ??= fn(); },
    useRef(init) { const index = cursor++; if (!(index in hooks)) hooks[index] = { current: init }; return hooks[index]; },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); },
  };
  return {
    react,
    render(component, props) {
      cursor = 0; effects = [];
      const tree = component(props);
      for (const fn of effects) fn();
      return tree;
    },
    reset() { hooks.length = 0; },
    restart() { cursor = 0; effects = []; },
  };
}

function walk(node, found = []) {
  if (Array.isArray(node)) { for (const child of node) walk(child, found); return found; }
  if (typeof node === "string") { found.push(node); return found; }
  if (!node || typeof node !== "object") return found;
  found.push(node);
  walk(node.props?.children, found);
  return found;
}

const factory = new Function(readFileSync(dialogSource,'utf8')+'\n'+readFileSync(clientSource,'utf8')+'\nreturn createSubagentSelectionClient')();
const text = tree => walk(tree).filter(v => typeof v === 'string').join(' ');
const button = (tree, label) => walk(tree).find(n => n.type === 'button' && text(n) === label);
async function fixture() {
  const harness = fakeReact();
  const client = factory(() => harness.react, () => {});
  const calls = [];
  const settings = { rootSessionId:'root-1', selection:current, global:parentRoute, supported:true };
  const connection = { rpc:{ async call(channel, method, payload) {
    if (method === 'spig-subagent.get') return ok(settings);
    calls.push({method,payload});
    if (method === 'spig-subagent.set') return ok({...settings, selection:payload.selection});
    return ok(payload.token ? {changed:2,failed:0,deferred:1} : {count:2,token:'plan',skipped:0});
  } } };
  const ctx = {
    on: () => () => {},
    get(name) {
      if (name === "connection") return connection;
      if (name === "modelDirectories") return { directoryFor: () => ({ store: { subscribe: () => () => {}, getSnapshot: () => ({ groups, failures: [], current, status: "ready", error: null }) }, load: async () => {} }) };
      if (name === "sessions") return { subagentAddress: (id) => (id === "child-1" ? {} : undefined), binding: () => ({ session: {} }) };
      return undefined;
    },
    locale: { bind: () => (key) => key, subscribe: () => () => {}, getSnapshot: () => "en" },
  };
  // Section -> LocalizedSection -> SessionScope -> ActiveSession (manual unwind,
  // each level is a plain function component over the fake React).
  const section = client.Section({ ctx, connection, useSessions: (selector) => selector({ byId: { x: { id: "child-1", retainedBy: { mainView: 1 } } } }), t: (k) => k, useThinking: false });
  const localized = section.type(section.props);
  assert.equal(localized.type, "section", "Section returns the localized card element");
  const scoped = walk(localized).find(n => typeof n.type === "function");
  assert.ok(scoped, "localized section renders a session-scoped child");
  const renderActive = () => {
    harness.restart();
    const active = scoped.type(scoped.props);
    return harness.render(active.type, active.props);
  };

  renderActive(); await flush();
  return { render:renderActive, calls };
}
test('Global uses the edited primary and saves before switching all children', async () => {
  const {render,calls} = await fixture();
  button(render(),'Global').props.onClick();
  const picker = walk(render()).find(n => n.props?.role === 'primary');
  picker.props.drafts.edit('global','primary',current);
  button(render(),'Apply to all').props.onClick();
  await button(render(),'Yes').props.onClick();
  assert.deepEqual(calls.map(c=>c.method),['spig-subagent.switch','spig-subagent.set','spig-subagent.switch']);
  assert.deepEqual(calls[2].payload,{scope:'allChildren',nested:true,archived:true,to:current,token:'plan'});
});

test('Apply to all shares Save row, confirms and targets only the root session descendants',async () => {
  const {render,calls} = await fixture();
  const tree = render();
  const row = walk(tree).find(n=>n.type==='div' && n.props.children?.some?.(child=>child?.props?.['data-spig-subagent-save']));
  assert.ok(row);
  const apply = button(row,'Apply to all');
  assert.ok(apply,'missing Apply to all in Save row');
  assert.equal(apply.props.style.marginLeft,'auto');
  apply.props.onClick();
  assert.match(text(render()), /Confirm\?/);
  button(render(),'Cancel').props.onClick();
  assert.deepEqual(calls,[]);
  button(render(),'Apply to all').props.onClick();
  await button(render(),'Yes').props.onClick();
  const payload={sessionId:'root-1',scope:'children',nested:true,archived:true,to:current};
  assert.deepEqual(calls.map(c=>c.payload),[payload,{...payload,token:'plan'}]);
});
