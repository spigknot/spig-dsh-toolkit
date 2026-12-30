import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bundle = readFileSync(join(root, 'components', 'subscriptions', 'lib', 'client.js'), 'utf8');

function mustContain(substr, msg) {
  assert.ok(bundle.includes(substr), msg ?? `bundle must contain ${substr}`);
}
function mustNotContain(substr, msg) {
  assert.ok(!bundle.includes(substr), msg ?? `bundle must not contain ${substr}`);
}

/** Load the pure account-preference helpers from the client bundle region. */
function loadAccountPreferences() {
  const start = bundle.indexOf('//#region src/client/account-preferences.ts');
  const end = bundle.indexOf('//#endregion', start);
  assert.ok(start !== -1 && end > start, 'account-preferences region must exist');
  return new Function(`${bundle.slice(start, end)}
return { reconcileAccountOrder, moveAccountKey, moveAccountKeyTo, parseRotationPercent, rotationPreferencesPayload, mergeLatestAccounts, mergeAccountChanges };`)();
}

describe('subscriptions direct frontend: providers/categories', () => {
  it('keeps six existing in order then commandcode/opencode', () => {
    const order = ['"codex"', '"claude"', '"antigravity"', '"muse"', '"grok"', '"copilot"', '"commandcode"', '"opencode"'];
    let last = -1;
    for (const id of order) {
      const idx = bundle.indexOf(`id: ${id}`);
      assert.ok(idx > last, `${id} in fixed order after previous`);
      last = idx;
    }
  });

  it('Direct = six old, Providers = CommandCode/OpenCode, initial Direct/Codex', () => {
    // six old are direct
    for (const id of ['codex', 'claude', 'antigravity', 'muse', 'grok', 'copilot']) {
      const re = new RegExp(`id: "${id}",\\s*name: "[^"]+",\\s*category: "direct"`);
      assert.ok(re.test(bundle), `${id} must be category direct`);
    }
    // new two are providers
    for (const id of ['commandcode', 'opencode']) {
      const re = new RegExp(`id: "${id}",\\s*name: "[^"]+",\\s*category: "providers"`);
      assert.ok(re.test(bundle), `${id} must be category providers`);
    }
    // primary tabs Direct first, Providers second, Decisions third; initial Direct/Codex
    mustContain('const categoryTabs = ["direct", "providers", "decisions"]');
    mustContain('providerCategoryProviders');
    mustContain('providerCategoryDirect');
    mustContain('providerCategoryDecisions');
    mustContain('function providerCategoryOf');
    mustContain('function providersByCategory');
    mustContain('activeCategory');
    mustContain('visibleProviders');
    mustContain('providersByCategory(cat)[0]');
    // exact labels
    mustContain('providerCategoryDirect: "Direct"');
    mustContain('providerCategoryProviders: "Providers"');
    mustContain('providerCategoryDecisions: "Decisions"');
  });

  it('protects Codex rotation contract exactly', () => {
    mustContain('codexRotationLabel');
    mustContain('setCodexRotation');
    mustContain('"setCodexRotation"');
  });
});

