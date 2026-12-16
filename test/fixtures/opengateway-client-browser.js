// Browser-only OpenGateway fixture. Real bundle + real React slots, fake offline RPC.
// No network, profile, install or model provider is contacted.
(async () => {
  const React = require('react');
  let opened = 0;
  window.open = () => { opened += 1; return null; };
  try { window.confirm = () => false; } catch {}
  modules['@deepseek-ai/dsh-client-ui-primitives'] = {
    Tooltip: ({ children }) => children,
    useDismissOnOutsidePointer: () => {},
  };

  const H = 3600_000, D = 24 * H;
  const now = Date.now();
  const expiresAt = Date.UTC(2027, 0, 1);
  const statuses = {
    opengateway: { busy: false, accounts: [], rotationAllowed: false },
  };
  let ogUsage = {
    supported: true,
    windows: [],
    suspended: false,
    credits: { balance: '8.25', hasCredits: true, unlimited: false },
    modelCredits: [{ models: ['deepseek/*'], remaining: 5, expiresAt }],
    fetchedAt: now,
  };
  let loginError;
  const writes = [], unexpected = [];
  const connection = {
    rpc: {
      async call(path, method, payload) {
        if (path !== '/api') { unexpected.push(path); throw Error('unexpected channel ' + path); }
        const endpoint = method.startsWith('subscriptions-auth.') ? method.slice('subscriptions-auth.'.length) : null;
        if (!endpoint) { unexpected.push(method); throw Error('unexpected method ' + method); }
        let value;
        switch (endpoint) {
          case 'statusAccounts':
          case 'status':
            value = { providers: structuredClone(statuses) };
            break;
          case 'usage':
            if (payload.provider !== 'opengateway' || !statuses.opengateway.accounts.some((account) => account.key === payload.account)) {
              throw Error('unexpected usage ' + payload.provider + ':' + payload.account);
            }
            value = structuredClone(ogUsage);
            break;
          case 'login': {
            writes.push({ method: endpoint, payload: structuredClone(payload) });
            if (payload.provider !== 'opengateway') throw Error('unexpected login provider ' + payload.provider);
            if (loginError) throw Error(loginError);
            if (!statuses.opengateway.accounts.some((account) => account.key === 'og-linked')) {
              statuses.opengateway.accounts = [{ key: 'og-linked', account: 'models-linked', isDefault: true }];
            }
            value = {};
            break;
          }
          case 'loginApiKey': {
            writes.push({ method: endpoint, payload: structuredClone(payload) });
            if (payload.provider !== 'opengateway') throw Error('unexpected api-key provider ' + payload.provider);
            if ('mode' in payload) throw Error('OpenGateway loginApiKey must not send mode');
            if (typeof payload.apiKey !== 'string' || payload.apiKey.length === 0) throw Error('missing api key');
            if (!statuses.opengateway.accounts.some((account) => account.key === 'og-manual')) {
              statuses.opengateway.accounts = [...statuses.opengateway.accounts, {
                key: 'og-manual', account: payload.label ?? 'manual-key', isDefault: false,
              }];
            }
            value = { ok: true };
            break;
          }
          case 'setAccountRotation': {
            writes.push({ method: endpoint, payload: structuredClone(payload) });
            if (payload.provider !== 'opengateway') throw Error('unexpected rotation provider ' + payload.provider);
            statuses.opengateway.rotationAllowed = payload.value === true;
            value = { ok: true, rotationAllowed: statuses.opengateway.rotationAllowed };
            break;
          }
          case 'servingAccount':
            value = { account: null };
            break;
          case 'proxyGet':
            value = { enabled: false, url: '', bypass: [] };
            break;
          default:
            unexpected.push(endpoint);
            throw Error('unexpected RPC ' + endpoint);
        }
        return { ok: true, value: structuredClone(value) };
      },
    },
  };

  const entries = new Map(), dict = new Map();
  const locale = {
    register(ns, d) { dict.set(ns, d.en); return () => dict.delete(ns); },
    bind: (ns) => (key, args = {}) => String(dict.get(ns)?.[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => args[k] ?? `{${k}}`),
    resolveText: (v) => v, subscribe: () => () => {}, getSnapshot: () => 'en',
  };
  const currents = {
    's-og': { provider: 'spig-opengateway', model: 'deepseek/demo' },
    's-models': { provider: 'opengateway', model: 'deepseek/demo' },
  };
  const ctxFor = (cleanups = []) => {
    const slots = {
      inject(_name, fn) { fn(); },
      register(entry, C) { const id = `${entry.name}#${entry.id ?? entry.key}`; entries.set(id, { entry, C }); cleanups.push(() => entries.delete(id)); },
    };
    return {
      slots, locale,
      get: (key) => ({
        locale, connection,
        modelDirectories: { directoryFor: (sid) => ({ load: async () => ({ current: currents[sid] }) }) },
      }[key]),
      on: () => () => {},
      effect(fn) { const off = fn(); if (typeof off === 'function') cleanups.push(off); },
      inject: () => {},
      plugin(def) { const own = []; def.apply(ctxFor(own)); return { dispose: () => own.reverse().forEach((fn) => fn()) }; },
    };
  };

  const wait = async (fn, label) => {
    for (let i = 0; i < 500; i++) {
      const v = fn();
      if (v) return v;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw Error(label + '; settings=' + document.querySelector('main').innerText.slice(0, 2000));
  };
  const assert = (value, label) => { if (!value) throw Error(label); };
  const typeInput = (input, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const categoryTabs = () => [...document.querySelectorAll('[role="tablist"][aria-label="Subscription providers"] button[role="tab"]')];
  const providerTablistLabel = () => document.querySelector('[role="tablist"][aria-label="Direct"], [role="tablist"][aria-label="Providers"]')?.getAttribute('aria-label');
  const providerTabs = () => [...document.querySelectorAll('[role="tablist"][aria-label="Providers"] button[role="tab"]')];
  const panel = (id) => document.querySelector(`[role="tabpanel"][data-subscription-provider="${id}"]`);
  const visiblePanel = (id) => { const p = panel(id); return p && !p.hidden ? p : null; };

  window.subscriptionsFactory(require).apply(ctxFor());
  const settingsEntry = entries.get('settings.section#subscriptions');
  const badgeEntry = entries.get('conversation.composer.dock#subscription-usage');
  assert(settingsEntry, 'settings.section subscriptions slot');
  assert(badgeEntry, 'conversation.composer.dock subscription-usage slot');
  const Settings = settingsEntry.C, Badge = badgeEntry.C;
  const settingsInjected = settingsEntry.entry.inject();

  const ReactDOMClient = require('react-dom/client');
  const flushSync = require('react-dom').flushSync;
  const settingsRoot = ReactDOMClient.createRoot(document.querySelector('main'));
  flushSync(() => settingsRoot.render(React.createElement(Settings, settingsInjected)));
  await wait(() => document.querySelector('.dsh-subscriptions-settings'), 'settings mounted');
  await wait(() => categoryTabs().length === 2, 'category tabs');

  categoryTabs()[1].click();
  await wait(() => providerTablistLabel() === 'Providers', 'Providers category');
  const tabs = providerTabs();
  const labels = tabs.map((tab) => tab.textContent.replace(/●|○/g, '').trim());
  assert(JSON.stringify(labels) === JSON.stringify(['CommandCode', 'OpenCode', 'OpenGateway']),
    'Providers order/labels, got ' + JSON.stringify(labels));
  tabs[2].click();
  await wait(() => visiblePanel('opengateway'), 'OpenGateway panel');

  const buttonTexts = () => [...visiblePanel('opengateway').querySelectorAll('button')].map((button) => button.textContent.trim());
  assert(!buttonTexts().includes('Log in'), 'OpenGateway must not render generic OAuth login');
  assert(!buttonTexts().some((text) => text.includes('Browser authorization')), 'OpenGateway must not expose browser authorization');
  assert(!visiblePanel('opengateway').querySelector('[role="radiogroup"]'), 'OpenGateway must not render a mode selector');
  let useModels = [...visiblePanel('opengateway').querySelectorAll('button')].find((button) => button.textContent.trim() === 'Use key from Models');
  assert(useModels, 'Use key from Models button');

  loginError = 'Models key unavailable';
  useModels.click();
  await wait(() => visiblePanel('opengateway').innerText.includes('Models key unavailable'), 'Models login error surfaced');
  loginError = undefined;
  useModels = [...visiblePanel('opengateway').querySelectorAll('button')].find((button) => button.textContent.trim() === 'Use key from Models');
  assert(useModels, 'Use key from Models button after error');
  useModels.click();
  await wait(() => visiblePanel('opengateway').innerText.includes('models-linked'), 'linked Models account shown');
  assert(writes.filter((write) => write.method === 'login').every((write) => write.payload.provider === 'opengateway' && !('method' in write.payload)),
    'Models login payload must be {provider} without method');
  await wait(() => visiblePanel('opengateway').innerText.includes('Credits: 8.25 USD'), 'credit balance in settings');
  await wait(() => /deepseek\/\*/.test(visiblePanel('opengateway').innerText) && /5 USD remaining/.test(visiblePanel('opengateway').innerText), 'model credits in settings');
  assert(!visiblePanel('opengateway').innerText.includes('No usage windows reported.'), 'empty windows must not mask real OpenGateway data');

  const dock = document.querySelector('#dock');
  const badgeRoots = [];
  const mountBadge = (sessionId) => {
    const host = document.createElement('div');
    host.setAttribute('data-badge-session', sessionId);
    dock.appendChild(host);
    const root = ReactDOMClient.createRoot(host);
    const injected = badgeEntry.entry.inject(sessionId);
    flushSync(() => root.render(React.createElement(Badge, injected)));
    badgeRoots.push(root);
  };
  mountBadge('s-og');
  mountBadge('s-models');
  const pillFor = (sessionId) => document.querySelector(`[data-badge-session="${sessionId}"] button.dsh-subscription-usage-pill`);
  await wait(() => pillFor('s-og'), 'OpenGateway badge pill');
  await wait(() => /OpenGateway/.test(pillFor('s-og').textContent) && /Credits: 8\.25 USD/.test(pillFor('s-og').textContent), 'empty-window credits in badge');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert(!pillFor('s-models'), 'bare Models opengateway route must not show the Subscription badge');
  pillFor('s-og').click();
  await wait(() => document.querySelector('.dsh-subscription-usage-panel'), 'badge panel');
  await wait(() => {
    const text = document.querySelector('.dsh-subscription-usage-panel')?.innerText ?? '';
    return /Credits: 8\.25 USD/.test(text) && /deepseek\/\*/.test(text) && /5 USD remaining/.test(text);
  }, 'empty-window data in badge panel');
  assert(!document.querySelector('.dsh-subscription-usage-panel').innerText.includes('No usage windows reported.'),
    'badge panel must not report empty windows when credits exist');

  ogUsage = {
    ...ogUsage,
    suspended: true,
    windows: [
      { kind: 'weekly', label: 'Weekly', usedPercent: 20, spent: 10, limit: 50, enforcement: 'hard', resetsAt: now + 7 * D },
      { kind: 'other', label: 'Monthly', usedPercent: 10, spent: 5, limit: 100, enforcement: 'soft', resetsAt: now + 30 * D },
      { kind: 'other', label: 'Daily', usedPercent: 50, spent: 5, limit: 10, enforcement: 'hard', resetsAt: now + D },
    ],
    fetchedAt: Date.now(),
  };
  const refresh = [...visiblePanel('opengateway').querySelectorAll('button')].find((button) => button.textContent.trim() === 'Refresh');
  assert(refresh, 'usage refresh button');
  refresh.click();
  await wait(() => /Account suspended/.test(visiblePanel('opengateway').innerText), 'suspended in settings');
  await wait(() => /Spent: 10 USD · Limit: 50 USD/.test(visiblePanel('opengateway').innerText), 'spent/limit in settings');
  await wait(() => ['Daily', 'Weekly', 'Monthly'].every((label) => visiblePanel('opengateway').innerText.includes(label)), 'window labels in settings');
  assert(!visiblePanel('opengateway').innerText.includes('No usage windows reported.'), 'real windows replace the empty message');

  pillFor('s-og').click();
  await wait(() => !document.querySelector('.dsh-subscription-usage-panel'), 'badge panel closed');
  pillFor('s-og').click();
  await wait(() => document.querySelector('.dsh-subscription-usage-panel'), 'badge panel reopened');
  await wait(() => /Account suspended/.test(document.querySelector('.dsh-subscription-usage-panel').innerText), 'suspended in badge panel');
  await wait(() => /Spent: 10 USD · Limit: 50 USD/.test(document.querySelector('.dsh-subscription-usage-panel').innerText), 'spent/limit in badge panel');
  await wait(() => ['Daily', 'Weekly', 'Monthly'].every((label) => document.querySelector('.dsh-subscription-usage-panel').innerText.includes(label)), 'window labels in badge panel');
  await wait(() => /Account suspended/.test(pillFor('s-og').textContent), 'suspended in badge pill');

  const switchFor = () => [...visiblePanel('opengateway').querySelectorAll('button[role="switch"]')]
    .find((button) => button.getAttribute('aria-label') === 'Allow account rotation');
  const rotation = await wait(switchFor, 'OpenGateway rotation switch');
  assert(rotation.getAttribute('aria-checked') === 'false', 'rotation starts off');
  rotation.click();
  await wait(() => writes.some((write) => write.method === 'setAccountRotation' && write.payload.provider === 'opengateway' && write.payload.value === true), 'rotation RPC');
  await wait(() => switchFor()?.getAttribute('aria-checked') === 'true', 'rotation switch on');

  const keyInput = await wait(() => visiblePanel('opengateway').querySelector('input[type="password"]'), 'manual key input');
  const labelInput = visiblePanel('opengateway').querySelector('input[type="text"]');
  assert(labelInput, 'manual label input');
  typeInput(keyInput, 'og-key-123');
  typeInput(labelInput, 'manual-label');
  await wait(() => keyInput.value === 'og-key-123' && labelInput.value === 'manual-label', 'manual key typed');
  const save = [...visiblePanel('opengateway').querySelectorAll('button')].find((button) => button.textContent.trim() === 'Save key');
  assert(save && save.disabled === false, 'manual save enabled without a mode');
  save.click();
  await wait(() => writes.some((write) => write.method === 'loginApiKey'), 'loginApiKey RPC');
  const manual = writes.filter((write) => write.method === 'loginApiKey').pop();
  assert(manual.payload.provider === 'opengateway' && manual.payload.apiKey === 'og-key-123' && manual.payload.label === 'manual-label', 'manual loginApiKey payload');
  assert(!('mode' in manual.payload), 'manual loginApiKey payload has no mode');
  await wait(() => visiblePanel('opengateway').querySelector('input[type="password"]')?.value === '', 'manual key cleared');
  await wait(() => visiblePanel('opengateway').innerText.includes('manual-label'), 'manual account listed');
  assert(![...visiblePanel('opengateway').querySelectorAll('button')].some((button) => button.textContent.trim() === 'Log in'), 'no OAuth login after linking');
  assert(opened === 0, 'OpenGateway must not open a browser authorization window');

  assert(unexpected.length === 0, 'unexpected RPC/channel: ' + unexpected.join(','));
  finish(null);
})().catch((error) => finish(String(error?.stack ?? error)));
