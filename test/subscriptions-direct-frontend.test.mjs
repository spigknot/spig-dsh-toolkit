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
    // primary tabs Direct first, initial Direct/Codex
    mustContain('const categoryTabs = ["direct", "providers"]');
    mustContain('providerCategoryProviders');
    mustContain('providerCategoryDirect');
    mustContain('function providerCategoryOf');
    mustContain('function providersByCategory');
    mustContain('activeCategory');
    mustContain('visibleProviders');
    mustContain('providersByCategory(cat)[0]');
    // exact labels
    mustContain('providerCategoryDirect: "Direct"');
    mustContain('providerCategoryProviders: "Providers"');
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
