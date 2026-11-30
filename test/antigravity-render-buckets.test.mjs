import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverAcpContext } from '../components/subscriptions/lib/antigravity-context-delivery.js';

const messages = [
	{ role: 'user', content: 'q' },
	{ role: 'assistant', content: [{ type: 'text', text: 'a' }, { type: 'tool-call', id: 'id', name: 'read', arguments: { x: 'a'.repeat(1000) } }] },
	{ role: 'tool', toolCallId: 'id', content: 'é' },
	{ role: 'user', content: 'next' },
];
const base = { system: 0, bridge: 0, user: 5, assistantText: 1, callRecords: 0, toolResults: 2, injected: 0, framing: 42 };
async function verify(request, options, bytes, buckets) {
	let event;
	const { text } = await deliverAcpContext(request, { ...options, onBudget: (value) => { event = value; } });
	assert.equal(Buffer.byteLength(text), bytes);
	assert.deepEqual(event.utf8Buckets, buckets);
	assert.equal(Object.values(buckets).reduce((a, b) => a + b), event.fullTextBytes);
	return text;
}

test('render buckets exclude calls omitted without bridge', async () => {
	assert.equal(await verify({ messages }, {}, 50, base), 'User: q\n\nAssistant: a\n\nTool result: é\n\nUser: next');
});

test('render buckets classify bridge result metadata and text together', async () => {
	const bridge = { tag: 'dsh_tc_0123456789ab', header: 'Bridge', names: ['read'] };
	for (const incremental of [false, true]) {
		const text = await verify({ messages }, { bridge, incremental }, incremental ? 1158 : 1166,
			{ ...base, bridge: incremental ? 0 : 6, callRecords: 1089, toolResults: 20, framing: incremental ? 43 : 45 });
		assert.ok(text.endsWith('Tool result: [id=id name=read]\né\n\nUser: next'));
	}
});

test('render buckets count system bytes only after trim', async () => {
	assert.equal(await verify({ system: ' '.repeat(100) + 's', messages: [{ role: 'user', content: 'u' }] }, {}, 4,
		{ ...base, system: 1, user: 1, assistantText: 0, toolResults: 0, framing: 2 }), 's\n\nu');
});
