import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { needsPublicAnswerBackup, publicAnswerDocument, publicAnswerFileName, savePublicAnswerIfNeeded } from '../components/subscriptions/lib/antigravity-answer-backup.js';

const message = (role, text, source) => ({ role, content: [{ type: 'text', text }], ...(source ? { source: { kind: source } } : {}) });
const ask = (text) => message('user', text, 'user');
const answer = (text) => message('assistant', text, 'model');
const emitText = (text) => [
	{ type: 'block-start', index: 0, blockType: 'text' },
	{ type: 'text-delta', index: 0, text },
	{ type: 'block-end', index: 0, block: { type: 'text', text } },
	{ type: 'finish', reason: { kind: 'stop' } },
];
async function collect(iter) { const chunks = []; for await (const chunk of iter) chunks.push(chunk); return chunks; }
async function findAnswers(root) {
	const out = [];
	const walk = async (dir) => {
		for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) await walk(full);
			else if (entry.name.startsWith('agy-answer-t')) out.push(full);
		}
	};
	await walk(root);
	return out.sort();
}
const TOOLS = [
	{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} } },
	{ name: 'write', description: 'Write a file', parameters: { type: 'object', properties: {} } },
];

test('needsPublicAnswerBackup: only call-free text qualifies (echoes with calls never do)', () => {
	assert.equal(needsPublicAnswerBackup({ text: 'final review', callNames: [] }), true);
	assert.equal(needsPublicAnswerBackup({ text: 'final review', callNames: ['read'] }), false);
	assert.equal(needsPublicAnswerBackup({ text: 'final review', callNames: ['read', 'grep'] }), false);
	assert.equal(needsPublicAnswerBackup({ text: 'final review', callNames: ['write'] }), false);
	assert.equal(needsPublicAnswerBackup({ text: 'final review', callNames: ['edit'] }), false);
	assert.equal(needsPublicAnswerBackup({ text: '   ', callNames: [] }), false);
	assert.equal(needsPublicAnswerBackup({ text: '', callNames: [] }), false);
	assert.equal(needsPublicAnswerBackup({ text: undefined, callNames: [] }), false);
});

test('publicAnswerFileName is stable per turn and rejects bad turns', () => {
	assert.equal(publicAnswerFileName(1), 'agy-answer-t1.md');
	assert.equal(publicAnswerFileName(52), 'agy-answer-t52.md');
	assert.throws(() => publicAnswerFileName(-1), TypeError);
	assert.throws(() => publicAnswerFileName(1.5), TypeError);
	assert.throws(() => publicAnswerFileName('x'), TypeError);
});

test('publicAnswerDocument states what the file is: the turn text, not proof of a cited file', () => {
	const doc = publicAnswerDocument({ turnNo: 3, text: 'the review' });
	assert.match(doc, /turn: 3/u);
	assert.match(doc, /not proof that any file mentioned in the text was written/u);
	assert.match(doc, /the review/u);
});

test('savePublicAnswerIfNeeded writes once, never overwrites, suffixes retries', async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-answer-unit-'));
	t.after(() => fs.rm(dir, { force: true, recursive: true }));
	const first = await savePublicAnswerIfNeeded({ dir, turnNo: 7, text: 'hello', callNames: [] });
	assert.equal(first.fileName, 'agy-answer-t7.md');
	assert.equal(await fs.readFile(first.path, 'utf8'), publicAnswerDocument({ turnNo: 7, text: 'hello' }));
	const second = await savePublicAnswerIfNeeded({ dir, turnNo: 7, text: 'hello again', callNames: [] });
	assert.equal(second.fileName, 'agy-answer-t7-r2.md');
	assert.equal(await fs.readFile(first.path, 'utf8'), publicAnswerDocument({ turnNo: 7, text: 'hello' }));
	assert.equal(await savePublicAnswerIfNeeded({ dir, turnNo: 7, text: '', callNames: [] }), undefined);
	await assert.rejects(savePublicAnswerIfNeeded({ dir: 'relative/path', turnNo: 1, text: 'x', callNames: [] }), TypeError);
	assert.deepEqual((await fs.readdir(dir)).sort(), ['agy-answer-t7-r2.md', 'agy-answer-t7.md']);
});

test('after ten colliding names a UUID fallback still saves without overwriting', async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-answer-uuid-'));
	t.after(() => fs.rm(dir, { force: true, recursive: true }));
	const names = ['agy-answer-t5.md', ...Array.from({ length: 9 }, (_, i) => `agy-answer-t5-r${i + 2}.md`)];
	for (const name of names) await fs.writeFile(path.join(dir, name), `prior ${name}`, 'utf8');
	const saved = await savePublicAnswerIfNeeded({ dir, turnNo: 5, text: 'late answer', callNames: [] });
	assert.match(saved.fileName, /^agy-answer-t5-[0-9a-f]{12}\.md$/u);
	assert.equal(await fs.readFile(saved.path, 'utf8'), publicAnswerDocument({ turnNo: 5, text: 'late answer' }));
	for (const name of names) assert.equal(await fs.readFile(path.join(dir, name), 'utf8'), `prior ${name}`);
});

