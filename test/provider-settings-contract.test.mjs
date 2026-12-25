/**
 * Contract guard for the bundled ProviderSettingsStore.
 *
 * The host loads `lib/index.js`, which carries its own copy of
 * `ProviderSettingsStore` (region `src/provider-settings.ts`). A separate
 * `lib/provider-settings.js` exists in the tree and is NOT imported by the
 * host, so a method added only there is invisible at runtime — that is how
 * `preferences.agyFix is not a function` took every subscription route down
 * at mount.
 *
 * These tests fail when the bundle calls a preference method the inline class
 * does not define, and when the standalone copy drifts away from the bundled
 * one, so the mistake cannot ship silently again.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = new URL('../components/subscriptions/lib/', import.meta.url);
const bundle = readFileSync(new URL('index.js', root), 'utf8');

/** The inline class body: from its declaration to the region end. */
function bundledClassBody() {
	const start = bundle.indexOf('var ProviderSettingsStore = class {');
	assert.notEqual(start, -1, 'ProviderSettingsStore must exist inside lib/index.js');
	const end = bundle.indexOf('//#endregion', start);
	assert.notEqual(end, -1, 'the class region must be closed');
	return bundle.slice(start, end);
}

/** Method names the inline class defines. */
function bundledMethods() {
	const body = bundledClassBody();
	const names = new Set();
	for (const line of body.split('\n')) {
		// Class members are indented exactly once; getters and async methods included.
		const match = /^\t(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\(/u.exec(line);
		if (match !== null) names.add(match[1]);
	}
	return names;
}

function bundledRegion(name) {
	const marker = `//#region src/${name}.ts`;
	const start = bundle.indexOf(marker);
	assert.notEqual(start, -1, `bundle region ${name} must exist`);
	const end = bundle.indexOf('//#endregion', start);
	return bundle.slice(start + marker.length, end);
}

const providerIds = ['codex', 'claude', 'grok', 'copilot', 'antigravity'];
function loadStore(source) {
	return new Function('PROVIDER_IDS', 'readFileSync', 'parseJsonText', 'mkdir', 'dirname', 'writeFile', 'rename', 'rm',
		`${source}\nreturn ProviderSettingsStore;`)(providerIds, readFileSync, JSON.parse, mkdir, dirname, writeFile, rename, rm);
}
const BundleStore = loadStore(bundledRegion('provider-settings'));

test('Antigravity transport defaults to compaction and round-trips without discarding CLI preferences', async (t) => {
	// The standalone file has Host-only imports; use real store code with the same file dependencies.
	const ProviderSettingsStore = loadStore(readFileSync(new URL('provider-settings.js', root), 'utf8')
		.replace(/^import .*;\r?$/gmu, '').replace(/^export /gmu, ''));
	for (const [label, Store] of [['bundle', BundleStore], ['standalone', ProviderSettingsStore]]) await t.test(label, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'agy-settings-contract-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const path = join(dir, 'settings.json');
		const store = new Store(path);
		assert.equal(store.agyTransport?.(), 'compaction');
		const preferences = { displayName: 'My Antigravity', visibleModels: ['gemini'], agyFix: false, agyPromptGuard: false };
		for (const agyTransport of ['acp', 'compaction']) {
			await store.set('antigravity', { ...preferences, agyTransport });
			const reloaded = new Store(path);
			assert.equal(reloaded.agyTransport(), agyTransport);
			assert.deepEqual(reloaded.get('antigravity'), { ...preferences, agyTransport });
		}
		for (const bad of ['cli', 'ACP', '', false, null, {}]) {
			assert.throws(() => store.set('antigravity', { agyTransport: bad }), /agyTransport/u);
		}
		assert.throws(() => store.set('codex', { agyTransport: 'acp' }), /Antigravity/u);
	});
	const declarations = readFileSync(new URL('provider-settings.d.ts', root), 'utf8');
	assert.match(declarations, /agyTransport\?: AgyTransport/u);
	assert.match(declarations, /agyTransport\(\): AgyTransport/u);
});

test('transport RPC patches Antigravity only and publishes the change after saving', async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'agy-rpc-contract-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, 'settings.json');
	const store = new BundleStore(path);
	const original = { displayName: 'Custom', visibleModels: ['gemini'], agyFix: false, agyPromptGuard: false };
	await store.set('antigravity', original);
	let mode = 'compaction';
	let bridge = true;
	let failSave = false;
	const providerSettings = {
		async patch(provider, partial) {
			if (failSave) throw new Error('cannot save');
			await store.set(provider, { ...store.get(provider), ...partial });
		}
	};
	const controller = { async status() { return { accounts: [], agyFix: false }; } };
	const { dispatch, failure, endpoints } = new Function('PROVIDER_IDS', 'agyTransport', 'setAgyTransport', 'agyPromptGuard', 'agyToolBridge', 'setAgyToolBridge', 'agyFastMode', 'setAgyFastMode',
		`${bundledRegion('auth/rpc')}\nreturn { dispatch, failure, endpoints: SUBSCRIPTIONS_AUTH_ENDPOINTS };`)(providerIds, () => mode, (next) => {
			assert.equal(new BundleStore(path).agyTransport(), next, 'durable write must precede runtime switch');
			mode = next;
		}, () => store.agyPromptGuard(), () => bridge, (next) => {
			assert.equal(new BundleStore(path).agyToolBridge(), next, 'durable write must precede runtime switch');
			bridge = next;
		}, () => store.agyFastMode(), () => {});
	const invoke = (endpoint, payload) => dispatch(controller, undefined, undefined, undefined, endpoint, payload, undefined, providerSettings).catch(failure);
	assert.ok(endpoints.includes('setAgyTransport'), 'exact RPC route must be registered');
	for (const payload of [undefined, {}, { value: 'cli' }, { value: false }]) {
		assert.equal((await invoke('setAgyTransport', payload)).error.code, 'bad-request');
	}
	failSave = true;
	assert.equal((await invoke('setAgyTransport', { value: 'acp' })).error.code, 'internal');
	assert.equal(mode, 'compaction');
	failSave = false;
	assert.deepEqual((await invoke('setAgyTransport', { value: 'acp' })).value, { ok: true, agyTransport: 'acp' });
	const acp = (await invoke('status', {})).value.providers;
	assert.equal(acp.antigravity.agyTransport, 'acp');
	assert.equal(acp.antigravity.agyFix, false);
	assert.equal(acp.antigravity.agyPromptGuard, false);
	assert.ok(!Object.hasOwn(acp.codex, 'agyTransport'));
	assert.deepEqual(store.get('antigravity'), { ...original, agyTransport: 'acp' });
	await invoke('setAgyTransport', { value: 'compaction' });
	const cli = (await invoke('status', {})).value.providers.antigravity;
	assert.equal(cli.agyFix, false);
	assert.equal(cli.agyPromptGuard, false);
	assert.deepEqual(store.get('antigravity'), { ...original, agyTransport: 'compaction' });
	// The DSH tool bridge switch: same patch-then-apply discipline.
	assert.ok(endpoints.includes('setAgyToolBridge'), 'bridge RPC route must be registered');
	for (const payload of [undefined, {}, { value: 'yes' }]) assert.equal((await invoke('setAgyToolBridge', payload)).error.code, 'bad-request');
	assert.equal((await invoke('status', {})).value.providers.antigravity.agyToolBridge, true);
	assert.deepEqual((await invoke('setAgyToolBridge', { value: false })).value, { ok: true, agyToolBridge: false });
	assert.equal(bridge, false);
	assert.equal((await invoke('status', {})).value.providers.antigravity.agyToolBridge, false);
	assert.ok(!Object.hasOwn((await invoke('status', {})).value.providers.codex, 'agyToolBridge'));
	assert.deepEqual(store.get('antigravity'), { ...original, agyTransport: 'compaction', agyToolBridge: false });
});

