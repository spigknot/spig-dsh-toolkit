// Browser-only fixture. Real React + real Subscriptions slots, fake offline RPC.
// No network, profile, install or mock DOM: exercises Direct (6) + Providers (3),
// order/labels + real clicks, new key + go/zen (fail-closed explicit), rotation
// toggle via RPC, tab switch without leaking drafts, quotas in Settings + composer
// for spig-* routes, external bare routes hide the Toolkit badge.
(async () => {
  const React = require('react');
  const empty = () => {};
  window.open = () => null;
  try { window.confirm = () => false; } catch {}
  modules['@deepseek-ai/dsh-client-ui-primitives'] = {
    Tooltip: ({ children }) => children,
    useDismissOnOutsidePointer: () => {},
  };

  const now = Date.now();
  const H = 3600_000, D = 24 * H;
  const statuses = {
    codex: { busy: false, accounts: [{ key: 'codex-1', account: 'codex@example.com', isDefault: true, plan: 'pro' }], rotationAllowed: false },
    claude: { busy: false, accounts: [] },
    antigravity: { busy: false, accounts: [] },
    muse: { busy: false, accounts: [] },
    grok: { busy: false, accounts: [] },
    copilot: { busy: false, accounts: [] },
    commandcode: { busy: false, accounts: [{ key: 'cc-1', account: 'alice', isDefault: true, plan: 'team' }], rotationAllowed: false },
    opencode: { busy: false, accounts: [{ key: 'oc-1', account: 'carol', isDefault: true, plan: 'go' }], rotationAllowed: false },
  };
  const usages = {
    'codex:codex-1': {
      windows: [
        { kind: 'session', usedPercent: 25, resetsAt: now + 5 * H },
        { kind: 'weekly', usedPercent: 50, resetsAt: now + 3 * D },
      ],
      credits: { balance: 12.34 },
      plan: 'pro',
    },
    'commandcode:cc-1': {
      windows: [
        { kind: 'session', usedPercent: 25, resetsAt: now + 5 * H },
        { kind: 'weekly', usedPercent: 40, resetsAt: now + 3 * D },
        { kind: 'monthly', usedPercent: 10, resetsAt: now + 20 * D },
      ],
      credits: { balance: 7, monthly: 15 },
      plan: 'team',
    },
    'opencode:oc-1': {
      windows: [
        { kind: 'session', usedPercent: 30, resetsAt: now + 5 * H },
        { kind: 'weekly', usedPercent: 60, resetsAt: now + 3 * D },
        { kind: 'monthly', usedPercent: 20, resetsAt: now + 20 * D },
      ],
      credits: { balance: 5, monthly: 20, monthlyReported: false },
      plan: 'go',
    },
  };
  const writes = [], unexpected = [];
  const connection = { rpc: { async call(path, method, payload) {
    if (path !== '/api') { unexpected.push(path); throw Error('unexpected channel ' + path); }
    if (window.toolkitFactory && method === 'spig-toolkit.status') return { ok: true, value: { components: [{ id: 'subscriptions', active: true, enabled: true }] } };
    const endpoint = method.startsWith('subscriptions-auth.') ? method.slice('subscriptions-auth.'.length) : null;
    if (!endpoint) { unexpected.push(method); throw Error('unexpected method ' + method); }
    let value;
    switch (endpoint) {
      case 'servingAccount': value = { account: statuses[payload.provider]?.serving ?? null }; break;
      case 'statusAccounts':
      case 'status':
        value = { providers: structuredClone(statuses) };
        break;
      case 'usage': {
        const key = `${payload.provider}:${payload.account}`;
        const found = usages[key];
        if (!found) throw Error('no quota for ' + key);
        value = structuredClone(found);
        break;
      }
      case 'loginApiKey': {
        writes.push({ method: endpoint, payload: structuredClone(payload) });
        const { provider, apiKey, label, mode } = payload;
        if (provider === 'opencode' && mode !== 'go' && mode !== 'zen') throw Error('opencode mode must be explicit go|zen');
        const st = statuses[provider];
        if (!st) throw Error('unknown provider ' + provider);
        const key = `${provider}-new-${writes.length}`;
        st.accounts = [...st.accounts, { key, account: label || String(apiKey).slice(0, 8), isDefault: st.accounts.length === 0 }];
        usages[`${provider}:${key}`] = {
          windows: [{ kind: 'session', usedPercent: 5, resetsAt: Date.now() + H }],
          credits: provider === 'opencode' ? { balance: 1, monthly: 2 } : { balance: 1 },
        };
        value = { ok: true };
        break;
      }
      case 'setAccountRotation': {
        writes.push({ method: endpoint, payload: structuredClone(payload) });
        statuses[payload.provider].rotationAllowed = payload.value === true;
        value = { ok: true, rotationAllowed: statuses[payload.provider].rotationAllowed };
        break;
      }
      case 'setCodexRotation': {
        writes.push({ method: endpoint, payload: structuredClone(payload) });
        statuses.codex.rotationAllowed = payload.value === true;
        value = { ok: true, rotationAllowed: statuses.codex.rotationAllowed };
        break;
      }
      case 'proxyGet':
        value = { enabled: false, url: '', bypass: [] };
        break;
      case 'decisionPriority': {
        const available = ['typesafe', 'aistudio', 'liquid'].filter((id) => (statuses[id]?.accounts?.length ?? 0) > 0);
        const defaults = { typesafe: 'jev-latest', aistudio: 'gemini-decision-2', liquid: 'd1' };
        const names = { typesafe: 'TypeSafe Jev', aistudio: 'Google AI Studio', liquid: 'Liquid AI' };
        value = {
          entries: available.map((id, i) => ({
            provider: id,
            name: names[id],
            model: defaults[id],
            priority: i + 1,
            models: [{ id: defaults[id], name: defaults[id] }],
          })),
          saved: [],
        };
        break;
      }
      case 'setDecisionPriority': {
        writes.push({ method: endpoint, payload: structuredClone(payload) });
        const names = { typesafe: 'TypeSafe Jev', aistudio: 'Google AI Studio', liquid: 'Liquid AI' };
        value = {
          entries: (payload.entries ?? []).map((entry, i) => ({
            provider: entry.provider,
            name: names[entry.provider] ?? entry.provider,
            model: entry.model,
            priority: i + 1,
            models: [{ id: entry.model, name: entry.model }],
          })),
          saved: payload.entries ?? [],
        };
        break;
      }
      default:
        unexpected.push(endpoint); throw Error('unexpected RPC ' + endpoint);
    }
    return { ok: true, value: structuredClone(value) };
  } } };

  const entries = new Map(), dict = new Map();
  const locale = {
    register(ns, d) { dict.set(ns, d.en); return () => dict.delete(ns); },
    bind: (ns) => (key, args = {}) => String(dict.get(ns)?.[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => args[k] ?? `{${k}}`),
    resolveText: (v) => v, subscribe: () => empty, getSnapshot: () => 'en',
  };
  const currents = {
    's-spig-opencode': { provider: 'spig-opencode', model: 'go/gpt-5' },
    's-spig-commandcode': { provider: 'spig-commandcode', model: 'cmd-model' },
    's-bare-commandcode': { provider: 'commandcode', model: 'cmd-model' },
    's-external-go': { provider: 'dsh-opencode-go', model: 'go/gpt-5' },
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
      on: () => empty,
      effect(fn) { const off = fn(); if (typeof off === 'function') cleanups.push(off); },
      inject: () => {},
      plugin(def) { const own = []; def.apply(ctxFor(own)); return { dispose: () => own.reverse().forEach((fn) => fn()) }; },
    };
  };

  const wait = async (fn, label) => {
    for (let i = 0; i < 250; i++) {
      const v = fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 20));
    }
    const full = document.querySelector('main').innerText;
    throw Error(label + '; switches=' + [...document.querySelectorAll('button[role="switch"]')].map((b) => `${b.getAttribute('aria-label')}:${b.getAttribute('aria-checked')}:${b.disabled}:${b.isConnected}:${!!b.closest('[hidden]')}`).join('|') + '; view: ' + full.slice(0, 3000));
  };
  const assert = (v, label) => { if (!v) throw Error(label); };
  const typeInput = (input, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const categoryTabs = () => [...document.querySelectorAll('[role="tablist"][aria-label="Subscription providers"] button[role="tab"]')];
  const providerTabs = () => {
    const lists = [...document.querySelectorAll('[role="tablist"][aria-label="Direct"], [role="tablist"][aria-label="Providers"], [role="tablist"][aria-label="Decisions"]')];
    return lists.flatMap((list) => [...list.querySelectorAll('button[role="tab"]')]);
  };
  const providerTablistLabel = () => document.querySelector('[role="tablist"][aria-label="Direct"], [role="tablist"][aria-label="Providers"], [role="tablist"][aria-label="Decisions"]')?.getAttribute('aria-label');
  const panel = (id) => document.querySelector(`[role="tabpanel"][data-subscription-provider="${id}"]`);
  const visiblePanel = (id) => { const p = panel(id); return p && !p.hidden ? p : null; };

  (window.toolkitFactory ?? window.subscriptionsFactory)(require).apply(ctxFor());
  let settingsEntry;
  if (window.toolkitFactory) {
    const controller = entries.get('plugins.bundle.config#spig-dsh-toolkit').entry.inject().controller;
    const tab = await wait(() => controller.settingsTabs.getSnapshot().find(item => item.id === 'subscriptions'), 'Subscriptions tab in Toolkit');
    assert(entries.has('settings.section#spig-toolkit') && !entries.has('settings.section#subscriptions'), 'one unified settings section');
    settingsEntry = { entry: tab, C: tab.component };
  } else {
    settingsEntry = entries.get('settings.section#subscriptions');
    assert(settingsEntry, 'settings.section subscriptions slot');
  }
  const badgeEntry = entries.get('conversation.composer.dock#subscription-usage');
  assert(badgeEntry, 'conversation.composer.dock subscription-usage slot');
  const Settings = settingsEntry.C, Badge = badgeEntry.C;
  const settingsInjected = settingsEntry.entry.inject();
  const t = settingsInjected.t;

  const ReactDOMClient = require('react-dom/client');
  const flushSync = require('react-dom').flushSync;
  let settingsRoot;
  const mountSettings = () => {
    if (settingsRoot) settingsRoot.unmount();
    settingsRoot = ReactDOMClient.createRoot(document.querySelector('main'));
    flushSync(() => settingsRoot.render(React.createElement(Settings, settingsInjected)));
  };
  mountSettings();
  await wait(() => document.querySelector('.dsh-subscriptions-settings'), 'settings mounted');
  await wait(() => categoryTabs().length === 3, 'category tabs');
  const cats = categoryTabs();
  assert(cats[0].textContent.trim() === 'Direct' && cats[1].textContent.trim() === 'Providers' && cats[2].textContent.trim() === 'Decisions', 'category order Direct, Providers, Decisions, got ' + cats.map((b) => b.textContent.trim()).join(','));
  assert(providerTablistLabel() === 'Direct', 'initial provider tablist is Direct');
  let tabs = providerTabs();
  const directLabels = tabs.map((b) => b.textContent.replace(/●|○/g, '').trim());
  assert(JSON.stringify(directLabels) === JSON.stringify(['Codex', 'Claude', 'Antigravity', 'Muse', 'Grok', 'Copilot']), 'Direct order/labels, got ' + JSON.stringify(directLabels));
  assert(tabs[0].getAttribute('aria-selected') === 'true', 'initial Direct/Codex selected');
  assert(visiblePanel('codex'), 'initial Codex panel visible');

  // Real click: Decisions category -> TypeSafe Jev / Google AI Studio / Liquid AI + priority card.
  cats[2].click();
  await wait(() => providerTablistLabel() === 'Decisions', 'Decisions tablist after category click');
  tabs = providerTabs();
  const decisionLabels = tabs.map((b) => b.textContent.replace(/●|○/g, '').trim());
  assert(JSON.stringify(decisionLabels) === JSON.stringify(['TypeSafe Jev', 'Google AI Studio', 'Liquid AI']), 'Decisions order/labels, got ' + JSON.stringify(decisionLabels));
  assert(visiblePanel('typesafe'), 'TypeSafe panel visible after Decisions click');
  const priorityCard = await wait(() => document.querySelector('[data-decision-priority]'), 'decision priority card visible');
  assert(priorityCard.querySelectorAll('[data-decision-priority-provider]').length === 0, 'no unconfigured decision providers in priority selector');

  // Real click: Providers category -> CommandCode/OpenCode, then OpenCode tab.
  cats[1].click();
  await wait(() => providerTablistLabel() === 'Providers', 'Providers tablist after category click');
  tabs = providerTabs();
  const providerLabels = tabs.map((b) => b.textContent.replace(/●|○/g, '').trim());
  assert(JSON.stringify(providerLabels) === JSON.stringify(['CommandCode', 'OpenCode', 'OpenGateway']), 'Providers order/labels, got ' + JSON.stringify(providerLabels));
  assert(tabs[0].getAttribute('aria-selected') === 'true', 'Providers defaults to CommandCode');
  assert(visiblePanel('commandcode'), 'CommandCode panel visible after category click');
  tabs[1].click();
  await wait(() => visiblePanel('opencode'), 'OpenCode panel visible after real tab click');
  assert(tabs[1].getAttribute('aria-selected') === 'true', 'OpenCode tab selected');
  assert(panel('commandcode').hidden === true, 'CommandCode panel hidden when OpenCode active');

  // OpenCode explicit go/zen + new key (fail-closed: no initial selection, Save disabled).
  const opaguard = visiblePanel('opencode');
  const radio = await wait(() => opaguard.querySelector('[role="radiogroup"]'), 'opencode radiogroup');
  const goBtn = [...radio.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Go');
  const zenBtn = [...radio.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Zen');
  assert(goBtn && zenBtn, 'Go/Zen buttons');
  assert(goBtn.getAttribute('aria-pressed') === 'false' && zenBtn.getAttribute('aria-pressed') === 'false', 'opencode starts with no mode pressed (fail-closed)');
  const keyInput = opaguard.querySelector('input[type="password"]');
  const labelInput = opaguard.querySelector('input[type="text"]');
  const saveBtn = [...opaguard.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save key');
  assert(keyInput && labelInput && saveBtn, 'opencode key/label/save');
  typeInput(keyInput, 'go-key-123');
  typeInput(labelInput, 'Go');
  await wait(() => keyInput.value === 'go-key-123', 'go key typed');
  assert(saveBtn.disabled === true, 'Save stays disabled until a mode is chosen');
  goBtn.click();
  await wait(() => goBtn.getAttribute('aria-pressed') === 'true', 'Go pressed after click');
  assert(zenBtn.getAttribute('aria-pressed') === 'false', 'Zen stays unpressed');
  await wait(() => saveBtn.disabled === false, 'Save enabled after Go + key');
  const writesBeforeGo = writes.length;
  saveBtn.click();
  await wait(() => writes.length === writesBeforeGo + 1, 'loginApiKey go RPC');
  assert(writes[writes.length - 1].method === 'loginApiKey', 'go write is loginApiKey');
  assert(writes[writes.length - 1].payload.provider === 'opencode' && writes[writes.length - 1].payload.mode === 'go' && writes[writes.length - 1].payload.apiKey === 'go-key-123', 'go payload has explicit mode + key');
  await wait(() => opaguard.querySelector('input[type="password"]')?.value === '', 'opencode key clears after save');

  zenBtn.click();
  await wait(() => zenBtn.getAttribute('aria-pressed') === 'true' && goBtn.getAttribute('aria-pressed') === 'false', 'Zen pressed after click');
  const keyInput2 = await wait(() => opaguard.querySelector('input[type="password"]'), 'opencode key input again');
  typeInput(keyInput2, 'zen-key-456');
  const saveBtn2 = [...opaguard.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save key');
  await wait(() => saveBtn2.disabled === false, 'Save enabled for Zen');
  const writesBeforeZen = writes.length;
  saveBtn2.click();
  await wait(() => writes.length === writesBeforeZen + 1, 'loginApiKey zen RPC');
  assert(writes[writes.length - 1].payload.mode === 'zen' && writes[writes.length - 1].payload.apiKey === 'zen-key-456', 'zen payload');

  // Rotation toggle via RPC (opencode generic switch, Codex contract preserved elsewhere).
  const ocRotPanel = await wait(() => visiblePanel('opencode'), 'opencode panel for rotation');
  const rotSwitch = await wait(() => [...ocRotPanel.querySelectorAll('button[role="switch"]')].find((b) => b.getAttribute('aria-label') === 'Allow account rotation'), 'opencode rotation switch');
  assert(rotSwitch.getAttribute('aria-checked') === 'false', 'rotation starts off');
  assert(rotSwitch.disabled === false, 'rotation switch enabled');
  const rotWrites = writes.length;
  rotSwitch.click();
  await wait(() => writes.slice(rotWrites).some((w) => w.method === 'setAccountRotation'), 'setAccountRotation RPC');
  assert(writes[writes.length - 1].payload.provider === 'opencode' && writes[writes.length - 1].payload.value === true, 'rotation payload');
  await wait(() => [...visiblePanel('opencode').querySelectorAll('button[role="switch"]')].find((b) => b.getAttribute('aria-label') === 'Allow account rotation')?.getAttribute('aria-checked') === 'true', 'rotation switch on after RPC');

  // Draft isolation: commandcode draft must never leak into opencode.
  const providersCat = categoryTabs();
  providersCat[1].click();
  await wait(() => visiblePanel('commandcode') || visiblePanel('opencode'), 'providers visible');
  [...document.querySelectorAll('[role="tablist"][aria-label="Providers"] button[role="tab"]')].find((b) => b.textContent.includes('CommandCode')).click();
  const ccPanel = await wait(() => visiblePanel('commandcode'), 'commandcode panel');
  const ccToggle = [...ccPanel.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Use API key');
  assert(ccToggle, 'commandcode Use API key toggle');
  ccToggle.click();
  const ccKey = await wait(() => ccPanel.querySelector('input[type="password"]'), 'commandcode key input');
  typeInput(ccKey, 'cc-draft-xyz');
  await wait(() => ccKey.value === 'cc-draft-xyz', 'commandcode draft typed');
  const writesBeforeSwitch = writes.length;
  [...document.querySelectorAll('[role="tablist"][aria-label="Providers"] button[role="tab"]')].find((b) => b.textContent.includes('OpenCode')).click();
  const opAgain = await wait(() => visiblePanel('opencode'), 'back to opencode');
  assert(opAgain.querySelector('input[type="password"]')?.value !== 'cc-draft-xyz', 'commandcode draft never leaks into opencode');
  assert(writes.length === writesBeforeSwitch, 'tab switch writes nothing');
  [...document.querySelectorAll('[role="tablist"][aria-label="Providers"] button[role="tab"]')].find((b) => b.textContent.includes('CommandCode')).click();
  const ccAgain = await wait(() => visiblePanel('commandcode'), 'back to commandcode');
  assert(!ccAgain.querySelector('input[type="password"]'), 'commandcode form closed after tab switch (no stale draft visible)');

  // Quotas in Settings for spig-* routes (session/weekly/monthly + monthly credit lines).
  [...document.querySelectorAll('[role="tablist"][aria-label="Providers"] button[role="tab"]')].find((b) => b.textContent.includes('CommandCode')).click();
  const ccQuota = await wait(() => visiblePanel('commandcode'), 'commandcode quota panel');
  await wait(() => /25% used/.test(ccQuota.innerText), 'commandcode session quota in Settings');
  assert(/Weekly/.test(ccQuota.innerText) && /Monthly/.test(ccQuota.innerText), 'commandcode weekly+monthly windows');
  assert(/Credits \(monthly\)/.test(ccQuota.innerText), 'commandcode monthly credit line');
  [...document.querySelectorAll('[role="tablist"][aria-label="Providers"] button[role="tab"]')].find((b) => b.textContent.includes('OpenCode')).click();
  const ocQuota = await wait(() => visiblePanel('opencode'), 'opencode quota panel');
  await wait(() => /30% used/.test(ocQuota.innerText), 'opencode session quota in Settings');
  assert(/Monthly/.test(ocQuota.innerText), 'opencode monthly window without scope');
  assert(/Credits \(monthly\): —/.test(ocQuota.innerText), 'opencode monthlyReported:false renders em-dash, got ' + ocQuota.innerText.slice(0, 400));

  // Composer badges for spig-* routes; external bare routes hide the Toolkit badge.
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
  ['s-spig-opencode', 's-spig-commandcode', 's-bare-commandcode', 's-external-go'].forEach(mountBadge);
  const pillFor = (sid) => document.querySelector(`[data-badge-session="${sid}"] button.dsh-subscription-usage-pill`);
  await wait(() => pillFor('s-spig-opencode') && /OpenCode/.test(pillFor('s-spig-opencode').textContent), 'spig-opencode badge pill');
  assert(/30% used \/ 60% used/.test(pillFor('s-spig-opencode').textContent), 'spig-opencode pill shows default account quota after two new keys, got ' + pillFor('s-spig-opencode').textContent);
  await wait(() => pillFor('s-spig-commandcode') && /CommandCode/.test(pillFor('s-spig-commandcode').textContent), 'spig-commandcode badge pill');
  assert(/25% used/.test(pillFor('s-spig-commandcode').textContent), 'spig-commandcode pill quota');
  await new Promise((r) => setTimeout(r, 1200));
  assert(!pillFor('s-bare-commandcode'), 'bare commandcode shows no Toolkit badge');
  assert(!pillFor('s-external-go'), 'external dsh-opencode-go shows no Toolkit badge');

  // Keep both views open while the host confirms a switch past a skipped account.
  const [old, skipped, serving] = statuses.opencode.accounts;
  const namesInBadge = () => [...document.querySelectorAll('.dsh-subscription-usage-panel section:first-of-type span[title]')]
    .map(node => node.title).filter(title => statuses.opencode.accounts.some(a => a.account === title));
  const keysInSettings = () => [...ocQuota.querySelectorAll('[data-account-key]')].map(row => row.dataset.accountKey);
  pillFor('s-spig-opencode').click();
  await wait(() => namesInBadge().length === 3, 'open all three accounts in composer');
  const draft = ocQuota.querySelector('[data-rotation-limit="at"]');
  typeInput(draft, '77');
  statuses.opencode.accounts = [serving, skipped, old];
  statuses.opencode.serving = serving.key;
  await wait(() => keysInSettings().join() === [serving.key, skipped.key, old.key].join(), 'Settings follows a live rotation');
  await wait(() => namesInBadge().join() === [serving.account, skipped.account, old.account].join(), 'composer follows the same rotation instead of sorting the default first');
  assert(draft.value === '77', 'rotation keeps an unfinished limit edit');
  assert(ocQuota.querySelector(`[data-account-key="${old.key}"]`).textContent.includes('★'), 'the former account keeps the default star');
  assert(unexpected.length === 0, 'unexpected RPC/channel: ' + unexpected.join(','));
  finish(null);
})().catch((error) => finish(String(error?.stack ?? error)));
