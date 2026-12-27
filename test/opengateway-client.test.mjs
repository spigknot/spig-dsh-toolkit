/**
 * OpenGateway browser-client contract.
 *
 * The browser build consumes `components/subscriptions/lib/client.js` (the
 * versioned bundle), not the extracted `lib/client/*.js` siblings. These tests
 * read and execute the real bundle regions: provider metadata, isolated
 * `spig-*` route alias, copy dictionaries and the usage helpers that keep
 * real OpenGateway data visible when no spending windows were reported.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const bundle = readFileSync(new URL('../components/subscriptions/lib/client.js', import.meta.url), 'utf8');

function regionSource(name) {
	const marker = `//#region ${name}`;
	const start = bundle.indexOf(marker);
	assert.notEqual(start, -1, `bundle region ${name} must exist`);
	const end = bundle.indexOf('//#endregion', start);
	assert.notEqual(end, -1, `bundle region ${name} must have a closing //#endregion`);
	return bundle.slice(start + marker.length, end);
}

function functionSource(name) {
	const marker = `function ${name}(`;
	const start = bundle.indexOf(marker);
	assert.notEqual(start, -1, `function ${name} must exist in the client bundle`);
	const end = bundle.indexOf('\n}', start);
	assert.notEqual(end, -1, `function ${name} must close at column 0`);
	return bundle.slice(start, end + 2);
}

function evaluatedFunction(name, parameters = []) {
	return new Function(...parameters, `${functionSource(name)}\nreturn ${name};`)(...parameters.map(() => undefined));
}

function providerList() {
	const start = bundle.indexOf('const PROVIDERS = [');
	assert.notEqual(start, -1, 'PROVIDERS literal must exist in SubscriptionsSection');
	const end = bundle.indexOf('\n];', start);
	assert.notEqual(end, -1, 'PROVIDERS literal must close');
	return new Function(`${bundle.slice(start, end + 3)}\nreturn PROVIDERS;`)();
}

function dictionary(name) {
	const start = bundle.indexOf(`const ${name} = {`);
	assert.notEqual(start, -1, `${name} dictionary must exist`);
	const end = bundle.indexOf('\n};', start);
	assert.notEqual(end, -1, `${name} dictionary must close`);
	return new Function(`${bundle.slice(start, end + 3)}\nreturn ${name};`)();
}

function badgeProviderTools() {
	const normalize = functionSource('normalizeSubscriptionProvider');
	const start = bundle.indexOf('const PROVIDER_NAMES = {');
	assert.notEqual(start, -1, 'badge provider constants must exist');
	const end = bundle.indexOf(normalize) + normalize.length;
	const source = bundle.slice(start, end);
	return new Function(`${source}
return { PROVIDER_NAMES, PROVIDER_ROUTE_ALIASES, EXTERNAL_BARE_ROUTES, accountRouteModel, normalizeSubscriptionProvider };`)();
}

const quota = (() => {
	const source = regionSource('src/client/quota-display.tsx');
	return new Function('react', 'react_jsx_runtime', `${source}
return {
	formatCreditBalance,
	creditBalanceText,
	creditBalanceUsdText,
	hasOpenGatewayUsageData,
	windowSpentLimitText,
	modelCreditRows,
	modelCreditTexts,
	modelCreditCountText,
	quotaUnavailableText,
	usageFreshnessText
};`)({ useState: () => [], useEffect: () => {} }, { jsx: () => null });
})();

const en = dictionary('en');
const zh = dictionary('zh');

function translate(key, params = {}) {
	return String(en[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? `{${name}}`));
}

test('OpenGateway is a Providers card after OpenCode', () => {
	const providers = providerList();
	assert.deepEqual(providers.map((provider) => provider.id), [
		'codex', 'claude', 'antigravity', 'muse', 'grok', 'copilot', 'typesafe', 'aistudio', 'liquid', 'commandcode', 'opencode', 'opengateway',
	]);
	assert.deepEqual(providers.find((provider) => provider.id === 'opengateway'), {
		id: 'opengateway',
		name: 'OpenGateway',
		category: 'providers',
	});
});

test('OpenGateway maps only the isolated spig-opengateway route', () => {
	const tools = badgeProviderTools();
	assert.equal(tools.PROVIDER_NAMES.opengateway, 'OpenGateway');
	assert.equal(tools.PROVIDER_ROUTE_ALIASES['spig-opengateway'], 'opengateway');
	assert.equal(tools.normalizeSubscriptionProvider('spig-opengateway'), 'opengateway');
	assert.equal(tools.normalizeSubscriptionProvider('spig-opengateway~account:two:model'), 'opengateway');
	assert.equal(tools.normalizeSubscriptionProvider('opengateway'), undefined);
	assert.equal(tools.normalizeSubscriptionProvider('opengateway~account:one:model'), undefined);
	assert.ok(tools.EXTERNAL_BARE_ROUTES.has('opengateway'));
	assert.equal(tools.normalizeSubscriptionProvider('spig-opencode'), 'opencode');
});

test('OpenGateway copy exists in English and Chinese, including Use key from Models', () => {
	const keys = [
		'opengatewayApiKeyButton',
		'opengatewayApiKeyHint',
		'opengatewayApiKeyPlaceholder',
		'opengatewayApiKeyLabelPlaceholder',
		'opengatewayApiKeySave',
		'opengatewayApiKeySaving',
		'opengatewayUseModelsKey',
		'opengatewayUseModelsKeySaving',
		'creditsBalanceUsd',
		'usageSuspended',
		'usageWindowSpentLimit',
		'usageWindowSpent',
		'usageWindowLimit',
		'usageModelCredits',
		'usageModelCreditsRemaining',
		'usageModelCreditsExpires',
		'usageModelCreditOne',
		'usageModelCreditMany',
	];
	for (const key of keys) {
		assert.equal(typeof en[key], 'string', `en.${key}`);
		assert.equal(typeof zh[key], 'string', `zh.${key}`);
	}
	assert.equal(en.opengatewayUseModelsKey, 'Use key from Models');
	assert.match(zh.opengatewayUseModelsKey, /Models/u);
	assert.match(zh.opengatewayUseModelsKey, /密钥/u);
	assert.equal(zh.opengatewayUseModelsKeySaving, '导入中…');
});

test('OpenGateway helpers format USD balance, window spent/limit, model credits and suspended data', () => {
	assert.equal(quota.creditBalanceUsdText({ balance: '8.25' }, translate), 'Credits: 8.25 USD');
	assert.equal(quota.creditBalanceUsdText({ balance: '8.250' }, translate), 'Credits: 8.25 USD');
	assert.equal(quota.creditBalanceUsdText({ balance: '0' }, translate), 'Credits: 0 USD');
	assert.equal(quota.creditBalanceUsdText(undefined, translate), undefined);

	assert.equal(
		quota.windowSpentLimitText(translate, { spent: 10.2, limit: 50 }),
		'Spent: 10.2 USD · Limit: 50 USD',
	);
	assert.equal(quota.windowSpentLimitText(translate, { spent: 10.2 }), 'Spent: 10.2 USD');
	assert.equal(quota.windowSpentLimitText(translate, { limit: 50 }), 'Limit: 50 USD');
	assert.equal(quota.windowSpentLimitText(translate, {}), undefined);

	const expiresAt = Date.UTC(2027, 0, 1);
	const modelCredits = [{ models: ['deepseek/*', 'deepseek/demo'], remaining: 5, expiresAt }];
	assert.equal(quota.modelCreditRows({ modelCredits }).length, 1);
	assert.equal(quota.modelCreditCountText({ modelCredits }, translate), '1 model credit');
	assert.equal(
		quota.modelCreditCountText({ modelCredits: [...modelCredits, ...modelCredits] }, translate),
		'2 model credits',
	);
	const [line] = quota.modelCreditTexts({ modelCredits }, translate);
	assert.match(line, /^Model credits: deepseek\/\*, deepseek\/demo · 5 USD remaining · expires /u);
	assert.equal(quota.modelCreditCountText({}, translate), undefined);

	assert.equal(quota.hasOpenGatewayUsageData({ windows: [], credits: { balance: '8.25' } }), true);
	assert.equal(quota.hasOpenGatewayUsageData({ windows: [], suspended: true }), true);
	assert.equal(quota.hasOpenGatewayUsageData({ windows: [], modelCredits }), true);
	assert.equal(quota.hasOpenGatewayUsageData({ windows: [] }), false);
});

test('OpenGateway real data suppresses the empty-windows message without masking failures', () => {
	const usage = { windows: [], credits: { balance: '8.25' }, fetchedAt: Date.UTC(2027, 0, 1) };
	assert.equal(quota.quotaUnavailableText(usage, false, translate), 'No usage windows reported.');
	assert.equal(quota.quotaUnavailableText(usage, false, translate, true), undefined);
	assert.equal(quota.quotaUnavailableText(usage, true, translate, true), 'Quota refresh failed; no previous quota data is available.');
	const text = quota.usageFreshnessText(usage, false, translate, Date.UTC(2027, 0, 1) + 1000, true);
	assert.match(text, /^Fetched: /u);
	assert.doesNotMatch(text, /No usage windows reported/u);
});

test('OpenGateway window labels prefer the reported label and keep Daily before Weekly/Monthly', () => {
	const sectionLabel = new Function('t', `${functionSource('usageWindowLabel$1')}\nreturn usageWindowLabel$1;`)((key) => key);
	const badgeLabel = new Function('t', `${functionSource('usageWindowLabel')}\nreturn usageWindowLabel;`)((key) => key);
	assert.equal(sectionLabel((key) => key, { kind: 'other', label: 'Daily' }), 'Daily');
	assert.equal(badgeLabel((key) => key, { kind: 'other', label: 'Monthly' }), 'Monthly');
	assert.equal(sectionLabel((key) => key, { kind: 'weekly', label: 'Weekly' }), 'Weekly');
	assert.equal(sectionLabel((key) => key, { kind: 'other' }), 'usageWindow');
	assert.equal(sectionLabel((key) => key, { kind: 'monthly', label: 'Monthly', scope: 'go' }), 'Monthly');
	assert.equal(badgeLabel((key) => key, { kind: 'weekly', scope: 'go' }), 'usageWeekly · go');

	const windowLabel = new Function(`${functionSource('windowLabel')}\nreturn windowLabel;`)();
	assert.equal(windowLabel({ kind: 'other', label: 'Daily' }), 'Daily');
	assert.equal(windowLabel({ kind: 'weekly' }), 'Wk');

	const compactWindows = new Function(`${functionSource('compactWindows')}\nreturn compactWindows;`)();
	const ordered = compactWindows([
		{ kind: 'other', label: 'Monthly' },
		{ kind: 'weekly', label: 'Weekly' },
		{ kind: 'other', label: 'Daily' },
	]).map((window) => window.label);
	assert.deepEqual(ordered, ['Daily', 'Weekly', 'Monthly']);
});