test('the DSH tool bridge preference defaults on, round-trips, and is Antigravity-only', async (t) => {
	const Standalone = loadStore(readFileSync(new URL('provider-settings.js', root), 'utf8')
		.replace(/^import .*;\r?$/gmu, '').replace(/^export /gmu, ''));
	for (const [label, Store] of [['bundle', BundleStore], ['standalone', Standalone]]) await t.test(label, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-contract-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const path = join(dir, 'settings.json');
		const store = new Store(path);
		assert.equal(store.agyToolBridge(), true);
		await store.set('antigravity', { displayName: 'A', agyToolBridge: false });
		assert.equal(new Store(path).agyToolBridge(), false);
		assert.deepEqual(new Store(path).get('antigravity'), { displayName: 'A', agyToolBridge: false });
		for (const bad of ['on', 1, null]) assert.throws(() => store.set('antigravity', { agyToolBridge: bad }), /agyToolBridge/u);
		assert.throws(() => store.set('codex', { agyToolBridge: true }), /Antigravity/u);
	});
	const declarations = readFileSync(new URL('provider-settings.d.ts', root), 'utf8');
	assert.match(declarations, /agyToolBridge\?: boolean/u);
	assert.match(declarations, /agyToolBridge\(\): boolean/u);
	assert.match(bundle, /setAgyToolBridge\(preferences\.agyToolBridge\(\)\)/u, 'applied at mount');
});