describe('subscriptions direct frontend: badge compositor spig-only', () => {
  it('maps only spig-* to store; bare external never maps', () => {
    mustContain('"spig-commandcode": "commandcode"');
    mustContain('"spig-opencode": "opencode"');
    mustContain('EXTERNAL_BARE_ROUTES');
    mustNotContain('commandcode: "commandcode"');
    mustNotContain('opencode: "opencode"');
    mustContain('function normalizeSubscriptionProvider');
    mustContain('function accountRouteModel');
    mustContain('function composeBadgeLabel');
    mustContain('accountRouteModel(model)');
  });

  it('supports monthly windows without breaking session/weekly', () => {
    mustContain('"monthly"');
    mustContain('usageMonthly');
    mustContain('quotaNotReported');
    mustContain('creditsMonthly');
    mustContain('monthlyCreditBalanceText');
    // nested quota shape alias
    mustContain('monthlyCredits');
    // monthly label has no scope suffix in UI
    mustContain('if (window$1.kind === "monthly") return base;');
  });

  it('monthly with monthlyReported:false and monthlyCredits:0 shows em-dash, never 0', () => {
    const src = bundle.match(/function monthlyCreditBalanceText\(credits, t\) \{[\s\S]*?\n\}/);
    assert.ok(src, 'monthlyCreditBalanceText source found in bundle');
    const formatCreditBalance = (value) => String(value);
    const t = (key, params) => {
      if (key === 'creditsMonthly') return `monthly:${params.balance}`;
      if (key === 'quotaNotReported') return '—';
      if (key === 'quotaUnknown') return '?';
      return key;
    };
    const fn = new Function('formatCreditBalance', 't', `${src[0]}; return monthlyCreditBalanceText;`)(formatCreditBalance, t);
    // contract: monthlyReported false + zero must not simulate zero
    assert.strictEqual(fn({ monthlyCredits: 0, monthlyReported: false }, t), 'monthly:—');
    assert.strictEqual(fn({ monthly: 0, monthlyReported: false }, t), 'monthly:—');
    assert.strictEqual(fn({ monthly: { balance: 0, reported: false } }, t), 'monthly:—');
    // absent monthly renders nothing
    assert.strictEqual(fn({}, t), undefined);
    assert.strictEqual(fn({ monthlyCredits: undefined }, t), undefined);
    // real reported zero still renders zero (never invent, never hide real)
    assert.strictEqual(fn({ monthlyCredits: 0 }, t), 'monthly:0');
  });

  it('monthly window label ignores scope (composer and card)', () => {
    const srcs = [...bundle.matchAll(/function usageWindowLabel\$?1?\(t, window\$1\) \{[\s\S]*?\n\}/g)];
    assert.ok(srcs.length >= 2, 'both card and badge usageWindowLabel found');
    const t = (key) => key;
    for (const [full] of srcs) {
      const fn = new Function('t', `${full}; return ${full.startsWith('function usageWindowLabel$1') ? 'usageWindowLabel$1' : 'usageWindowLabel'};`)(t);
      assert.strictEqual(fn(t, { kind: 'monthly' }), 'usageMonthly');
      assert.strictEqual(fn(t, { kind: 'monthly', scope: 'go' }), 'usageMonthly');
      assert.strictEqual(fn(t, { kind: 'monthly', scope: 'gpt-5' }), 'usageMonthly');
      assert.strictEqual(fn(t, { kind: 'weekly', scope: 'x' }), 'usageWeekly · x');
    }
    // composer badge and settings card both route through monthly-aware paths
    mustContain('monthlyBalance');
    mustContain('compactWindows');
  });

  it('opencode keeps no marketing copy in the provider header', () => {
    assert.ok(!bundle.includes('opencodeHint'), 'the header must show the account count only');
    assert.ok(!bundle.includes('commandcodeHint'), 'the header must show the account count only');
  });
});

