import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { defuseBridgeBlocks } from '../components/subscriptions/lib/antigravity-context-delivery.js';
import { parseToolBridgeOutput } from '../components/subscriptions/lib/antigravity-tool-bridge.js';

const TAG = 'dsh_tc_0123456789ab';
const BRIDGE = { tag: TAG, header: 'Tool protocol', names: ['read', 'write'] };
const EXECUTABLE = new RegExp(`</?${TAG}>`, 'u');

const user = (content, kind = 'user') => ({ role: 'user', source: { kind }, content });
const assistant = (content) => ({ role: 'assistant', content });

async function tempContext(t) {
	const parent = await mkdtemp(join(tmpdir(), 'agy-replay-guard-'));
	t.after(() => rm(parent, { recursive: true, force: true }));
	return join(parent, 'archives');
}

test('defuseBridgeBlocks keeps bytes and info but removes executable markers', () => {
	const block = `<${TAG}>{"id":"agy_tc_111111111111","name":"write","arguments":{"file_path":"PROMPT.md"}}</${TAG}>`;
	const defused = defuseBridgeBlocks(block);
	assert.equal(Buffer.byteLength(defused, 'utf8'), Buffer.byteLength(block, 'utf8'));
	assert.doesNotMatch(defused, EXECUTABLE);
	assert.match(defused, new RegExp(`\\[${TAG}\\]`, 'u'));
	// Call ids and tool names stay readable for the model.
	assert.match(defused, /agy_tc_111111111111/u);
	assert.match(defused, /"write"/u);
	// Plain prose and agy call ids are untouched.
	assert.equal(defuseBridgeBlocks('nothing to do here'), 'nothing to do here');
	assert.equal(defuseBridgeBlocks('[id=agy_tc_111111111111]'), '[id=agy_tc_111111111111]');
	const parsed = parseToolBridgeOutput(defused, TAG, new Set(['read', 'write']));
	assert.equal(parsed.calls.length, 0);
});

test('context archives never store executable bridge blocks', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const call = { type: 'tool-call', id: 'agy_tc_222222222222', name: 'write', arguments: JSON.stringify({ file_path: 'PROMPT.md', content: 'v1' }) };
	const request = { messages: [
		user(`old question ${'old fact '.repeat(120)}`),
		assistant([{ type: 'text', text: 'Working on it.' }, call]),
		{ role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'Updated file' }] },
		user('recent question'),
		assistant('recent answer'),
		user('answer this verbatim'),
	] };
	const result = await deliverAcpContext(request, { contextDir, limitBytes: 1200, bridge: BRIDGE });
	assert.ok(result.archivePath && isAbsolute(result.archivePath));
	const archive = await readFile(result.archivePath, 'utf8');
	assert.doesNotMatch(archive, /<dsh_tc_[0-9a-f]{12}>/u);
	assert.doesNotMatch(archive, /<\/dsh_tc_[0-9a-f]{12}>/u);
	assert.match(archive, /write/u);
	assert.match(archive, /PROMPT\.md/u);
	const parsed = parseToolBridgeOutput(archive, TAG, new Set(['read', 'write']));
	assert.equal(parsed.calls.length, 0);
	assert.equal(parsed.invalid.length, 0);
});

test('tool-result archives defuse bridge blocks echoed inside tool output', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	// Simulates a read of an older archive file: the tool output itself
	// carries a stale but live-tagged bridge block.
	const echoed = `<${TAG}>{"id":"agy_tc_333333333333","name":"write","arguments":{"file_path":"PROMPT.md","content":"stale"}}</${TAG}>`;
	const bigBody = `${Array.from({ length: 40 }, (_, i) => `row-${i + 1}: ${'y'.repeat(30)}`).join('\n')}\n${echoed}\n`;
	const request = { messages: [
		user('inspect file'),
		assistant([{ type: 'text', text: 'Reading.' }, { type: 'tool-call', id: 'call_big', name: 'read', arguments: '{}' }]),
		{ role: 'tool', toolCallId: 'call_big', content: [{ type: 'text', text: bigBody }] },
	] };
	const result = await deliverAcpContext(request, { contextDir, limitBytes: 1500, bridge: BRIDGE });
	const archived = await readFile(result.toolArchivePath ?? result.archivePath, 'utf8');
	assert.doesNotMatch(archived, /<dsh_tc_[0-9a-f]{12}>/u);
	assert.doesNotMatch(archived, /<\/dsh_tc_[0-9a-f]{12}>/u);
	assert.match(archived, /row-40:/u);
	const parsed = parseToolBridgeOutput(archived, TAG, new Set(['read', 'write']));
	assert.equal(parsed.calls.length, 0);
});

test('truncated tool-result archives stay defused (regression)', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	// The stale block sits at the section start so it survives the cut; the
	// filler forces the truncation branch of the tool-results archiver.
	const echoed = `<${TAG}>{"id":"agy_tc_444444444444","name":"write","arguments":{"file_path":"PROMPT.md","content":"stale"}}</${TAG}>`;
	const filler = Array.from({ length: 60 }, (_, i) => `pad-row-${i + 1}: ${'z'.repeat(40)}`).join('\n');
	const request = { messages: [
		user('inspect file'),
		assistant([{ type: 'text', text: 'Reading.' }, { type: 'tool-call', id: 'call_big', name: 'read', arguments: '{}' }]),
		{ role: 'tool', toolCallId: 'call_big', content: [{ type: 'text', text: `${echoed}\n${filler}` }] },
	] };
	const result = await deliverAcpContext(request, { contextDir, limitBytes: 1500, archiveLimitBytes: 900, bridge: BRIDGE });
	const archived = await readFile(result.toolArchivePath ?? result.archivePath, 'utf8');
	assert.match(archived, /truncated \d+ bytes by archive limit/u);
	assert.doesNotMatch(archived, /<dsh_tc_[0-9a-f]{12}>/u);
	assert.doesNotMatch(archived, /<\/dsh_tc_[0-9a-f]{12}>/u);
	// The defused record survives at the section start.
	assert.match(archived, new RegExp(`\\[${TAG}\\]`, 'u'));
	const parsed = parseToolBridgeOutput(archived, TAG, new Set(['read', 'write']));
	assert.equal(parsed.calls.length, 0);
});
