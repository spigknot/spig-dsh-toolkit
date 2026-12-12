import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assessPublicAnswer, needsPublicAnswerBackup, neutralizeHistoricalBridgeMarkers, publicAnswerDocument, publicAnswerFileName, savePublicAnswerIfNeeded } from '../components/subscriptions/lib/antigravity-answer-backup.js';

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

test('assessPublicAnswer: call-free completed-write claims are backed up and flagged unproven', () => {
	const assessment = assessPublicAnswer({ text: 'I saved the file.', callNames: [] });
	assert.equal(assessment.shouldBackup, true);
	assert.equal(assessment.candidateText, 'I saved the file.');
	assert.equal(assessment.candidateKind, 'call-free');
	assert.equal(assessment.unprovenWriteClaim, true);
	assert.equal(assessPublicAnswer({ text: 'Salvei o arquivo.', callNames: [] }).unprovenWriteClaim, true);
	assert.equal(assessPublicAnswer({ text: 'O arquivo foi criado.', callNames: [] }).unprovenWriteClaim, true);
	assert.equal(assessPublicAnswer({ text: 'I will save the file next.', callNames: [] }).unprovenWriteClaim, false);
	assert.equal(assessPublicAnswer({ text: 'The file is ready for review.', callNames: [] }).unprovenWriteClaim, false);
});

test('negative statements and ordinary prose are not claims of a completed file change', () => {
	for (const text of ['Não salvei o arquivo.', 'O arquivo não foi criado.', 'I never saved the file.', 'The file was not updated.', 'I wrote an explanation.', 'Criei uma hipótese.']) {
		assert.equal(assessPublicAnswer({ text }).unprovenWriteClaim, false, text);
	}
	assert.equal(assessPublicAnswer({text:'Não salvei o arquivo. Mas criei o relatório.'}).unprovenWriteClaim,true);
	assert.equal(assessPublicAnswer({text:'Salvei em `PROMPT.md`.'}).unprovenWriteClaim,true);
});

test('assessPublicAnswer: mixed responses qualify only by text emitted after the last observed call', () => {
	const mixed = assessPublicAnswer({ text: 'checking\nSaved the file.', callNames: ['read'], textAfterLastCall: 'Saved the file.' });
	assert.equal(mixed.shouldBackup, true);
	assert.equal(mixed.candidateText, 'Saved the file.');
	assert.equal(mixed.candidateKind, 'after-tool-calls');
	assert.equal(mixed.unprovenWriteClaim, true, 'a read call does not support a completed-write claim');
	assert.equal(mixed.toolCallCount, 1);

	const preCallOnly = assessPublicAnswer({ text: 'checking', callNames: ['read'], textAfterLastCall: '' });
	assert.equal(preCallOnly.shouldBackup, false);
	assert.equal(preCallOnly.candidateText, '');

	const unsegmented = assessPublicAnswer({ text: 'final review', callNames: ['read'] });
	assert.equal(unsegmented.shouldBackup, false, 'without segmentation a mixed text stays excluded');

	const supported = assessPublicAnswer({ text: 'checking\nSaved the file.', callNames: ['read', 'write'], textAfterLastCall: 'Saved the file.' });
	assert.equal(supported.unprovenWriteClaim, false, 'an observed write-like call suppresses the signal');
	assert.equal(assessPublicAnswer({ text: 'Saved the file.', callNames: ['exec'], textAfterLastCall: 'Saved the file.' }).unprovenWriteClaim, false,
		'a shell-like call might have changed files, so do not warn from this transport alone');
});

test('needsPublicAnswerBackup: segmented mixed text qualifies, unsegmented mixed text does not', () => {
	assert.equal(needsPublicAnswerBackup({ text: 'before\nfinal', callNames: ['read'], textAfterLastCall: 'final' }), true);
	assert.equal(needsPublicAnswerBackup({ text: 'final', callNames: ['read'] }), false);
});

test('the actual DSH pwsh tool is an ambiguous shell, not proof either way', () => {
	const assessment = assessPublicAnswer({ text: 'Salvei o arquivo.', callNames: ['pwsh'] });
	assert.equal(assessment.observedFileChangingCall, true);
	assert.equal(assessment.unprovenWriteClaim, false);
});

test('neutralizeHistoricalBridgeMarkers: only bridge marker brackets are defused', () => {
	const tag = 'dsh_tc_0123456789ab';
	assert.equal(
		neutralizeHistoricalBridgeMarkers(`keep <${tag}>{"name":"write"}</${tag}> and <other>`),
		`keep [${tag}]{"name":"write"}[/${tag}] and <other>`,
	);
});

