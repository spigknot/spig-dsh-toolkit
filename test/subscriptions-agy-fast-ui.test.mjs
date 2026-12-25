import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const client = readFileSync(new URL('../components/subscriptions/lib/client.js', import.meta.url), 'utf8');

/** Render the real Antigravity transport component with a tiny JSX tree, no DOM. */
function renderTransport(props) {
	const start = client.indexOf('function AgyFixSwitch(');
	const end = client.indexOf('function SubscriptionsSection(');
	assert.ok(start !== -1 && end > start, 'Antigravity switch helpers must exist in client.js');
	const source = client.slice(start, end);
	const jsx = (tag, jsxProps) => typeof tag === 'function' ? tag(jsxProps) : { tag, props: jsxProps };
	const transport = new Function('react_jsx_runtime', 'styles$5', 'react', `${source}\nreturn AntigravityTransportSetting;`)(
		{ jsx, jsxs: jsx },
		{},
		{ useId: () => 'agy-hint' },
	);
	return transport({ t: (key) => key, ...props });
}

function nodesOf(node) {
	if (Array.isArray(node)) return node.flatMap(nodesOf);
	if (!node || typeof node !== 'object' || !node.props) return [];
	return [node, ...nodesOf(node.props.children)];
}

function switchesOf(node) {
	return nodesOf(node).filter(({ props }) => props.role === 'switch');
}

/** Execute the bundled Fast Mode save handler with explicit state and RPC fakes. */
function fastModeHarness({ statuses = {}, mounted = true, save } = {}) {
	const start = client.indexOf('const setAgyFastMode =');
	const end = client.indexOf('/** Persist the Antigravity empty-reply switch', start);
	assert.ok(start !== -1 && end > start, 'the Fast Mode save handler must exist in client.js');
	const calls = { rpc: [], busy: [], errors: [], refresh: 0 };
	const state = { statuses };
	const rpc = {};
	const mountedRef = { current: mounted };
	const agyFastSaveLock = { current: false };
	const statusesRef = { current: statuses };
	const env = {
		rpc,
		mountedRef,
		agyFastSaveLock,
		statusesRef,
		setAgyFastBusy: (value) => calls.busy.push(value),
		setProviderError: (provider, message) => calls.errors.push([provider, message]),
		setStatuses: (next) => {
			state.statuses = typeof next === 'function' ? next(state.statuses) : next;
		},
		refresh: async () => {
			calls.refresh += 1;
		},
		callSubscriptionsAuth: async (_rpc, method, payload) => {
			calls.rpc.push([method, payload]);
			if (save !== undefined) await save(method, payload);
		},
		messageOf: (error) => error instanceof Error ? error.message : String(error),
		react: { useCallback: (fn) => fn },
	};
	const setAgyFastMode = new Function(...Object.keys(env), `${client.slice(start, end)}\nreturn setAgyFastMode;`)(...Object.values(env));
	return { setAgyFastMode, calls, state, mountedRef, agyFastSaveLock, statusesRef };
}

test('Antigravity Fast Mode renders beside the tool bridge, off by default and disabled without it', () => {
	const bridged = switchesOf(renderTransport({
		status: { agyTransport: 'acp', agyToolBridge: true },
	}));
	assert.deepEqual(
		bridged.map(({ props }) => [props['aria-label'], props['aria-checked'], props.disabled]),
		[['agyToolBridgeLabel', true, false], ['agyFastModeLabel', false, false]],
	);
	assert.ok(nodesOf(renderTransport({ status: { agyTransport: 'acp' } })).some(({ props }) => props.children === 'agyFastModeHint'));

	const unbridged = renderTransport({
		status: { agyTransport: 'acp', agyToolBridge: false, agyFastMode: true },
	});
	const fast = switchesOf(unbridged).find(({ props }) => props['aria-label'] === 'agyFastModeLabel');
	assert.equal(fast.props['aria-checked'], false, 'no bridge means Fast Mode is inactive');
	assert.equal(fast.props.disabled, true, 'no bridge disables the Fast Mode switch');
	assert.ok(nodesOf(unbridged).some(({ props }) => props.children === 'agyFastModeBridgeHint'));
	assert.ok(!nodesOf(unbridged).some(({ props }) => props.children === 'agyFastModeHint'));

	const restored = switchesOf(renderTransport({
		status: { agyTransport: 'acp', agyToolBridge: true, agyFastMode: true },
	})).find(({ props }) => props['aria-label'] === 'agyFastModeLabel');
	assert.equal(restored.props['aria-checked'], true, 'the saved preference shows again once the bridge returns');
	assert.equal(restored.props.disabled, false);

	const changes = [];
	const enabled = switchesOf(renderTransport({
		status: { agyTransport: 'acp', agyToolBridge: true, agyFastMode: false },
		onFastChange: (value) => changes.push(value),
	})).find(({ props }) => props['aria-label'] === 'agyFastModeLabel');
	enabled.props.onClick();
	assert.deepEqual(changes, [true]);
	const blockedChanges = [];
	const blocked = switchesOf(renderTransport({
		status: { agyTransport: 'acp', agyToolBridge: false, agyFastMode: true },
		onFastChange: (value) => blockedChanges.push(value),
	})).find(({ props }) => props['aria-label'] === 'agyFastModeLabel');
	blocked.props.onClick();
	assert.deepEqual(blockedChanges, [], 'a disabled Fast Mode switch never emits a change');
});

