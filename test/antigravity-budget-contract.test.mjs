import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverAcpContext } from '../components/subscriptions/lib/antigravity-context-delivery.js';
import { createAgy } from '../components/subscriptions/lib/antigravity-cli-local.js';

test('a paging reference exceeding ACP budget is not an essential overflow', async () => {
	let event;
	const request = { messages: [{ role: 'user', content: 'u'.repeat(8800) }, { role: 'tool', toolCallId: 'a', content: 'a'.repeat(4000) }] };
	await assert.rejects(deliverAcpContext(request, { contextDir: process.cwd(), incremental: true, limitBytes: 9000,
		bridge: { tag: 'dsh_tc_0123456789ab', names: ['read'], header: 'Bridge' }, nativeRead: false,
		writeFile: () => assert.fail('must not write'), onBudget: (value) => { event = value; } }), { code: 'INVALID_REQUEST' });
	assert.equal(event.reasonCode, 'paging-reference-over-limit');
	assert.equal(event.essentialBytes, 8800);
	assert.ok(event.pagedCandidateBytes > 9000);
	assert.equal(event.deliveredTextBytes, 0);
});

test('a one-byte ACP request is not to blame for protected runtime context', async () => {
	let event;
	const messages = [{ role: 'user', content: 'q' }, { role: 'user', source: { kind: 'runtime-context' }, content: 'x'.repeat(10000) }];
	await assert.rejects(deliverAcpContext({ messages }, { limitBytes: 9000, onBudget: value => { event = value; } }), error => {
		assert.equal(error.code, 'INVALID_REQUEST');
		assert.doesNotMatch(error.message, /shorten the request/iu);
		assert.match(error.message, /protected context/iu);
		return true;
	});
	assert.equal(event.reasonCode, 'active-trajectory-over-limit');
	assert.equal(event.essentialBytes, 1);
	assert.equal(event.policyBytes, 10018);
	assert.ok(event.pagedCandidateBytes >= event.policyBytes);
	assert.equal(event.deliveredTextBytes, 0);
});

test('a fitting ACP prompt does not report an unmeasured core', async () => {
	let event;
	await deliverAcpContext({ messages: [{ role: 'user', content: 'hello' }] }, { onBudget: (value) => { event = value; } });
	assert.equal(event.fullTextBytes, 5);
	assert.equal(Object.hasOwn(event, 'essentialBytes'), false);
});

test('CLI overflow measures the initiator behind a continuation separately from protected history', async () => {
	let event;
	const agy = createAgy({ fixOf: () => false, spawn: () => assert.fail('must not spawn'), onBudget: (value) => { event = value; } });
	const messages = [{ role: 'user', content: 'INITIAL' }, { role: 'assistant', content: 'a'.repeat(180000) },
		{ role: 'user', source: { kind: 'subagent-settled' }, content: 'done' }];
	await assert.rejects(agy.run({ model: 'test', messages }), { code: 'INVALID_REQUEST' });
	assert.equal(event.reasonCode, 'active-trajectory-over-limit');
	assert.equal(event.essentialBytes, Buffer.byteLength('User: INITIAL\n\nUser: done'));
	assert.equal(event.policyBytes, event.fullTextBytes);
	assert.equal(event.deliveredTextBytes, 0);
});

test('an indivisible CLI request remains an essential overflow', async () => {
	let event;
	const agy = createAgy({ fixOf: () => false, spawn: () => assert.fail('must not spawn'), onBudget: (value) => { event = value; } });
	await assert.rejects(agy.run({ model: 'test', messages: [{ role: 'user', content: 'u'.repeat(180001) }] }), { code: 'INVALID_REQUEST' });
	assert.equal(event.reasonCode, 'essential-over-limit');
	assert.equal(event.essentialBytes, 180001);
	assert.equal(event.deliveredTextBytes, 0);
});
