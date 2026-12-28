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

test('the Antigravity card has no Fast Mode switch and keeps the bridge and the transport', () => {
	for (const status of [{ agyTransport: 'acp' }, { agyTransport: 'compaction', agyToolBridge: false }]) {
		const card = renderTransport({ status });
		const labels = switchesOf(card).map(({ props }) => props['aria-label']);
		assert.ok(labels.includes('agyToolBridgeLabel'));
		assert.ok(!labels.includes('agyFastModeLabel'));
		assert.ok(nodesOf(card).some(({ tag }) => tag === 'select'));
		assert.ok(!nodesOf(card).some(({ props }) => props.role === 'note'));
	}
	assert.doesNotMatch(client, /setAgyFastMode|agyFastModeBridgeHint/u);
});

test('someone who had Fast Mode on is told where it went while SPIG Ops is off', () => {
	const card = renderTransport({ status: { agyTransport: 'acp', agyFastWaiting: true } });
	const note = nodesOf(card).find(({ props }) => props.role === 'note');
	assert.deepEqual(nodesOf(note).map(({ props }) => props.children).filter((c) => typeof c === 'string'), ['agyFastModeLabel', 'agyFastMovedHint']);
	const hints = [...client.matchAll(/agyFastMovedHint: "([^"]+)"/gu)].map((m) => m[1]);
	assert.equal(hints.length, 2);
	for (const hint of hints) assert.match(hint, /SPIG Ops/u);
});

test('neither account draft helper sends the frozen Fast Mode choice back', async () => {
	const start = client.indexOf('function mergeLatestAccounts(');
	const end = client.indexOf('function mergeAccountChanges(', start);
	assert.ok(start !== -1 && end > start, 'the bundled draft merge helper must exist');
	const bundled = new Function(`${client.slice(start, end)}\nreturn mergeLatestAccounts;`)();
	const { mergeLatestAccounts: standalone } = await import('../components/subscriptions/lib/client/account-preferences.js');
	for (const [label, merge] of [['bundle', bundled], ['standalone', standalone]]) {
		assert.deepEqual(merge(
			{ visibleModels: ['gemini'], agyFastMode: true, agyToolBridge: true },
			{ agyToolBridge: false },
		), { visibleModels: ['gemini'], agyToolBridge: false }, label);
	}
});