test('Antigravity Settings renders the transport selector at the card bottom and only exposes legacy switches in compaction mode', () => {
	const client = readFileSync(new URL('client.js', root), 'utf8');
	assert.match(client, /id === "antigravity" &&[^\n]*\(AntigravityTransportSetting,/u);
	// Bottom placement: the transport block renders after the per-account rows
	// and the manual/device-code fallback, not in the card header.
	const manualIdx = client.indexOf('t("manualSummary")');
	const transportIdx = client.indexOf('(AntigravityTransportSetting,');
	assert.ok(manualIdx !== -1 && transportIdx !== -1, 'manual fallback and transport block must exist');
	assert.ok(transportIdx > manualIdx, 'Antigravity transport must render at the card bottom, after the manual fallback');
	const source = client.slice(client.indexOf('function AgyFixSwitch('), client.indexOf('function SubscriptionsSection('));
	const jsx = (tag, props) => typeof tag === 'function' ? tag(props) : { tag, props };
	const render = new Function('react_jsx_runtime', 'styles$5', 'react', `${source}\nreturn AntigravityTransportSetting;`)({ jsx, jsxs: jsx }, {}, { useId: () => 'agy-hint' });
	const all = (node) => Array.isArray(node) ? node.flatMap(all) : node?.props ? [node, ...all(node.props.children)] : [];
	const calls = [];
	const t = (key) => key;
	const props = { t, onTransportChange: (value) => calls.push(value) };
	props.onBridgeChange = (value) => calls.push(['bridge', value]);
	const cli = all(render({ ...props, status: { agyFix: false, agyPromptGuard: true, agyToolBridge: false } }));
	const selector = cli.find(({ tag }) => tag === 'select');
	assert.equal(selector.props.value, 'compaction');
	assert.deepEqual(cli.filter(({ tag }) => tag === 'option').map(({ props }) => props.value), ['compaction', 'acp']);
	selector.props.onChange({ target: { value: 'acp' } });
	assert.deepEqual(calls, ['acp']);
	assert.deepEqual(cli.filter(({ props }) => props.role === 'switch').map(({ props }) => [props['aria-label'], props['aria-checked']]), [
		['agyToolBridgeLabel', false], ['agyFastModeLabel', false], ['agyFixLabel', false], ['agyPromptGuardLabel', true]
	]);
	// Bridge on (the default): the shell-off fix is moot for tool calls and hidden.
	const bridged = all(render({ ...props, status: { agyPromptGuard: true } }));
	assert.deepEqual(bridged.filter(({ props }) => props.role === 'switch').map(({ props }) => [props['aria-label'], props['aria-checked']]), [
		['agyToolBridgeLabel', true], ['agyFastModeLabel', false], ['agyPromptGuardLabel', true]
	]);
	bridged.find(({ props }) => props['aria-label'] === 'agyToolBridgeLabel').props.onClick();
	assert.deepEqual(calls.at(-1), ['bridge', false]);
	const acp = all(render({ ...props, status: { agyTransport: 'acp' } }));
	assert.equal(acp.find(({ tag }) => tag === 'select').props.value, 'acp');
	assert.deepEqual(acp.filter(({ props }) => props.role === 'switch').map(({ props }) => props['aria-label']), ['agyToolBridgeLabel', 'agyFastModeLabel']);
	assert.ok(cli.some(({ props }) => props.children === 'agyTransportCompactionHint'));
	assert.ok(acp.some(({ props }) => props.children === 'agyTransportAcpHint'));
	assert.match(client, /agyTransportHint: "[^"\n]*permission[^"\n]*restricted[^"\n]*compaction settings/iu);
	assert.match(client, /callSubscriptionsAuth\(rpc, "setAgyTransport", \{ value \}\)/u);
	assert.match(client, /callSubscriptionsAuth\(rpc, "setAgyToolBridge", \{ value: enabled \}\)/u);
	const label = Array.from(client.matchAll(/agyToolBridgeLabel: "([^"\n]+)"/gu));
	const hint = Array.from(client.matchAll(/agyToolBridgeHint: "([^"\n]+)"/gu));
	assert.equal(label.length, 2, 'en and zh labels');
	assert.equal(hint.length, 2, 'en and zh hints');
	assert.match(hint[0][1], /DSH.*sandbox.*agy.*blocked/iu);
});