describe('subscriptions direct frontend: native UI contas/auth/rotation', () => {
  it('generic rotation reuses rotationAllowed via setAccountRotation', () => {
    mustContain('accountRotationLabel');
    // The switch is label-only: the explanatory paragraph was removed.
    mustNotContain('accountRotationHint');
    mustContain('setAccountRotation');
    mustContain('"setAccountRotation"');
    mustContain('rotationBusy');
    mustContain('status?.rotationAllowed === true');
  });

  it('opencode has 2 modes Go/Zen, inputs and button with real switching', () => {
    mustContain('opencodeGoMode');
    mustContain('opencodeZenMode');
    mustContain('opencodeApiKeyButton');
    mustContain('opencodeApiKeyHint');
    mustContain('opencodeApiKeyPlaceholder');
    mustContain('opencodeApiKeySave');
    mustContain('submitOpencodeKey');
    mustContain('setOpencodeMode');
    mustContain('opencodeKeyValue');
    // shared component, Go/Zen only in OpenCode
    mustContain('function ProviderApiKeyForm');
    mustContain('submitApiKeyFor');
    mustContain('["go", "zen"]');
    // explicit mode: no inferred default, fail closed, save gated
    mustContain('react.useState)("")');
    mustNotContain('opencodeMode === "zen" ? "zen" : "go"');
    mustNotContain('mode ?? "go"');
    mustContain('Choose Go or Zen before saving.');
    mustContain('mode !== "go" && mode !== "zen"');
    // no generic OAuth login for opencode
    mustContain('id !== "opencode"');
  });

  it('commandcode has manual key form plus browser login, same shared handler', () => {
    mustContain('commandcodeApiKeyButton');
    mustContain('commandcodeApiKeyHint');
    mustContain('commandcodeApiKeyPlaceholder');
    mustContain('commandcodeApiKeySave');
    mustContain('submitCommandcodeApiKey');
    mustContain('setCommandcodeApiKeyOpen');
    mustContain('commandcodeApiKeyValue');
    // browser login button still present for commandcode (only opencode excluded)
    mustContain('login(id)');
    // switching tabs never leaks key drafts to the wrong provider
    mustContain('switchProvider');
    mustContain('setMuseApiKeyOpen((open) => id === "muse"');
    mustContain('setCommandcodeApiKeyOpen((open) => id === "commandcode"');
  });

  it('credits stay active for commandcode and opencode on the same surface, never zero-filled', () => {
    // same credit-summary surface for both (no second surface); renders only when reported
    mustContain('id === "commandcode" || id === "opencode" ? creditBalanceText');
    mustContain('id === "commandcode" || id === "opencode" ? monthlyCreditBalanceText');
    mustContain('(id === "commandcode" || id === "opencode") && (balance !== void 0 || monthlyBalance !== void 0)');
    // generic windows + plan + supported:false unavailable also cover commandcode
    mustContain('usage?.plan');
    mustContain('quotaUnsupported');
  });

  it('native controls keep accessibility seats', () => {
    mustContain('role: "switch"');
    mustContain('"aria-checked"');
    mustContain('"aria-label"');
    mustContain('data-provider-category');
    mustContain('role: "tab"');
    mustContain('role: "tabpanel"');
    mustContain('role: "radiogroup"');
  });

  it('direct tabs keep category copy but no per-provider rationale', () => {
    mustContain('providerCategoryDirect');
    mustContain('providerCategoryProviders');
    mustNotContain('directProvidersHint');
    mustNotContain('commandcodeHint');
    mustNotContain('opencodeHint');
    mustContain('允许账号轮换');
    mustContain('直连');
    mustContain('服务商');
  });
});

describe('subscriptions direct frontend: account rotation preferences', () => {
  it('reconciles a pending order with the current accounts', () => {
    const { reconcileAccountOrder } = loadAccountPreferences();
    assert.deepEqual(reconcileAccountOrder(['carol', 'gone', 'alice'], ['alice', 'bob', 'carol']), ['carol', 'alice', 'bob']);
    assert.deepEqual(reconcileAccountOrder(undefined, ['alice', 'bob']), ['alice', 'bob']);
    assert.deepEqual(reconcileAccountOrder(['gone'], ['alice']), ['alice']);
  });

  it('moves one account by keyboard step or drag target, clamping and preserving identity on no-op', () => {
    const { moveAccountKey, moveAccountKeyTo } = loadAccountPreferences();
    const order = ['alice', 'bob', 'carol'];
    assert.deepEqual(moveAccountKey(order, 'bob', -1), ['bob', 'alice', 'carol']);
    assert.deepEqual(moveAccountKey(order, 'alice', -1), order);
    assert.equal(moveAccountKey(order, 'alice', -1), order, 'clamped move keeps the same array');
    assert.deepEqual(moveAccountKey(order, 'carol', 1), order);
    assert.deepEqual(moveAccountKeyTo(order, 'alice', 'carol'), ['bob', 'carol', 'alice']);
    assert.deepEqual(moveAccountKeyTo(order, 'carol', 'alice'), ['carol', 'alice', 'bob']);
    assert.equal(moveAccountKeyTo(order, 'alice', 'missing'), order);
  });

  it('parses only whole percentages inside each field range', () => {
    const { parseRotationPercent } = loadAccountPreferences();
    assert.equal(parseRotationPercent('1', 1), 1);
    assert.equal(parseRotationPercent('100', 1), 100);
    assert.equal(parseRotationPercent('0', 1), undefined);
    assert.equal(parseRotationPercent('101', 1), undefined);
    assert.equal(parseRotationPercent('95', 0), 95);
    assert.equal(parseRotationPercent('0', 0), 0);
    assert.equal(parseRotationPercent('95.5', 0), undefined);
    assert.equal(parseRotationPercent('1e2', 0), undefined);
    assert.equal(parseRotationPercent('', 0), undefined);
  });

  it('sends rotation percentages only while rotation is on', () => {
    const { rotationPreferencesPayload } = loadAccountPreferences();
    assert.deepEqual(rotationPreferencesPayload('opencode', ['alice', 'bob'], false, 80, 70), {
      provider: 'opencode', accountOrder: ['alice', 'bob'],
    });
    assert.deepEqual(rotationPreferencesPayload('opencode', ['alice', 'bob'], true, 80, 70), {
      provider: 'opencode', accountOrder: ['alice', 'bob'], rotationAtPercent: 80, rotationNextMaxPercent: 70,
    });
  });

  it('preserves newer rotation order and limits when the model editor saves', () => {
    const { mergeLatestAccounts } = loadAccountPreferences();
    assert.deepEqual(mergeLatestAccounts({
      visibleModels: ['gpt-5'],
      accountOrder: ['stale'],
      rotationAtPercent: 10,
      rotationNextMaxPercent: 20,
    }, {
      visibleModels: ['gpt-6'],
      accountOrder: ['fresh'],
      rotationAtPercent: 80,
      rotationNextMaxPercent: 70,
    }), {
      visibleModels: ['gpt-5'],
      accountOrder: ['fresh'],
      rotationAtPercent: 80,
      rotationNextMaxPercent: 70,
    });
  });
});

