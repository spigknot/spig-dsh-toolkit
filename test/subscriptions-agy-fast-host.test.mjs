/**
 * Host contract for the opt-in Antigravity Fast Mode preference.
 *
 * The host loads `lib/index.js` with an inline ProviderSettingsStore; the
 * standalone module is the source twin kept in lockstep. Fast Mode is a
 * provider preference (not an account preference), off by default and owned
 * by Antigravity only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = new URL('../components/subscriptions/lib/', import.meta.url);
const bundle = readFileSync(new URL('index.js', root), 'utf8');

test('Google adapter derives delegated status from the host session only, independently of workspace resolution', () => {
	const start = bundle.indexOf('const resolveAgySession =');
	assert.ok(start >= 0);
	const scope = new Function('ctx', `${bundle.slice(start, bundle.indexOf('const acpTransport = createAcpTransport(', start))}\nreturn resolveAgySession;`)({
		get: name => name === 'agents' ? { get: id => ({session:{header:{origin:id}}}) } : { get: () => 'workspace' }
	});
	assert.deepEqual(scope('subagent'), { agySubagent:true, workspaceDir:'workspace' });
	assert.equal(scope('subagent-settled').agySubagent, false);
	assert.equal(scope().agySubagent, false);
	assert.ok(bundle.includes('acpTransport.stream({ ...options, ...resolveAgySession(options.sessionId) })'));
});

function bundledRegion(name) {
	const marker = `//#region src/${name}.ts`;
	const start = bundle.indexOf(marker);
	assert.notEqual(start, -1, `bundle region ${name} must exist`);
	const end = bundle.indexOf('//#endregion', start);
	return bundle.slice(start + marker.length, end);
}

const providerIds = ['codex', 'claude', 'grok', 'copilot', 'antigravity', 'muse', 'commandcode', 'opencode', 'opengateway'];
function loadStore(source) {
	return new Function('PROVIDER_IDS', 'readFileSync', 'parseJsonText', 'mkdir', 'dirname', 'writeFile', 'rename', 'rm',
		`${source}\nreturn ProviderSettingsStore;`)(providerIds, readFileSync, JSON.parse, mkdir, dirname, writeFile, rename, rm);
}

const BundleStore = loadStore(bundledRegion('provider-settings'));
const StandaloneStore = loadStore(readFileSync(new URL('provider-settings.js', root), 'utf8')
	.replace(/^import .*;\r?$/gmu, '').replace(/^export /gmu, ''));

function loadBundleDispatch({ fast = () => false, setFast = () => {} } = {}) {
	const factory = new Function('PROVIDER_IDS', 'agyTransport', 'setAgyTransport', 'agyPromptGuard', 'agyToolBridge', 'setAgyToolBridge', 'agyFastMode', 'setAgyFastMode',
		`${bundledRegion('auth/rpc')}\nreturn { dispatch, failure, endpoints: SUBSCRIPTIONS_AUTH_ENDPOINTS };`);
	return factory(providerIds, () => 'compaction', () => {}, () => true, () => true, () => {}, fast, setFast);
}

test('the mounted Google, Codex, Claude, and Muse adapters share the same local metrics store', () => {
	assert.match(bundle, /createAgyMetricsStore\(\{ file: dshHomePath\("plugins", "subscriptions", "agy-metrics.json"\)/u);
	assert.ok(bundle.includes('onMetrics: agyMetrics.record'));
	assert.ok(bundle.includes('modelDefaults, {\n\t\tagyMetrics,'));
	assert.ok(bundle.includes('agyMetrics.flush()'));
	assert.equal((bundle.match(/onMetrics: agyMetrics\.record/gu) ?? []).length, 4, 'antigravity, codex, claude, and muse must share agyMetrics.record');
	for (const [label, file, provider] of [
		['standalone codex', 'providers/codex.js', 'codex'],
		['standalone claude', 'providers/claude.js', 'claude'],
		['standalone muse', 'muse-provider.js', 'muse'],
	]) {
		const src = readFileSync(new URL(file, root), 'utf8');
		assert.match(src, new RegExp(`observeProviderMetrics\\([\\s\\S]*?provider:\\s*['"]${provider}['"]`, 'u'), `${label} must observe provider metrics`);
	}
	assert.match(bundle, /observeProviderMetrics\(streamAnthropic\([\s\S]*?provider: "claude"/u);
	assert.match(bundle, /observeProviderMetrics\(streamResponses\([\s\S]*?provider: "codex"/u);
});

test('metrics routes are owner-only, explicit and independent of account settings', async () => {
	const { admittedBrowserOwner } = await import('../src/core/browser-owner.js');
	const {registerAuthRpc} = new Function('admittedBrowserOwner', `${bundledRegion('auth/rpc')}\nreturn {registerAuthRpc};`)(admittedBrowserOwner);
	const routes = new Map(), calls = [];
	const browserPeer = {principal:{kind:'owner'}};
	const connection = {browserPeer, fetch:{register: r => routes.set(r.path,r)},admit: req=>({peer:req.headers.get('role')==='browser' ? browserPeer : {principal:{kind:req.headers.get('role')}}})};
	const ctx = {get:()=>connection,inject:(_,fn)=>fn(ctx),effect:fn=>fn()};
	const agyMetrics = {snapshot:()=>({days:[]}),setPaused:paused=>{calls.push(paused);return {paused};},clear:()=>{calls.push('clear');return {days:[]};}};
	registerAuthRpc(ctx,{},null,null,null,{agyMetrics});
	async function request(endpoint,payload,role='browser') {
		const method = `subscriptions-auth.${endpoint}`;
		const route = routes.get(`/api/${method}`);
		assert.ok(route,'registered '+method);
		return route.fetch(new Request('http://localhost'+route.path,{method:'POST',headers:{role,'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:'test',method,payload})}));
	}
	for (const name of ['agyMetrics','setAgyMetrics']) assert.equal((await request(name,{action:'clear'},'guest')).status,403);
	assert.equal((await request('setAgyMetrics',{action:'clear'},'owner')).status,403);
	assert.match(await (await request('agyMetrics',{})).text(),/"days":\[\]/u);
	for (const bad of [{},{action:'typo'},{action:'clear',provider:'codex'},null]) assert.match(await (await request('setAgyMetrics',bad)).text(),/bad-request/u);
	assert.deepEqual(calls,[]);
	for (const action of ['pause','resume','clear']) await request('setAgyMetrics',{action});
	assert.deepEqual(calls,[true,false,'clear']);
});

test('setAgyFastMode is Google-only, validates booleans, persists before switching, and exposes status', async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'agy-fast-rpc-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, 'provider-settings.json');
	const store = new BundleStore(path);
	await store.set('antigravity', { displayName: 'Keep me', agyToolBridge: true });
	let runtime = false;
	let failSave = false;
	const providerSettings = {
		displayName: (provider) => store.get(provider).displayName,
		async patch(provider, partial) {
			if (failSave) throw new Error('cannot save');
			await store.patch(provider, partial);
		},
	};
	const { dispatch, failure, endpoints } = loadBundleDispatch({
		fast: () => runtime,
		setFast: (next) => {
			assert.equal(new BundleStore(path).agyFastMode(), next, 'durable write must precede the runtime switch');
			runtime = next;
		},
	});
	const controller = { async status() { return { busy: false, accounts: [] }; }, async statusAccounts() { return { busy: false, accounts: [] }; } };
	const invoke = (endpoint, payload) => dispatch(controller, undefined, undefined, undefined, endpoint, payload, undefined, providerSettings).catch(failure);

	assert.ok(endpoints.includes('setAgyFastMode'), 'exact RPC route must be registered');
	assert.equal((await invoke('status', {})).value.providers.antigravity.agyFastMode, false);
	for (const payload of [undefined, {}, { value: 'yes' }, { value: 1 }, { value: null }]) {
		assert.equal((await invoke('setAgyFastMode', payload)).error.code, 'bad-request');
	}
	assert.equal(runtime, false, 'invalid payloads never touch the runtime switch');

	failSave = true;
	assert.equal((await invoke('setAgyFastMode', { value: true })).error.code, 'internal');
	assert.equal(runtime, false, 'a failed save never flips the runtime switch');
	failSave = false;
	assert.equal(new BundleStore(path).agyFastMode(), false);

	assert.deepEqual((await invoke('setAgyFastMode', { value: true })).value, { ok: true, agyFastMode: true });
	assert.equal(runtime, true);
	assert.equal(new BundleStore(path).agyFastMode(), true);
	assert.deepEqual(store.get('antigravity'), { displayName: 'Keep me', agyToolBridge: true, agyFastMode: true });

	const providers = (await invoke('status', {})).value.providers;
	assert.equal(providers.antigravity.agyFastMode, true);
	assert.equal(providers.antigravity.agyToolBridge, true);
	assert.equal(providers.antigravity.displayName, 'Keep me');
	const early = (await invoke('statusAccounts', {})).value.providers;
	assert.equal(early.antigravity.agyFastMode, true, 'account-only refresh must not reset the switch');
	assert.equal(early.antigravity.agyToolBridge, true);
	assert.ok(!Object.hasOwn(early.codex, 'agyFastMode'));
	for (const id of providerIds.filter(id => id !== 'antigravity')) {
		assert.equal(Object.hasOwn(providers[id], 'agyFastMode'), false, `${id} must not expose the Google-only switch`);
	}
});

test('Fast Mode alone does not replace any live provider handles or invalidate account pools', async () => {
	const start = bundle.indexOf('async set(provider, settings, merge = false)');
	const end = bundle.indexOf('\n\t}, initFailures);', start);
	assert.ok(start > 0 && end > start);
	assert.match(bundle.slice(start, end), /preferences\.set\(provider, validated, false, \{ fromEditor: true \}\)/u);
	const writes = [], invalidations = [];
	const settings = new Function('adapters', 'preferences', 'handles', 'poolAdapter', 'validatePreferences',
		`return { ${bundle.slice(start, end)} };`)(new Map([['antigravity', {}]]),
		{ patch: async (_provider, patch) => writes.push(patch) },
		new Map([['codex', { replace: () => invalidations.push('codex') }]]),
		{ invalidate: () => invalidations.push('pool') }, (_provider, input) => input);
	await settings.set('antigravity', { agyFastMode: true }, true);
	assert.deepEqual(writes, [{ agyFastMode: true }]);
	assert.deepEqual(invalidations, []);
	await settings.set('antigravity', { displayName: 'Test' }, true);
	assert.deepEqual(invalidations, ['pool', 'codex']);
});

test('the saved Fast Mode preference is restored at mount and declared off by default', () => {
	const declarations = readFileSync(new URL('provider-settings.d.ts', root), 'utf8');
	assert.match(declarations, /agyFastMode\?: boolean/u);
	assert.match(declarations, /agyFastMode\(\): boolean/u);
	assert.match(bundledRegion('provider-settings'), /agyFastMode\(\)\s*\{[^}]*agyFastMode === true/u, 'absent means off');
	assert.match(bundle, /setAgyFastMode\(preferences\.agyFastMode\(\)\)/u, 'Fast Mode is restored at mount');
});

test('agyFastMode defaults off, survives reload, and a toggle patch preserves the stored provider settings', async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'agy-fast-settings-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	for (const [label, Store] of [['bundle', BundleStore], ['standalone', StandaloneStore]]) {
		await t.test(label, async () => {
			const path = join(dir, `${label}.json`);
			const store = new Store(path);
			assert.equal(store.agyFastMode(), false);

			await store.set('antigravity', { displayName: 'My Antigravity', agyFix: false, agyFastMode: true });
			const reloaded = new Store(path);
			assert.equal(reloaded.agyFastMode(), true);
			assert.deepEqual(reloaded.get('antigravity'), { displayName: 'My Antigravity', agyFix: false, agyFastMode: true });

			await reloaded.patch('antigravity', { agyPromptGuard: false });
			const patched = new Store(path);
			assert.equal(patched.agyFastMode(), true);
			assert.deepEqual(patched.get('antigravity'), {
				displayName: 'My Antigravity',
				agyFix: false,
				agyFastMode: true,
				agyPromptGuard: false,
			});

			for (const bad of ['true', 1, null, {}]) {
				assert.throws(() => patched.patch('antigravity', { agyFastMode: bad }), /agyFastMode/u);
			}
			assert.throws(() => patched.patch('codex', { agyFastMode: true }), /Antigravity/u);
			assert.equal(new Store(path).agyFastMode(), true, 'rejected writes leave the stored preference intact');
			// An editor on another page can have fetched the full settings just
			// before the switch write. Its replacement must not undo the toggle.
			const stale = patched.get('antigravity');
			await Promise.all([
				patched.patch('antigravity', { agyFastMode: false }),
				patched.set('antigravity', { ...stale, displayName: 'Edited' }, false, { fromEditor: true })
			]);
			assert.equal(new Store(path).agyFastMode(), false);
			assert.equal(patched.get('antigravity').displayName, 'Edited');
		});
	}
});