async function answerFixture(t, sessionId) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spig-acp-answer-'));
	const { createAcpTransport } = await import('../components/subscriptions/lib/antigravity-acp-transport.js');
	const events = [], warnings = [];
	let behavior;
	const transport = createAcpTransport({ root, modeOf: () => 'acp', onWarn: (m) => warnings.push(m), clientFactory: () => {
		const c = {
			get alive() { return true; },
			async initialize() {},
			async newSession() { return `agy-${sessionId}`; },
			async loadSession() { return true; },
			async *prompt() { if (behavior) yield* behavior(); else yield* emitText('ok'); },
			dispose() {},
		};
		return c;
	} });
	t.after(async () => { await transport.disposeAll(); await fs.rm(root, { force: true, recursive: true }); });
	const options = (messages, extra) => ({ sessionId, model: 'gemini-4-neon', tools: TOOLS, messages, ...extra });
	return { root, transport, options, warnings, events, setBehavior: (b) => { behavior = b; } };
}

test('a text-only turn stores its public answer per session turn', async (t) => {
	const f = await answerFixture(t, 'dsh-ans-text-1');
	f.setBehavior(function* () { yield* emitText('the full review text'); });
	await collect(f.transport.stream(f.options([ask('review this')])));
	const found = await findAnswers(f.root);
	assert.equal(found.length, 1);
	assert.ok(found[0].endsWith(`agy-answer-t1.md`), `stable name, got ${found[0]}`);
	const body = await fs.readFile(found[0], 'utf8');
	assert.match(body, /the full review text/u);
	assert.match(body, /not proof that any file mentioned/u);
	assert.deepEqual(f.warnings, [], 'a successful backup is silent; only a failure may warn');
});

test('an echoed read is not saved, then the call-free final is saved', async (t) => {
	const f = await answerFixture(t, 'dsh-ans-echo-1');
	const { bridgeTag } = await import('../components/subscriptions/lib/antigravity-tool-bridge.js');
	const tag = bridgeTag('dsh-ans-echo-1');
	const readArgs = JSON.stringify({ file_path: 'f.txt' });
	const first = ask('inspect f');
	f.setBehavior(function* () { yield* emitText(`echo-prefix <${tag}>{"name":"read","arguments":${readArgs}}</${tag}>`); });
	await collect(f.transport.stream(f.options([first])));
	assert.deepEqual(await findAnswers(f.root), [], 'echo text with calls stores nothing');
	// The bridge parser trims kept text, so history must carry the trimmed form.
	const echoed = { role: 'assistant', content: [
		{ type: 'text', text: 'echo-prefix' },
		{ type: 'tool-call', id: 'orig-call-id', name: 'read', arguments: readArgs },
	] };
	f.setBehavior(function* () { yield* emitText('final answer'); });
	await collect(f.transport.stream(f.options([first, echoed, ask('conclude')])));
	const found = await findAnswers(f.root);
	assert.deepEqual(found.map((p) => path.basename(p)), ['agy-answer-t2.md']);
	assert.match(await fs.readFile(found[0], 'utf8'), /final answer/u);
});

test('a turn that issued a file write stores no backup', async (t) => {
	const f = await answerFixture(t, 'dsh-ans-write-1');
	const { bridgeTag } = await import('../components/subscriptions/lib/antigravity-tool-bridge.js');
	const tag = bridgeTag('dsh-ans-write-1');
	const block = `<${tag}>{"name":"write","arguments":{"file_path":"PROMPT.md","content":"v2"}}</${tag}>`;
	f.setBehavior(function* () { yield* emitText(`saving now ${block} done`); });
	const chunks = await collect(f.transport.stream(f.options([ask('save the prompt')])));
	assert.ok(chunks.some((c) => c.type === 'block-end' && c.block?.type === 'tool-call' && c.block?.name === 'write'));
	assert.deepEqual(await findAnswers(f.root), []);
});

test('backups are numbered per turn across an incremental session', async (t) => {
	const f = await answerFixture(t, 'dsh-ans-multi-1');
	const first = ask('first question');
	f.setBehavior(function* () { yield* emitText('first answer'); });
	await collect(f.transport.stream(f.options([first])));
	f.setBehavior(function* () { yield* emitText('second answer'); });
	await collect(f.transport.stream(f.options([first, answer('first answer'), ask('second question')])));
	const found = await findAnswers(f.root);
	assert.deepEqual(found.map((p) => path.basename(p)), ['agy-answer-t1.md', 'agy-answer-t2.md']);
	assert.match(await fs.readFile(found[1], 'utf8'), /second answer/u);
});