describe('subscriptions direct frontend: rotation order and limit controls', () => {
  const types = readFileSync(join(root, 'components', 'subscriptions', 'lib', 'client', 'SubscriptionsSection.d.ts'), 'utf8');

  it('autosaves the moved keys alone, retains unfinished limits, and supports retry after HTTP 404', async () => {
    const start = bundle.indexOf('function clearRotationFeedback(');
    const end = bundle.indexOf('/** Persist the Codex fast-tier permission', start);
    const state = { statuses: { codex: { accounts: [{key:'a'}, {key:'b'}], rotationAllowed:true } },
      rotationDrafts: { codex: {rotationAtPercent:'', rotationNextMaxPercent:'40'} }, rotationFeedback: {} };
    const writes = [];
    let missing = true;
    const update = key => fn => { state[key] = fn(state[key]); };
    const actions = () => {
      const env = { ...loadAccountPreferences(), ...state, rpc: {}, mountedRef:{current:true}, rotationSaveLocks:{current:new Set()},
        setRotationSaving() {}, setRotationFeedback:update('rotationFeedback'), setRotationDrafts:update('rotationDrafts'),
        setStatuses:update('statuses'), refresh() {}, t:key=>key, messageOf:error=>error.message,
        async callSubscriptionsAuth(_, method, payload) { writes.push({method,payload}); if (missing) throw Error('transport failure: HTTP 404'); } };
      return new Function(...Object.keys(env), `${bundle.slice(start,end)}\nreturn {editRotationDraft, saveRotationPreferences}`)(...Object.values(env));
    };
    await actions().editRotationDraft('codex', {accountOrder:['b','a']});
    assert.deepEqual(writes, [{method:'setRotationPreferences',payload:{provider:'codex',accountOrder:['b','a']}}]);
    assert.equal(state.rotationFeedback.codex.message, 'rotationRestart');
    assert.deepEqual(state.rotationDrafts.codex.accountOrder, ['b','a']);
    missing = false;
    await actions().saveRotationPreferences('codex', state.rotationDrafts.codex.accountOrder);
    assert.deepEqual(state.statuses.codex.accounts.map(a=>a.key), ['b','a']);
    assert.deepEqual(state.rotationDrafts.codex, {rotationAtPercent:'', rotationNextMaxPercent:'40'});
    actions().editRotationDraft('codex', {rotationAtPercent:'80'});
    assert.equal(writes.length, 2);
    await actions().saveRotationPreferences('codex');
    assert.deepEqual(writes[2].payload, {provider:'codex',accountOrder:['b','a'],rotationAtPercent:80,rotationNextMaxPercent:40});
  });

  it('renders per-provider save, order handles and accessible move controls for multi-account providers', () => {
    for (const marker of [
      'setRotationPreferences',
      'rotationPreferencesPayload(',
      'reconcileAccountOrder(rotationDraft.accountOrder',
      'moveAccountKey(orderedKeys',
      'moveAccountKeyTo(orderedKeys',
      'rotationSavingForProvider',
      '"data-account-key"',
      '"data-rotation-save"',
      '"data-rotation-feedback"',
      '"data-rotation-limit"',
      'rotationMoveUp',
      'rotationMoveDown',
    ]) mustContain(marker);
    for (const marker of ['onDragStart', 'onDragOver', 'onDrop', 'draggable:']) mustContain(marker);
    mustContain('orderedAccounts.map((account, accountIndex)');
    mustContain('disabled: rotationSavingForProvider || !rotationDirty || rotationAtInvalid || rotationNextInvalid');
  });

  it('shows the limit fields only while rotation is allowed and keeps the draft across refreshes', () => {
    mustContain('const rotationAllowed = status?.rotationAllowed === true');
    mustContain('const [rotationDrafts, setRotationDrafts] = (0, react.useState)({})');
    mustContain('const [rotationSaving, setRotationSaving] = (0, react.useState)({})');
    mustContain('const [rotationFeedback, setRotationFeedback] = (0, react.useState)({})');
    mustContain('(rotationAllowed || accounts.length > 1) &&');
    mustContain('const orderedKeys = reconcileAccountOrder(rotationDraft.accountOrder, serverAccountKeys)');
    mustContain('rotationAtInvalid');
    mustContain('rotationNextInvalid');
  });

  it('keeps the saved snapshot visible even if the following status reload fails', () => {
    const start = bundle.indexOf('async function saveRotationPreferences(');
    const end = bundle.indexOf('/** Persist the Codex fast-tier permission', start);
    assert.ok(start !== -1 && end > start, 'saveRotationPreferences must exist');
    const source = bundle.slice(start, end);
    assert.match(source, /setStatuses\(\(prev\) =>/u, 'the successful save must apply the order locally');
    assert.match(source, /rotationAtPercent: atPercent/u);
    assert.match(source, /rotationNextMaxPercent: nextMaxPercent/u);
    assert.match(source, /void refresh\(\)/u, 'status is reloaded in the background');
    assert.doesNotMatch(source, /await refresh\(\)/u, 'a failed heavy reload must not erase the saved view');
  });

  it('commits a dragged order only on drop, never while passing over rows', () => {
    const overStart = bundle.indexOf('onDragOver: (event) =>');
    const dropStart = bundle.indexOf('onDrop: (event) =>', overStart);
    const endStart = bundle.indexOf('onDragEnd: () =>', dropStart);
    assert.ok(overStart !== -1 && dropStart > overStart && endStart > dropStart, 'drag handlers must exist');
    const over = bundle.slice(overStart, dropStart);
    const drop = bundle.slice(dropStart, endStart);
    assert.match(over, /event\.preventDefault\(\)/u, 'dragover must allow the drop');
    assert.doesNotMatch(over, /editRotationDraft|moveAccountKeyTo/u, 'dragover must not mutate the pending order');
    assert.match(drop, /moveAccountKeyTo\(orderedKeys, drag\.key, account\.key\)/u, 'drop must compute the committed order');
    assert.match(drop, /editRotationDraft\(id, \{ accountOrder: next \}\)/u, 'drop must commit the new order');
  });

  it('keeps localization in en and zh and exposes the new status fields in the types', () => {
    for (const key of ['rotationOrderHint', 'rotationMoveUp', 'rotationMoveDown', 'rotationAtLabel', 'rotationNextMaxLabel', 'rotationHint', 'rotationSave', 'rotationSaveOrder', 'rotationSaving', 'rotationSaved', 'rotationSaveFailed']) {
      assert.equal(bundle.split(`${key}:`).length - 1, 2, `${key} must exist in en and zh`);
    }
    assert.match(types, /rotationAllowed\?: boolean;/u);
    assert.match(types, /rotationAtPercent\?: number;/u);
    assert.match(types, /rotationNextMaxPercent\?: number;/u);
  });
});
