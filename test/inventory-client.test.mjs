import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

function factory(file, name) {
  const source = readFileSync(new URL(`../src/client/${file}-client.js`, import.meta.url), 'utf8');
  return new Function(`${source}\nreturn ${name}`)();
}
const react = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (value) => [value, () => {}],
  useCallback: (fn) => fn,
  useEffect() {},
};

function harness(language = 'pt-BR') {
  const slots = new Map();
  const dictionaries = new Map();
  let components = [];
  const connection = {
    rpc: {
      async call() {
        return { ok: true, value: { components, settings: { sidebarBottom: {} } } };
      },
    },
  };
  const locale = {
    bind: (ns) => (key) => dictionaries.get(ns)?.[language]?.[key] ?? key,
    register(ns, dict) {
      dictionaries.set(ns, dict);
      return () => dictionaries.delete(ns);
    },
  };
  function context() {
    const cleanups = [];
    const ctx = {
      locale,
      get: (name) => ({ locale, connection })[name],
      effect(fn, label) {
        if (label?.startsWith('spig: ')) return;
        const off = fn();
        if (off) cleanups.push(off);
      },
      slots: {
        inject: (_, cb) => ctx.effect(cb),
        register(options, component) {
          const key = options.id ?? options.key ?? options.name;
          slots.set(key, { options, component });
          return () => slots.delete(key);
        },
      },
      plugin(def) {
        const child = context();
        def.apply(child);
        cleanups.push(child.dispose);
        return child;
      },
      dispose() {
        while (cleanups.length) cleanups.pop()();
      },
      inject() {},
    };
    return ctx;
  }
  const root = context();
  factory('toolkit', 'createToolkitClient')(() => react, {
    mobile: () => ({ apply() {} }),
  }).apply(root);
  const list = slots.get('spig-dsh-toolkit');
  const { controller } = list.options.inject();
  return {
    dispose: root.dispose,
    async status(...rows) {
      components = rows;
      await controller.refresh();
    },
    renderTexts() {
      const texts = [];
      const switches = [];
      function visit(node) {
        if (Array.isArray(node)) {
          node.forEach(visit);
        } else if (typeof node === 'string') {
          texts.push(node);
        } else if (node && typeof node === 'object') {
          if (typeof node.type === 'function') visit(node.type(node.props ?? {}));
          else {
            if (node.props?.role === 'switch') switches.push(node.props['aria-checked']);
            visit(node.children);
          }
        }
      }
      visit(list.component(list.options.inject()));
      return { texts, switches };
    },
  };
}

for (const [lang, expected, disabled] of [['pt-BR', 'Aguardando', 'Desativado'], ['en', 'Waiting', 'Disabled']]) {
  test(`waiting is distinct from disabled in ${lang}`, async t => {
    const h = harness(lang);
    t.after(h.dispose);
    const row = { ...unavailableRow(), state: 'waiting', unavailable: null };
    await h.status(row);
    const { texts } = h.renderTexts();
    assert.ok(texts.includes(expected), texts.join(' | '));
    assert.ok(!texts.includes(disabled));
    await h.status({ ...row, state: 'disabled', enabled: false });
    assert.ok(h.renderTexts().texts.includes(disabled));
  });
}

const RAW = 'RAW_HOST_ERROR /home/segredo/token=abc123';

function unavailableRow(reason) {
  return {
    id: 'mobile',
    title: 'Mobile',
    description: 'mobile desc',
    enabled: true,
    active: false,
    state: 'unavailable',
    conflict: null,
    unavailable: { reason, message: RAW, retryable: true },
    error: null,
  };
}

test('unavailable renders a localized badge and retry guidance without raw host text', async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  await h.status(unavailableRow('timeout'));
  const { texts, switches } = h.renderTexts();

  assert.ok(texts.includes('Indisponível'), `badge should read Unavailable, got: ${texts.join(' | ')}`);
  assert.ok(
    texts.some((text) => /inventário|inventario/i.test(text) && /novamente|de novo|repetir/i.test(text)),
    `expected sanitized retry guidance, got: ${texts.join(' | ')}`,
  );
  assert.ok(!texts.some((text) => text.includes(RAW) || text.includes('segredo') || text.includes('token=')),
    'raw host message must never reach the UI');
  assert.deepEqual(switches, [true], 'preference stays on in the UI while unavailable');
});

test('unavailable reasons map to generic guidance, never copy the host message', async (t) => {
  for (const reason of ['error', 'unavailable', 'aborted', 'something-else']) {
    const h = harness();
    t.after(() => h.dispose());
    await h.status(unavailableRow(reason));
    const { texts } = h.renderTexts();
    assert.ok(texts.includes('Indisponível'), `${reason}: badge missing`);
    assert.ok(!texts.some((text) => text.includes(RAW)), `${reason}: raw host text leaked`);
    h.dispose();
  }
});

test('conflict rendering is unchanged', async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  await h.status({
    ...unavailableRow('timeout'),
    state: 'conflict',
    unavailable: null,
    conflict: { hasConflict: true, conflictingPlugins: ['dsh-web-mobile'], message: 'Plugin legado ativo em paralelo (dsh-web-mobile).' },
  });
  const { texts } = h.renderTexts();
  assert.ok(texts.includes('Conflito'));
  assert.ok(texts.some((text) => text.includes('Plugin legado ativo')));
});