test('Fast Mode, transport and bridge do not race while saving and the switch describes its effect', () => {
	for (const busy of ['fastBusy', 'bridgeBusy']) {
		const panel = renderTransport({ status: { agyToolBridge: true, agyFastMode: true }, [busy]: true });
		const [bridge, fast] = switchesOf(panel);
		assert.equal(Boolean(bridge.props.disabled), true);
		assert.equal(Boolean(fast.props.disabled), true);
		assert.equal(Boolean(nodesOf(panel).find(item => item.tag === 'select').props.disabled), true);
		assert.equal(fast.props['aria-busy'], true);
		const hint = nodesOf(panel).find(n => n.props.children === 'agyFastModeCliHint');
		assert.ok(hint.props.id);
		assert.equal(fast.props['aria-describedby'], hint.props.id);
	}
});

test('both locales explain Fast Mode (Beta), next-request activation, ACP reopening and the bridge prerequisite', () => {
	const values = (key) => Array.from(client.matchAll(new RegExp(`${key}: "([^"\\n]+)"`, 'gu')), ([, value]) => value);
	const labels = values('agyFastModeLabel');
	const hints = values('agyFastModeHint');
	const bridgeHints = values('agyFastModeBridgeHint');
	assert.equal(labels.length, 2);
	assert.equal(hints.length, 2);
	assert.equal(bridgeHints.length, 2);
	assert.match(labels[0], /Fast Mode \(Beta\)/u);
	assert.match(labels[1], /快速模式.*Beta/u);
	assert.match(hints[0], /next request/iu);
	assert.match(hints[0], /ACP context/iu);
	assert.match(hints[0], /without losing.*conversation/iu);
	assert.match(hints[1], /下一次请求/u);
	assert.match(hints[1], /ACP 上下文/u);
	assert.match(hints[1], /不会丢失对话/u);
	assert.match(bridgeHints[0], /tool bridge/iu);
	assert.match(bridgeHints[1], /工具桥接/u);
	assert.match(bridgeHints[0], /saved/iu);
	const cliHints = values('agyFastModeCliHint');
	assert.equal(cliHints.length, 2);
	assert.doesNotMatch(cliHints.join(''), /ACP/u);
	assert.match(cliHints[0], /model.*permissions/iu);
	assert.match(client, /role: "alert",\s*style: styles\$5.errorLine,\s*children: errors\[id\]/u);
	assert.ok(nodesOf(renderTransport({ status: { agyToolBridge: true }, fastBusy: true })).some(n => n.props.role === 'status' && n.props.children === 'modelDefaultsSaving'));
});

test('Fast Mode saves via setAgyFastMode, shows the saved value locally and re-reads status', async () => {
	const harness = fastModeHarness({
		statuses: {
			antigravity: {
				busy: false,
				accounts: [{ key: 'work', isDefault: true }],
				agyToolBridge: true,
				agyFastMode: false,
				agyFix: false,
			},
		},
	});
	await harness.setAgyFastMode(true);
	assert.deepEqual(harness.calls.rpc, [['setAgyFastMode', { value: true }]]);
	assert.deepEqual(harness.calls.busy, [true, false]);
	assert.equal(harness.calls.refresh, 1);
	assert.deepEqual(harness.state.statuses.antigravity, {
		busy: false,
		accounts: [{ key: 'work', isDefault: true }],
		agyToolBridge: true,
		agyFastMode: true,
		agyFix: false,
	});
	assert.equal(harness.agyFastSaveLock.current, false);
});

test('a failed Fast Mode save keeps the status and reports the error; a later attempt clears it', async () => {
	let fail = true;
	const harness = fastModeHarness({
		statuses: { antigravity: { agyToolBridge: true, agyFastMode: false } },
		save: async () => {
			if (fail) throw new Error('save failed: offline');
		},
	});
	await harness.setAgyFastMode(true);
	assert.equal(harness.state.statuses.antigravity.agyFastMode, false);
	assert.deepEqual(harness.calls.busy, [true, false]);
	assert.deepEqual(harness.calls.errors.at(-1), ['antigravity', 'save failed: offline']);
	assert.equal(harness.agyFastSaveLock.current, false);
	fail = false;
	await harness.setAgyFastMode(true);
	assert.equal(harness.state.statuses.antigravity.agyFastMode, true);
	assert.deepEqual(harness.calls.errors.at(-1), ['antigravity', undefined]);
	assert.equal(harness.calls.refresh, 1);
});