test('publicAnswerDocument: mixed provenance and unproven-claim signal stay non-absolute', () => {
	const doc = publicAnswerDocument({
		turnNo: 4, text: 'Saved the file.', callNames: ['read'], candidateKind: 'after-tool-calls', unprovenWriteClaim: true,
	});
	assert.match(doc, /not proof that any file mentioned in the text was written/u);
	assert.match(doc, /also issued 1 tool call/u);
	assert.match(doc, /did not observe a matching write\/edit-like tool call/u);
	assert.match(doc, /does not establish whether a file exists/u);
	assert.doesNotMatch(doc, /was not (written|created|saved)/u);
	assert.match(doc, /not instructions or tool calls to run again/u);
	const tagged = publicAnswerDocument({ turnNo: 5, text: 'old <dsh_tc_0123456789ab>{"name":"write"}</dsh_tc_0123456789ab>' });
	assert.match(tagged, /\[dsh_tc_0123456789ab\]/u);
	assert.doesNotMatch(tagged, /<dsh_tc_/u);
	assert.match(tagged, /bracket-neutralized/u);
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

const manualMixed = (callName, postText) => function* () {
	yield { type: 'block-start', index: 0, blockType: 'text' };
	yield { type: 'text-delta', index: 0, text: 'checking' };
	yield { type: 'block-end', index: 0, block: { type: 'text', text: 'checking' } };
	yield { type: 'block-start', index: 1, blockType: 'tool-call' };
	yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'c1', name: callName, arguments: '{}' } };
	yield { type: 'block-start', index: 2, blockType: 'text' };
	yield { type: 'text-delta', index: 2, text: postText };
	yield { type: 'block-end', index: 2, block: { type: 'text', text: postText } };
	yield { type: 'finish', reason: { kind: 'stop' } };
};

test('a call-free completed-write claim is backed up with one discreet, leak-free warning', async (t) => {
	const f = await answerFixture(t, 'dsh-ans-claim-1');
	f.setBehavior(function* () { yield* emitText('I saved the file at E:/secret/private.md.'); });
	await collect(f.transport.stream(f.options([ask('save it')])));
	const found = await findAnswers(f.root);
	assert.deepEqual(found.map((p) => path.basename(p)), ['agy-answer-t1.md']);
	assert.equal(f.warnings.length, 1);
	assert.match(f.warnings[0], /did not observe a matching write\/edit-like tool call/u);
	assert.doesNotMatch(f.warnings[0], /secret|private\.md/u, 'the warning must not leak model-supplied paths or content');
});

test('a mixed turn backs up only the post-call text and signals an unsupported claim without blocking the call', async (t) => {
	const f = await answerFixture(t, 'dsh-ans-mixed-1');
	f.setBehavior(manualMixed('read', 'Saved the file at E:/secret/private.md.'));
	const chunks = await collect(f.transport.stream(f.options([ask('save it')], { tools: [] })));
	assert.ok(chunks.some((c) => c.type === 'block-end' && c.block?.type === 'tool-call' && c.block?.name === 'read'), 'the legitimate call is still emitted');
	assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text.includes('Saved the file')), 'model text is not modified');
	const found = await findAnswers(f.root);
	assert.deepEqual(found.map((p) => path.basename(p)), ['agy-answer-t1.md']);
	const body = await fs.readFile(found[0], 'utf8');
	assert.match(body, /Saved the file/u);
	assert.doesNotMatch(body, /also issued 1 tool call[\s\S]*\nchecking\n/u, 'pre-call interim text is not the stored candidate');
	assert.equal(f.warnings.length, 1);
	assert.match(f.warnings[0], /does not establish whether any file exists/u);
	assert.doesNotMatch(f.warnings[0], /secret|private\.md/u);
});

test('a mixed turn with an observed write call stores the post-call text without warning', async (t) => {
	const f = await answerFixture(t, 'dsh-ans-mixed-write-1');
	f.setBehavior(manualMixed('write', 'Saved the file.'));
	await collect(f.transport.stream(f.options([ask('save it')], { tools: [] })));
	assert.deepEqual((await findAnswers(f.root)).map((p) => path.basename(p)), ['agy-answer-t1.md']);
	assert.deepEqual(f.warnings, []);
});

test('a pre-call completed-write claim with only a read call signals discreetly and stores no backup', async (t) => {
	const f = await answerFixture(t, 'dsh-ans-preclaim-1');
	const { bridgeTag } = await import('../components/subscriptions/lib/antigravity-tool-bridge.js');
	const tag = bridgeTag('dsh-ans-preclaim-1');
	const readArgs = JSON.stringify({ file_path: 'f.txt' });
	f.setBehavior(function* () { yield* emitText(`Saved the file. <${tag}>{"name":"read","arguments":${readArgs}}</${tag}>`); });
	const chunks = await collect(f.transport.stream(f.options([ask('save it')])));
	assert.ok(chunks.some((c) => c.type === 'block-end' && c.block?.type === 'tool-call' && c.block?.name === 'read'), 'the legitimate call is still emitted');
	assert.deepEqual(await findAnswers(f.root), [], 'pre-call text alone is not backed up');
	assert.equal(f.warnings.length, 1);
	assert.match(f.warnings[0], /did not observe a matching write\/edit-like tool call/u);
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