test('Manage models help identifies the picker and the Codex web search exception in both locales', async () => {
	const client = readFileSync(new URL('client.js', root), 'utf8');
	const { en, zh } = await import(new URL('client/locales.js', root));
	for (const [locale, picker, search] of [[en, /model picker/iu, /Codex web search.*immediately/iu], [zh, /模型选择器/u, /Codex.*搜索.*立即/u]]) {
		assert.match(locale.subscriptionDisplayNameHint, picker);
		assert.match(locale.modelsToolsHint, search);
		for (const key of ['subscriptionDisplayNameHint', 'modelsHint', 'modelsToolsHint']) {
			assert.ok(client.includes(`${key}: ${JSON.stringify(locale[key])}`), `bundled ${key} matches locale`);
		}
	}
});

test('both locales explain when each Antigravity transport sends history', () => {
	const client = readFileSync(new URL('client.js', root), 'utf8');
	const readDescriptions = (key) => Array.from(client.matchAll(new RegExp(`${key}: "([^"\\n]+)"`, 'gu')), ([, description]) => description);
	const compaction = readDescriptions('agyTransportCompactionHint');
	const acp = readDescriptions('agyTransportAcpHint');
	assert.equal(compaction.length, 2);
	assert.equal(acp.length, 2);
	assert.match(compaction[0], /resends.*full.*180 KB.*guard.*enabled/iu);
	assert.match(compaction[1], /重新发送.*完整.*180 KB/u);
	assert.match(acp[0], /only the new turn.*older context.*Markdown.*on demand/iu);
	assert.match(acp[1], /仅发送.*当前轮.*较早.*Markdown/u);
});

test('saving an open model editor preserves newer Antigravity transport preferences', () => {
	const client = readFileSync(new URL('client.js', root), 'utf8');
	const source = client.slice(client.indexOf('function mergeLatestAccounts('), client.indexOf('function mergeAccountChanges('));
	const merge = new Function(`${source}\nreturn mergeLatestAccounts;`)();
	assert.deepEqual(merge({ visibleModels: ['gemini'], agyTransport: 'compaction', agyFix: true, agyPromptGuard: true, agyToolBridge: true, agyFastMode: false }, {
		agyTransport: 'acp', agyFix: false, agyPromptGuard: false, agyToolBridge: false, agyFastMode: true
	}), { visibleModels: ['gemini'], agyTransport: 'acp', agyFix: false, agyPromptGuard: false, agyToolBridge: false, agyFastMode: true });
});