test('Fast Mode refuses to save without a current tool bridge, including stale callbacks', async () => {
	for (const statuses of [{ antigravity: { agyToolBridge: false, agyFastMode: false } }, {}]) {
		const harness = fastModeHarness({ statuses });
		await harness.setAgyFastMode(true);
		assert.deepEqual(harness.calls.rpc, [], 'available bridge required before sending the RPC');
		assert.deepEqual(harness.calls.busy, []);
		assert.equal(harness.calls.refresh, 0);
		assert.deepEqual(harness.state.statuses, statuses);
	}
	const stale = fastModeHarness({ statuses: { antigravity: { agyToolBridge: true, agyFastMode: false } } });
	stale.statusesRef.current = { antigravity: { agyToolBridge: false, agyFastMode: false } };
	await stale.setAgyFastMode(true);
	assert.deepEqual(stale.calls.rpc, [], 'a stale rendered handler must re-check the latest bridge state');
});

test('an in-flight Fast Mode save blocks re-entry and unlocks after it settles', async () => {
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const harness = fastModeHarness({
		statuses: { antigravity: { agyToolBridge: true, agyFastMode: false } },
		save: () => gate,
	});
	const first = harness.setAgyFastMode(true);
	assert.deepEqual(harness.calls.rpc, [['setAgyFastMode', { value: true }]]);
	const ignored = harness.setAgyFastMode(false);
	assert.equal(harness.calls.rpc.length, 1, 'a second click must not overlap the save');
	release();
	await Promise.all([first, ignored]);
	assert.equal(harness.state.statuses.antigravity.agyFastMode, true);
	assert.deepEqual(harness.calls.busy, [true, false]);
	assert.equal(harness.agyFastSaveLock.current, false);
	await harness.setAgyFastMode(false);
	assert.deepEqual(harness.calls.rpc.at(-1), ['setAgyFastMode', { value: false }]);
});

test('a Fast Mode save merges into newer status instead of restoring a stale Antigravity draft', async () => {
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const initial = {
		antigravity: {
			busy: false,
			accounts: [{ key: 'old', isDefault: true }],
			displayName: 'Old name',
			agyToolBridge: true,
			agyFastMode: false,
		},
		codex: { busy: false, accounts: [], displayName: 'Codex' },
	};
	const harness = fastModeHarness({ statuses: initial, save: () => gate });
	const pending = harness.setAgyFastMode(true);
	const latest = {
		antigravity: {
			...initial.antigravity,
			accounts: [{ key: 'old', isDefault: true }, { key: 'new', isDefault: false }],
			displayName: 'New name',
			agyToolBridge: false,
		},
		codex: { ...initial.codex, displayName: 'New Codex' },
	};
	harness.state.statuses = latest;
	harness.statusesRef.current = latest;
	release();
	await pending;
	assert.deepEqual(harness.state.statuses, {
		antigravity: {
			busy: false,
			accounts: [{ key: 'old', isDefault: true }, { key: 'new', isDefault: false }],
			displayName: 'New name',
			agyToolBridge: false,
			agyFastMode: true,
		},
		codex: { busy: false, accounts: [], displayName: 'New Codex' },
	});
});

test('both account draft helpers preserve newer Fast Mode preferences when a model editor saves', async () => {
	const start = client.indexOf('function mergeLatestAccounts(');
	const end = client.indexOf('function mergeAccountChanges(', start);
	assert.ok(start !== -1 && end > start, 'the bundled draft merge helper must exist');
	const bundled = new Function(`${client.slice(start, end)}\nreturn mergeLatestAccounts;`)();
	const { mergeLatestAccounts: standalone } = await import('../components/subscriptions/lib/client/account-preferences.js');
	for (const [label, merge] of [['bundle', bundled], ['standalone', standalone]]) {
		assert.deepEqual(merge(
			{ visibleModels: ['gemini'], agyFastMode: false, agyToolBridge: true },
			{ agyFastMode: true, agyToolBridge: false },
		), {
			visibleModels: ['gemini'],
			agyFastMode: true,
			agyToolBridge: false,
		}, `${label}: the latest saved Fast Mode value must win`);
		assert.deepEqual(merge(
			{ visibleModels: ['gemini'], agyFastMode: true },
			{ visibleModels: ['gemini-2'] },
		), {
			visibleModels: ['gemini'],
		}, `${label}: an older draft must not resurrect the stale Fast Mode value`);
	}
});

test('Subscriptions wires the Fast Mode switch to its guarded save and ignores blocked saves before status exists', async () => {
	assert.match(client, /fastBusy: agyFastBusy,\s*onFastChange: setAgyFastMode/u);
	assert.match(client, /const status = statusesRef\.current\?\.antigravity;/u);
	const harness = fastModeHarness({ statuses: {} });
	harness.statusesRef.current = undefined;
	await harness.setAgyFastMode(true);
	assert.deepEqual(harness.calls.rpc, [], 'no status means Fast Mode cannot be saved');
	assert.deepEqual(harness.calls.busy, []);
});
