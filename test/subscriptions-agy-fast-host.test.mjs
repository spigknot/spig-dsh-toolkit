/**
 * Host contract after Fast Mode moved to SPIG Ops.
 *
 * The host loads `lib/index.js` with an inline ProviderSettingsStore; the
 * standalone module is the source twin kept in lockstep. Subscriptions keeps the
 * choice saved before the move, unchanged, and only says when it is waiting.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { validateDecisionPriority } from '../components/subscriptions/lib/decision-priority.js';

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
	return new Function('PROVIDER_IDS', 'readFileSync', 'parseJsonText', 'mkdir', 'dirname', 'writeFile', 'rename', 'rm', 'validateDecisionPriority',
		`${source}\nreturn ProviderSettingsStore;`)(providerIds, readFileSync, JSON.parse, mkdir, dirname, writeFile, rename, rm, validateDecisionPriority);
}

const BundleStore = loadStore(bundledRegion('provider-settings'));
const StandaloneStore = loadStore(readFileSync(new URL('provider-settings.js', root), 'utf8')
	.replace(/^import .*;\r?$/gmu, '').replace(/^export /gmu, ''));

function loadBundleDispatch() {
	const factory = new Function('PROVIDER_IDS', 'agyTransport', 'setAgyTransport', 'agyPromptGuard', 'agyToolBridge', 'setAgyToolBridge',
		`${bundledRegion('auth/rpc')}\nreturn { dispatch, failure, endpoints: SUBSCRIPTIONS_AUTH_ENDPOINTS };`);
	return factory(providerIds, () => 'compaction', () => {}, () => true, () => true, () => {});
}

test('there is no Fast Mode route left; status only tells Antigravity that an old choice is waiting', async () => {
	const { dispatch, failure, endpoints } = loadBundleDispatch();
	assert.ok(!endpoints.includes('setAgyFastMode'));
	const controller = { async status() { return { busy: false, accounts: [] }; }, async statusAccounts() { return { busy: false, accounts: [] }; } };
	for (const waiting of [true, false]) {
		for (const endpoint of ['status', 'statusAccounts']) {
			const { value } = await dispatch(controller, undefined, undefined, undefined, endpoint, {}, undefined, { displayName: () => undefined, agyFastWaiting: () => waiting }).catch(failure);
			assert.equal(value.providers.antigravity.agyFastWaiting, waiting);
			for (const id of providerIds) {
				assert.equal(Object.hasOwn(value.providers[id], 'agyFastMode'), false);
				if (id !== 'antigravity') assert.equal(Object.hasOwn(value.providers[id], 'agyFastWaiting'), false);
			}
		}
	}
	assert.match(bundle, /agyFastWaiting: \(\) => preferences\.agyFastMode\(\) && !fastModeAvailable\(\)/u);
	assert.match(bundle, /ctx\.effect\(\(\) => connectFastMode\(\(\) => ctx\.get\("spigOpsEfficiencyV1"\)\)/u);
});

test('saving other settings from the editor keeps the frozen choice, whatever the page sends', async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'agy-fast-frozen-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	for (const [label, Store] of [['bundle', BundleStore], ['standalone', StandaloneStore]]) {
		const store = new Store(join(dir, `${label}.json`));
		await store.set('antigravity', { agyFastMode: true });
		for (const sent of [{ displayName: 'A' }, { displayName: 'B', agyFastMode: false }]) {
			await store.set('antigravity', sent, false, { fromEditor: true });
			assert.deepEqual(store.get('antigravity'), { displayName: sent.displayName, agyFastMode: true }, label);
		}
	}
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