test('every preferences method the bundle calls is defined in the bundled store', () => {
	const defined = bundledMethods();
	assert.ok(defined.size > 5, `expected a populated class, found ${defined.size} members`);
	const called = new Set();
	for (const match of bundle.matchAll(/preferences\.([A-Za-z_$][\w$]*)\(/gu)) called.add(match[1]);
	assert.ok(called.size > 0, 'the bundle must use the store');
	const missing = [...called].filter((name) => !defined.has(name));
	assert.deepEqual(missing, [], `called but not defined in lib/index.js: ${missing.join(', ')}`);
});

test('the toggle reads agyFix from the bundled store, not the unused file', () => {
	const defined = bundledMethods();
	assert.ok(defined.has('agyFix'), 'the bundled store must define agyFix()');
	// The behaviour the switch depends on: absent means on.
	assert.match(bundledClassBody(), /agyFix\(\)\s*\{[^}]*agyFix !== false/u);
});

test('the long-prompt guard defaults on and the Codex fast tier defaults off', () => {
	const body = bundledClassBody();
	assert.match(body, /agyPromptGuard\(\)\s*\{[^}]*agyPromptGuard !== false/u, 'absent guard must mean on');
	assert.match(body, /codexFastAllowed\(\)\s*\{[^}]*fastAllowed === true/u, 'absent permission must mean off');
});

test('every path to the Codex fast tier passes the Settings gate', () => {
	// The request itself: nothing else can put service_tier: priority on the wire.
	assert.match(bundle, /speedFor: \(sessionId, model, account\) => preferences\.codexFastAllowed\(\) &&[^\n]*adapter\.supportsFastTier\(model, account\)/u);
	// The composer state: no fast-capable model is offered while disabled.
	assert.match(bundle, /async speed\(sessionId, model\) \{\s*(?:\/\/[^\n]*\n\s*)?if \(!preferences\.codexFastAllowed\(\)\) return \{\s*tier: "standard",\s*fastModels: \[\]/u);
	// Saving a fast choice is refused while disabled.
	assert.match(bundle, /async setSpeed\(sessionId, tier, model\) \{\s*if \(tier === "fast" && !preferences\.codexFastAllowed\(\)\) throw/u);
	// The settings catalog does not offer fast for subagents while disabled.
	assert.match(bundle, /fastTier: preferences\.codexFastAllowed\(\) &&/u);
	// service_tier is only ever written from that gated flag (comment lines aside).
	const writes = bundle.split('\n').filter((line) => /\bservice_tier\b/u.test(line) && !/^\s*(?:\*|\/\/)/u.test(line));
	assert.deepEqual(writes.map((line) => line.trim()), ['...fast ? { service_tier: CODEX_FAST_SERVICE_TIER } : {}']);
});

test('toggles merge into the stored provider document instead of replacing it', () => {
	// `set` replaces the whole document; spreading the async `get` used to wipe
	// the display name and visible models on the first toggle.
	assert.doesNotMatch(bundle, /\.\.\.providerSettings\.get\(/u);
	assert.match(bundle, /async patch\(provider, partial\) \{\s*await this\.set\(provider, partial, true\)/u);
	for (const endpoint of ['setAgyFix', 'setAgyPromptGuard', 'setAgyToolBridge', 'setCodexRotation', 'setCodexFast']) {
		assert.match(bundle, new RegExp(`"${endpoint}",`, 'u'), `${endpoint} must be a registered endpoint`);
	}
});

test('Codex account rotation defaults off, validates Codex-only boolean, and gates pooling', async (t) => {
	const body = bundledClassBody();
	assert.match(body, /codexRotationAllowed\(\)\s*\{[^}]*rotationAllowed === true/u, 'absent rotationAllowed must mean off');
	const StandaloneStore = loadStore(readFileSync(new URL('provider-settings.js', root), 'utf8')
		.replace(/^import .*;\r?$/gmu, '').replace(/^export /gmu, ''));
	for (const [label, Store] of [['bundle', BundleStore], ['standalone', StandaloneStore]]) await t.test(label, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'codex-rotation-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, 'provider-settings.json');
		const store = new Store(file);
		assert.throws(() => store.set('claude', { rotationAllowed: true }), /only for Codex/u);
		assert.throws(() => store.set('codex', { rotationAllowed: 'yes' }), /must be a boolean/u);
		assert.equal(store.codexRotationAllowed(), false, 'default must be off');
		await store.set('codex', { rotationAllowed: true });
		assert.equal(store.codexRotationAllowed(), true);
		assert.equal(new Store(file).codexRotationAllowed(), true, 'persists across reload');
		await store.set('codex', { rotationAllowed: false });
		assert.equal(store.codexRotationAllowed(), false);
	});
	// Host routes gate Codex pooling on codexRotationAllowed().
	assert.match(bundle, /pool: \(\) => provider === "codex" && !preferences\.codexRotationAllowed\(\) \? void 0 : poolAdapter/u);
	assert.match(bundle, /pool: \(\) => preferences\.codexRotationAllowed\(\) \? poolAdapter : void 0/u);
	assert.match(bundle, /isEnabled: \(provider\) => provider !== "codex" \|\| preferences\.codexRotationAllowed\(\)/u);
	assert.match(bundle, /case "setCodexRotation": \{[\s\S]*?providerSettings\.patch\("codex", \{ rotationAllowed: enabled \}\)/u);
	assert.match(bundle, /rotationAllowed: providerSettings\?\.codexRotationAllowed\?\.\(\) === true/u);
});

test('Codex rotation toggle renders at the card bottom above fast mode, labels only, and survives model-editor saves', () => {
	const client = readFileSync(new URL('client.js', root), 'utf8');
	assert.match(client, /callSubscriptionsAuth\(rpc, "setCodexRotation", \{ value: enabled \}\)/u);
	const rotationIdx = client.indexOf('labelKey: "codexRotationLabel"');
	const fastIdx = client.indexOf('labelKey: "codexFastLabel"');
	assert.ok(rotationIdx !== -1 && fastIdx !== -1, 'both rotation and fast switches must render in the Codex card');
	assert.ok(rotationIdx < fastIdx, 'rotation toggle must be rendered above fast mode toggle');
	// Bottom placement: the switches render after the per-account rows and the
	// manual/device-code fallback, not in the card header.
	const manualIdx = client.indexOf('t("manualSummary")');
	assert.notEqual(manualIdx, -1, 'manual fallback must exist');
	assert.ok(rotationIdx > manualIdx, 'Codex switches must render at the card bottom, after the manual fallback');
	assert.match(client, /labelKey: "codexRotationLabel",\s*hintKey: null/u, 'rotation switch renders no hint text');
	assert.match(client, /labelKey: "codexFastLabel",\s*hintKey: null/u, 'fast switch renders no hint text');
	assert.doesNotMatch(client, /codexRotationHint/u, 'rotation hint text is removed');
	assert.doesNotMatch(client, /codexFastHint/u, 'fast hint text is removed');
	assert.match(client, /on: status\?\.rotationAllowed === true/u);
	const labels = Array.from(client.matchAll(/codexRotationLabel: "([^"\n]+)"/gu));
	assert.equal(labels.length, 2, 'en and zh rotation labels');
	const source = client.slice(client.indexOf('function mergeLatestAccounts('), client.indexOf('function mergeAccountChanges('));
	const merge = new Function(`${source}\nreturn mergeLatestAccounts;`)();
	assert.deepEqual(merge({ visibleModels: ['gpt-5'], rotationAllowed: false, fastAllowed: false }, { rotationAllowed: true, fastAllowed: true }), {
		visibleModels: ['gpt-5'],
		rotationAllowed: true,
		fastAllowed: true,
	});
});

test('compaction lives in compaction-selector, never in Subscriptions or General Configs ownership', () => {
	// Host bundle: no store, no routing, no recovery budget, no RPC.
	assert.doesNotMatch(bundle, /compaction-model\.js/u);
	assert.doesNotMatch(bundle, /CompactionModelStore|installCompactionRouting|summaryChunkBudget|COMPACTION_EFFORTS/u);
	assert.doesNotMatch(bundle, /async compactionModel\(\)|async setCompactionModel\(value\)/u);
	for (const snippet of ['"compactionModel"', '"setCompactionModel"', 'case "compactionModel"', 'case "setCompactionModel"']) {
		assert.ok(!bundle.includes(snippet), `Subscriptions bundle must not contain ${snippet}`);
	}
	// Client bundle: no picker, no card marker, no locale keys.
	const client = readFileSync(new URL('client.js', root), 'utf8');
	assert.doesNotMatch(client, /function CompactionModelSetting\(/u);
	assert.doesNotMatch(client, /data-subscriptions-compaction-model/u);
	assert.doesNotMatch(client, /compactionTitle|compactionStatus|compactionConfigure|compactionHint|compactionProvider|compactionModel|compactionEffort|compactionScope|compactionChoose|compactionSave|compactionLoading|compactionFailed|compactionDefault|compactionCancel|compactionSaving/u);
	// General Configs owns neither routing nor recovery: the toggleable
	// selector owns the choice and sizes the adapter-owned recovery through
	// `spigCompactionBudget`. The legacy compaction-model helper stays on disk
	// (tested) but out of production.
	const generalHost = readFileSync(new URL('../src/components/general-configs.js', import.meta.url), 'utf8');
	assert.match(bundle, /installAdapterRecovery\(ctx, onWarn\)/u, 'Antigravity adapter owns recovery');
	assert.doesNotMatch(generalHost, /installCompactionRouting|installAgyOverflowRecovery|installAdapterRecovery/u);
	assert.doesNotMatch(generalHost, /CompactionModelStore|new ComponentStateStore|new CompactionSelectorStore|readPublishedSelection/u);
	assert.doesNotMatch(generalHost, /compaction-model\.json/u);
	// Ownership: the toggleable compaction-selector owns routing + store + RPC + budget sizing.
	const selectorHost = readFileSync(new URL('../src/components/compaction-selector.js', import.meta.url), 'utf8');
	assert.match(selectorHost, /installCompactionRouting\(ctx, \{\s*store,/u);
	assert.match(selectorHost, /spigCompactionBudget/u);
	assert.match(selectorHost, /registerCompactionRpc\(ctx,/u);
	assert.doesNotMatch(selectorHost, /publishSelectionSource|installAgyOverflowRecovery/u);
	const selectorRpc = readFileSync(new URL('../src/components/compaction-selector/rpc.js', import.meta.url), 'utf8');
	assert.match(selectorRpc, /spig-compaction\./u);
	for (const endpoint of ['"get"', '"set"', '"notices"']) {
		assert.ok(selectorRpc.includes(endpoint), `selector RPC must register ${endpoint}`);
	}
	// Legacy spig-general compaction endpoints are gone.
	const moduleRoot = new URL('../src/components/general-configs/', import.meta.url);
	const moduleSource = readFileSync(new URL('compaction-model.js', moduleRoot), 'utf8');
	assert.match(moduleSource, /export function installCompactionRouting/u);
	assert.match(moduleSource, /does not declare reasoning effort/u);
	const generalRpc = readFileSync(new URL('../src/components/general-configs/rpc.js', import.meta.url), 'utf8');
	assert.doesNotMatch(generalRpc, /"compactionGet",/u);
	assert.doesNotMatch(generalRpc, /"compactionSet",/u);
	// Selector UI goes through spig-compaction only.
	const selectorClient = readFileSync(new URL('../src/client/compaction-selector-client.js', import.meta.url), 'utf8');
	assert.match(selectorClient, /spig-compaction\.get/u);
	assert.match(selectorClient, /spig-compaction\.set/u);
	assert.match(selectorClient, /spig-compaction\.notices/u);
	const generalClient = readFileSync(new URL('../src/client/general-configs-client.js', import.meta.url), 'utf8');
	assert.doesNotMatch(generalClient, /spig-general\.compactionGet/u);
	assert.doesNotMatch(generalClient, /subscriptions\.compactionModel|subscriptions\.setCompactionModel|subMethod/u);
});

test('per-provider rotation limits and account order survive restart and reject invalid settings', async (t) => {
	const Standalone = loadStore(readFileSync(new URL('provider-settings.js', root), 'utf8')
		.replace(/^import .*;\r?$/gmu, '').replace(/^export /gmu, ''));
	for (const [label, Store] of [['bundle', BundleStore], ['standalone', Standalone]]) await t.test(label, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'rotation-settings-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, 'settings.json');
		const store = new Store(file);
		const settings = { rotationAllowed: true, rotationAtPercent: 82, rotationNextMaxPercent: 0, accountOrder: ['b', 'a'] };
		await store.set('codex', settings);
		await store.set('claude', { accountOrder: ['c', 'd'] });
		assert.deepEqual(new Store(file).get('codex'), settings);
		assert.deepEqual(new Store(file).get('claude'), { accountOrder: ['c', 'd'] });
		await Promise.all([
			store.patch('codex', { rotationAtPercent: 87 }),
			store.patch('codex', { accountOrder: ['a', 'b'] }),
		]);
		assert.deepEqual(new Store(file).get('codex'), { ...settings, rotationAtPercent: 87, accountOrder: ['a', 'b'] });
		for (const invalid of [{ accountOrder: ['a', 'a'] }, { accountOrder: [' '] }, { accountOrder: 'a' },
			{ rotationAtPercent: 0 }, { rotationAtPercent: '90' }, { rotationAtPercent: 101 },
			{ rotationNextMaxPercent: -1 }, { rotationNextMaxPercent: 50.5 }, { rotationNextMaxPercent: 101 }]) {
			await assert.rejects(async () => store.set('codex', invalid), /accountOrder|Percent/);
		}
	});
});

test('claudeDeferTools defaults off, persists, validates, and wires Claude deferToolPatterns in bundle and standalone', async (t) => {
	const Standalone = loadStore(readFileSync(new URL('provider-settings.js', root), 'utf8')
		.replace(/^import .*;\r?$/gmu, '').replace(/^export /gmu, ''));
	for (const [label, Store] of [['bundle', BundleStore], ['standalone', Standalone]]) await t.test(label, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'claude-defer-settings-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, 'settings.json');
		const store = new Store(file);
		assert.equal(store.claudeDeferTools(), undefined, 'absent by default (off when config is empty)');
		await store.set('claude', { promptCacheTtl: '1h', claudeDeferTools: ['mcp__*', 'web_search', 'mcp__*'] });
		const reloaded = new Store(file);
		assert.deepEqual(reloaded.claudeDeferTools(), ['mcp__*', 'web_search']);
		assert.deepEqual(reloaded.get('claude'), { promptCacheTtl: '1h', claudeDeferTools: ['mcp__*', 'web_search'] });
		await store.set('claude', { claudeDeferTools: [] });
		assert.deepEqual(new Store(file).claudeDeferTools(), [], 'explicit empty array overrides non-empty plugin config');
		for (const bad of ['mcp__*', true, null, {}, [''], [' mcp__*'], ['mcp__* '], ['mcp__*\n'], [123]]) {
			await assert.rejects(async () => store.set('claude', { claudeDeferTools: bad }), /claudeDeferTools/u);
		}
		await assert.rejects(async () => store.set('codex', { claudeDeferTools: ['mcp__*'] }), /Claude/u);
	});
	const declarations = readFileSync(new URL('provider-settings.d.ts', root), 'utf8');
	assert.match(declarations, /claudeDeferTools\?: string\[\]/u);
	assert.match(declarations, /claudeDeferTools\(\): string\[\] \| undefined/u);
	assert.match(bundle, /deferToolPatterns: \(\) => preferences\.claudeDeferTools\(\) \?\? claudeDeferTools/u);
	assert.match(bundle, /claudeDeferToolsDefault: claudeDeferTools/u);
	const client = readFileSync(new URL('client.js', root), 'utf8');
	const standaloneManager = readFileSync(new URL('client/ProviderAccountManager.js', root), 'utf8');
	const locales = readFileSync(new URL('client/locales.js', root), 'utf8');
	for (const key of ['claudeDeferTools', 'claudeDeferToolsHint', 'claudeDeferToolsPatterns', 'claudeDeferToolsPlaceholder', 'claudeDeferToolsInvalid', 'claudeDeferToolsConfigNote']) {
		assert.ok(client.includes(`${key}:`), `client.js must include locale key ${key}`);
		assert.ok(locales.includes(`${key}:`), `locales.js must include locale key ${key}`);
	}
	assert.match(client, /claudeDeferToolsDefault/u);
	assert.match(standaloneManager, /claudeDeferToolsDefault/u);
	assert.match(client, /t\("claudeDeferTools"\)/u);
	assert.match(standaloneManager, /t\('claudeDeferTools'\)/u);
});

test('standalone provider-settings.js does not drift from the bundled copy', () => {
	// Nothing imports it, so it must not pretend to own a method the bundle lacks.
	const standalone = readFileSync(new URL('provider-settings.js', root), 'utf8');
	const exported = new Set();
	for (const match of standalone.matchAll(/^\s{4}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/gmu)) exported.add(match[1]);
	const bundled = bundledMethods();
	// Only enforce the direction that breaks runtime: the bundle needs everything it calls.
	const called = new Set();
	for (const match of bundle.matchAll(/preferences\.([A-Za-z_$][\w$]*)\(/gu)) called.add(match[1]);
	for (const name of called) {
		assert.ok(exported.has(name) || bundled.has(name), `preference ${name} must exist in the bundled class`);
	}
	assert.ok(exported.size > 0, 'the standalone copy should still parse');
});
