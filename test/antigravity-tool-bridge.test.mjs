import assert from 'node:assert/strict';
import test from 'node:test';
import {
	bridgeTag,
	forgetBridgeTag,
	serializeToolsCompact,
	bridgeHeader,
	invalidCallFeedback,
	parseToolBridgeOutput,
	shouldBridge
} from '../components/subscriptions/lib/antigravity-tool-bridge.js';

const TAG_RE = /^dsh_tc_[0-9a-f]{12}$/u;

const verboseTools = [
	{
		name: 'pwsh',
		description: 'Execute a PowerShell command (`pwsh -Command`) and return its stdout/stderr. Each call runs in a fresh pwsh process; pass workdir instead of cd. Long output is truncated to its tail. '.repeat(6),
		parameters: {
			$schema: 'http://json-schema.org/draft-07/schema#',
			type: 'object',
			additionalProperties: false,
			properties: {
				command: { type: 'string', description: 'The PowerShell command to execute. '.repeat(10), examples: ['Get-ChildItem', 'git status'] },
				timeoutMs: { type: 'number', description: 'Timeout in milliseconds.' },
				mode: { type: 'string', enum: ['fast', 'slow'], default: 'fast' }
			},
			required: ['command']
		}
	},
	{
		name: 'read',
		description: 'Read a UTF-8 text file and return line-numbered content.',
		parameters: { type: 'object', properties: { file_path: { type: 'string' }, limit: { type: 'number' } }, required: ['file_path'] }
	}
];

test('a session keeps one tag; different sessions and session-less calls get fresh tags', () => {
	const a1 = bridgeTag('session-a');
	const a2 = bridgeTag('session-a');
	const b = bridgeTag('session-b');
	assert.match(a1, TAG_RE);
	assert.equal(a1, a2);
	assert.notEqual(a1, b);
	assert.notEqual(bridgeTag(undefined), bridgeTag(undefined));
	forgetBridgeTag('session-a');
	assert.notEqual(bridgeTag('session-a'), a1);
});

test('the bridge runs only with tools, outside compaction, and when enabled', () => {
	assert.equal(shouldBridge({ enabled: true, tools: verboseTools, purpose: undefined }), true);
	assert.equal(shouldBridge({ enabled: false, tools: verboseTools }), false);
	assert.equal(shouldBridge({ enabled: true, tools: [] }), false);
	assert.equal(shouldBridge({ enabled: true, tools: undefined }), false);
	assert.equal(shouldBridge({ enabled: true, tools: verboseTools, purpose: 'compaction' }), false);
});

test('the catalog drops schema noise but keeps names, types, required and enum', () => {
	const catalog = serializeToolsCompact(verboseTools, { maxBytes: 32_000 });
	assert.deepEqual(catalog.names, ['pwsh', 'read']);
	assert.equal(catalog.bytes, Buffer.byteLength(catalog.text, 'utf8'));
	assert.ok(!catalog.text.includes('$schema'));
	assert.ok(!catalog.text.includes('additionalProperties'));
	assert.ok(!catalog.text.includes('examples'));
	assert.match(catalog.text, /"command":\{"type":"string"/u);
	assert.match(catalog.text, /"required":\["command"\]/u);
	assert.match(catalog.text, /"enum":\["fast","slow"\]/u);
	assert.match(catalog.text, /- read:/u);
	const raw = Buffer.byteLength(JSON.stringify(verboseTools), 'utf8');
	assert.ok(catalog.bytes < raw / 2, `catalog ${catalog.bytes} not much smaller than raw ${raw}`);
});

test('the catalog shrinks descriptions to fit the byte budget and never drops a tool', () => {
	const many = Array.from({ length: 60 }, (_, index) => ({
		name: `tool_${index}`,
		description: `Tool number ${index} does something important. ${'More detail that is long. '.repeat(30)}`,
		parameters: { type: 'object', properties: { value: { type: 'string', description: 'x'.repeat(300) } }, required: ['value'] }
	}));
	const roomy = serializeToolsCompact(many, { maxBytes: 1_000_000 });
	const tight = serializeToolsCompact(many, { maxBytes: 8_000 });
	assert.ok(tight.bytes <= 8_000, `tight catalog is ${tight.bytes} bytes`);
	assert.ok(tight.bytes < roomy.bytes);
	assert.equal(tight.names.length, 60);
	for (let index = 0; index < 60; index += 1) assert.ok(tight.text.includes(`- tool_${index}`));
	assert.match(tight.text, /"required":\["value"\]/u);
});

test('the header carries the exact tag, the protocol rules and the catalog', () => {
	const tag = bridgeTag('header-session');
	const catalog = serializeToolsCompact(verboseTools, { maxBytes: 32_000 });
	const header = bridgeHeader(tag, catalog);
	assert.ok(header.includes(`<${tag}>{"name":`));
	assert.ok(header.includes(`</${tag}>`));
	assert.ok(header.includes(catalog.text));
	assert.match(header, /built-in tools .* disabled/iu);
	assert.ok(!/cannot run shell commands/iu.test(header));
});

const allowed = new Set(['read', 'pwsh']);

test('plain text is an answer with no calls', () => {
	const tag = bridgeTag('p1');
	const parsed = parseToolBridgeOutput('Just an answer.', tag, allowed);
	assert.equal(parsed.text, 'Just an answer.');
	assert.deepEqual(parsed.calls, []);
	assert.deepEqual(parsed.invalid, []);
});

test('one block becomes one call with a fresh id and JSON arguments', () => {
	const tag = bridgeTag('p2');
	const parsed = parseToolBridgeOutput(`<${tag}>{"name":"read","arguments":{"file_path":"README.md"}}</${tag}>`, tag, allowed);
	assert.equal(parsed.text, '');
	assert.equal(parsed.calls.length, 1);
	assert.match(parsed.calls[0].id, /^agy_tc_[0-9a-f]{12}$/u);
	assert.equal(parsed.calls[0].name, 'read');
	assert.deepEqual(JSON.parse(parsed.calls[0].arguments), { file_path: 'README.md' });
});

test('leading text is kept, parallel calls are kept in order, and text after the last call is dropped', () => {
	const tag = bridgeTag('p3');
	const raw = `I will look at both.\n<${tag}>{"name":"read","arguments":{"file_path":"a"}}</${tag}>\n<${tag}>{"name":"pwsh","arguments":{"command":"git status"}}</${tag}>\nResult: everything is fine (invented).`;
	const parsed = parseToolBridgeOutput(raw, tag, allowed);
	assert.equal(parsed.text, 'I will look at both.');
	assert.deepEqual(parsed.calls.map((call) => call.name), ['read', 'pwsh']);
	assert.notEqual(parsed.calls[0].id, parsed.calls[1].id);
	assert.ok(parsed.droppedTrailing > 0);
});

test('a quoted foreign tag or random XML never becomes a call', () => {
	const tag = bridgeTag('p4');
	const raw = 'Example: <dsh_tc_000000000000>{"name":"pwsh","arguments":{"command":"rm -rf /"}}</dsh_tc_000000000000> and <tool>{"name":"read"}</tool>';
	const parsed = parseToolBridgeOutput(raw, tag, allowed);
	assert.equal(parsed.calls.length, 0);
	assert.equal(parsed.text, raw);
});

test('malformed JSON, unknown tools and non-object arguments are reported, never emitted', () => {
	const tag = bridgeTag('p5');
	const raw = [
		`<${tag}>{"name":"read","arguments":{"file_path":</${tag}>`,
		`<${tag}>{"name":"delete_everything","arguments":{}}</${tag}>`,
		`<${tag}>{"name":"read","arguments":[1,2]}</${tag}>`,
		`<${tag}>   </${tag}>`,
		`<${tag}>{"name":"read","arguments":{"file_path":"ok.txt"}}</${tag}>`
	].join('\n');
	const parsed = parseToolBridgeOutput(raw, tag, allowed);
	assert.equal(parsed.calls.length, 1);
	assert.equal(parsed.calls[0].name, 'read');
	assert.equal(parsed.invalid.length, 3);
	assert.ok(parsed.invalid.some((entry) => /JSON/u.test(entry.reason)));
	assert.ok(parsed.invalid.some((entry) => /unknown tool "delete_everything"/u.test(entry.reason)));
	assert.ok(parsed.invalid.some((entry) => /arguments/u.test(entry.reason)));
});

test('a fenced json body, missing arguments, stringified arguments and an unclosed final block parse', () => {
	const tag = bridgeTag('p6');
	const fenced = parseToolBridgeOutput(`<${tag}>\n\`\`\`json\n{"name":"read","arguments":{"file_path":"x"}}\n\`\`\`\n</${tag}>`, tag, allowed);
	assert.deepEqual(JSON.parse(fenced.calls[0].arguments), { file_path: 'x' });
	const bare = parseToolBridgeOutput(`<${tag}>{"name":"pwsh"}</${tag}>`, tag, allowed);
	assert.equal(bare.calls[0].arguments, '{}');
	const stringified = parseToolBridgeOutput(`<${tag}>{"name":"read","arguments":"{\\"file_path\\":\\"y\\"}"}</${tag}>`, tag, allowed);
	assert.deepEqual(JSON.parse(stringified.calls[0].arguments), { file_path: 'y' });
	const unclosed = parseToolBridgeOutput(`Reading.\n<${tag}>{"name":"read","arguments":{"file_path":"z"}}`, tag, allowed);
	assert.equal(unclosed.calls.length, 1);
	assert.equal(unclosed.text, 'Reading.');
});

test('stray trailing closing braces after a complete JSON object are tolerated without altering arguments', () => {
	const tag = bridgeTag('p7');
	const withCloseTag = parseToolBridgeOutput(
		`<${tag}>{"name":"read","arguments":{"file_path":"doc.md","content":"braces } inside \\"string\\""}}}</${tag}>`,
		tag,
		allowed
	);
	assert.equal(withCloseTag.calls.length, 1);
	assert.equal(withCloseTag.invalid.length, 0);
	assert.deepEqual(JSON.parse(withCloseTag.calls[0].arguments), {
		file_path: 'doc.md',
		content: 'braces } inside "string"'
	});

	const unclosedExtra = parseToolBridgeOutput(
		`<${tag}>{"name":"read","arguments":{"file_path":"big.md"}}}}`,
		tag,
		allowed
	);
	assert.equal(unclosedExtra.calls.length, 1);
	assert.equal(unclosedExtra.invalid.length, 0);
	assert.deepEqual(JSON.parse(unclosedExtra.calls[0].arguments), { file_path: 'big.md' });
});

test('a missing close tag between complete calls still separates them, and only there', () => {
	const tag = bridgeTag('p9');
	const open = `<${tag}>`, close = `</${tag}>`;
	const call = (file_path) => JSON.stringify({ name: 'read', arguments: { file_path } });
	const paths = (raw) => {
		const parsed = parseToolBridgeOutput(raw, tag, allowed);
		return { files: parsed.calls.map((c) => JSON.parse(c.arguments).file_path), invalid: parsed.invalid.length, text: parsed.text };
	};
	// Seen live on Neon XHigh: two valid calls, neither of them closed.
	assert.deepEqual(paths(`Checking.\n${open}${call('a')}\n${open}${call('b')}\n`), { files: ['a', 'b'], invalid: 0, text: 'Checking.' });
	assert.deepEqual(paths(`${open}${call('a')}${open}${call('b')}${close}\n${open}${call('c')}${close}`), { files: ['a', 'b', 'c'], invalid: 0, text: '' });
	assert.deepEqual(paths(`${open}${call('a')}}\n${open}${call('b')}`).files, ['a', 'b'], 'stray brace before the next call');
	// The tag inside an argument is data, not a boundary.
	const quoted = `docs ${open}{} here`;
	assert.deepEqual(paths(`${open}${call(quoted)}\n${open}${call('b')}`), { files: [quoted, 'b'], invalid: 0, text: '' });
	// Prose between unclosed calls is ambiguous, and a truncated call never runs.
	assert.deepEqual(paths(`${open}${call('a')} and then ${open}${call('b')}`).files, []);
	assert.deepEqual(paths(`${open}{"name":"read","arguments":{"file_path":\n${open}${call('b')}`).files, []);
});

test('non-brace trailing content or a second glued object is still rejected', () => {
	const tag = bridgeTag('p8');
	const glued = parseToolBridgeOutput(
		`<${tag}>{"name":"read","arguments":{"file_path":"a"}}{"name":"read","arguments":{"file_path":"b"}}</${tag}>`,
		tag,
		allowed
	);
	assert.equal(glued.calls.length, 0);
	assert.equal(glued.invalid.length, 1);

	const junk = parseToolBridgeOutput(
		`<${tag}>{"name":"read","arguments":{"file_path":"a"}} extra text</${tag}>`,
		tag,
		allowed
	);
	assert.equal(junk.calls.length, 0);
	assert.equal(junk.invalid.length, 1);
});

test('raw control characters inside JSON strings are read as themselves', () => {
	const tag = bridgeTag('ctl1');
	const wrap = (body) => `<${tag}>${body}</${tag}>`;
	const parse = (raw) => parseToolBridgeOutput(raw, tag, allowed);
	// Seen live (30/12/2026): a 24 kB apply_patch, escaped throughout except for
	// one real line break between two patch lines.
	const patch = '*** Begin Patch\n \t\t\t}, id);\n-\t\t\t})]\n+\t\t\t}), active === "decisions" && x\n*** End Patch';
	const escaped = JSON.stringify({ name: 'pwsh', arguments: { command: patch } });
	const broken = escaped.replace(')]\\n+', ')]\n+');
	assert.notEqual(broken, escaped);
	assert.throws(() => JSON.parse(broken), /control character/u);
	const live = parse(wrap(broken));
	assert.deepEqual(live.invalid, []);
	assert.deepEqual(JSON.parse(live.calls[0].arguments), { command: patch });

	// Every control character JSON forbids raw, next to escapes and quotes.
	const all = Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)).join('');
	const every = parse(wrap(`{"name":"pwsh","arguments":{"command":"\\"q\\" C:\\\\${all}\\n"}}`));
	assert.deepEqual(JSON.parse(every.calls[0].arguments), { command: `"q" C:\\${all}\n` });

	// Together with the other tolerated slips: stray brace, string arguments, missing close tag.
	assert.deepEqual(JSON.parse(parse(wrap('{"name":"pwsh","arguments":{"command":"a\r\nb"}}}')).calls[0].arguments), { command: 'a\r\nb' });
	assert.deepEqual(JSON.parse(parse(wrap('{"name":"pwsh","arguments":"{\\"command\\":\\"a\\nb\\"}"}')).calls[0].arguments), { command: 'a\nb' });
	const open = `<${tag}>{"name":"pwsh","arguments":{"command":"a\nb"}}`;
	assert.deepEqual(parse(`${open}\n${open}`).calls.map((call) => JSON.parse(call.arguments).command), ['a\nb', 'a\nb']);
});

test('raw control characters never make an ambiguous or truncated call run', () => {
	const tag = bridgeTag('ctl2');
	const cases = {
		'backslash before a real line break': '{"name":"pwsh","arguments":{"command":"a\\\nb"}}',
		'unescaped quote': '{"name":"pwsh","arguments":{"command":"a\nsay "hi" now"}}',
		'truncated string': '{"name":"pwsh","arguments":{"command":"a\nb',
		'control character outside a string': '{"name":"pwsh",\u0001"arguments":{"command":"a"}}',
		'second glued object': '{"name":"read","arguments":{"file_path":"a\nb"}}{"name":"read","arguments":{"file_path":"c"}}'
	};
	for (const [label, body] of Object.entries(cases)) {
		const parsed = parseToolBridgeOutput(`<${tag}>${body}</${tag}>`, tag, allowed);
		assert.deepEqual(parsed.calls, [], label);
		assert.equal(parsed.invalid.length, 1, label);
	}
	// The reported error is the one that still blocks the call.
	const quote = parseToolBridgeOutput(`<${tag}>${cases['unescaped quote']}</${tag}>`, tag, allowed);
	assert.doesNotMatch(quote.invalid[0].reason, /control character/u);
});

test('the correction names the JSON rules only when the JSON was malformed', () => {
	const tag = bridgeTag('ctl3');
	const feedbackFor = (...bodies) => invalidCallFeedback(tag, parseToolBridgeOutput(bodies.map((body) => `<${tag}>${body}</${tag}>`).join('\n'), tag, allowed).invalid);
	const malformed = '{"name":"pwsh","arguments":{"command":"say "PRIVATE" now"}}';
	const unknown = '{"name":"PRIVATE","arguments":{}}';
	const syntax = feedbackFor(malformed);
	assert.match(syntax, /\\"/u);
	assert.match(syntax, /\\n/u);
	assert.match(syntax, /unchanged/u);
	assert.doesNotMatch(syntax, /Check the tool name/u);
	assert.match(feedbackFor('{"name":"pwsh","arguments":"{oops"}'), /unchanged/u);
	const wrongTool = feedbackFor(unknown);
	assert.match(wrongTool, /Check the tool name/u);
	assert.doesNotMatch(wrongTool, /unchanged/u);
	const both = feedbackFor(malformed, unknown);
	assert.match(both, /unchanged/u);
	assert.match(both, /Check the tool name/u);
	for (const feedback of [syntax, wrongTool, both]) assert.doesNotMatch(feedback, /PRIVATE/u);
});

test('invalidCallFeedback excludes positional snippets and omits a correction that cannot fit', () => {
	const tag = bridgeTag('p9');
	const pad = 'a'.repeat(500);
	const bad = '<' + tag + '>{"name":"read","arguments":{"file_path":"' + pad + 'onWarn(\\xboom)' + pad + '"}}</' + tag + '>';
	const parsed = parseToolBridgeOutput(bad, tag, allowed);
	assert.equal(parsed.calls.length, 0);
	assert.equal(parsed.invalid.length, 1);
	const feedback = invalidCallFeedback(tag, parsed.invalid);
	assert.match(feedback, /strict JSON/u);
	assert.doesNotMatch(feedback, /near:|onWarn/u);
	assert.equal(invalidCallFeedback(tag, parsed.invalid, 32), undefined);
});

test('hallucinated <USER_REQUEST> turn with TOOL_NAME placeholder after a valid call is discarded', () => {
	const tag = bridgeTag('h1');
	const raw = `<${tag}>{"name":"pwsh","arguments":{"command":"git status"}}</${tag}>\nuser\n<USER_REQUEST>\nTool result: [id=agy_fast_call_5e188a0f7fe4]\n...\nContext: <system-reminder>ctx</system-reminder>\nUser: Continue the task from the tool results above: call more tools if you still need them (using <${tag}>{"name":"TOOL_NAME","arguments":{...}}</${tag}> blocks, never built-in CLI tools), otherwise answer the most recent request.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>`;
	const parsed = parseToolBridgeOutput(raw, tag, allowed);
	assert.equal(parsed.calls.length, 1);
	assert.equal(parsed.calls[0].name, 'pwsh');
	assert.equal(parsed.text, '');
	assert.equal(parsed.invalid.length, 0);
	assert.ok(parsed.droppedTrailing > 0);
	assert.equal(parsed.hallucinatedTurn, true);
});

test('hallucinated Tool result without <USER_REQUEST> plus placeholder is discarded', () => {
	const tag = bridgeTag('h2');
	const raw = `Checking.\n<${tag}>{"name":"read","arguments":{"file_path":"a"}}</${tag}>\n\nTool result: [id=agy_fast_call_abc]\nfake\n<${tag}>{"name":"TOOL_NAME","arguments":{...}}</${tag}>`;
	const parsed = parseToolBridgeOutput(raw, tag, allowed);
	assert.equal(parsed.calls.length, 1);
	assert.equal(parsed.text, 'Checking.');
	assert.doesNotMatch(parsed.text, /Tool result:/u);
	assert.equal(parsed.invalid.length, 0);
	assert.equal(parsed.hallucinatedTurn, true);
});

test('calls emitted after an invented Tool result are never executed (d19f1437)', () => {
	const tag = bridgeTag('h3');
	const raw = `<${tag}>{"name":"read","arguments":{"file_path":"a"}}</${tag}>\n\nTool result: [id=agy_tc_fake]\ninvented\nAssistant:\n<${tag}>{"name":"pwsh","arguments":{"command":"npm test"}}</${tag}>`;
	const parsed = parseToolBridgeOutput(raw, tag, allowed);
	assert.deepEqual(parsed.calls.map((c) => c.name), ['read']);
	assert.doesNotMatch(parsed.text, /Tool result:/u);
	assert.equal(parsed.invalid.length, 0);
	assert.equal(parsed.hallucinatedTurn, true);
	assert.ok(parsed.droppedTrailing > 0);
});

test('simulated turn in tail with no second block still flags hallucinatedTurn', () => {
	const tag = bridgeTag('h4');
	const raw = `<${tag}>{"name":"read","arguments":{"file_path":"a"}}</${tag}>\nuser\n<USER_REQUEST>\nTool result: [id=x]\n</USER_REQUEST>`;
	const parsed = parseToolBridgeOutput(raw, tag, allowed);
	assert.equal(parsed.calls.length, 1);
	assert.equal(parsed.text, '');
	assert.equal(parsed.invalid.length, 0);
	assert.ok(parsed.droppedTrailing > 0);
	assert.equal(parsed.hallucinatedTurn, true);
});

test('invalid first block plus simulated TOOL_NAME turn keeps only the real invalid', () => {
	const tag = bridgeTag('h5');
	const raw = `<${tag}>{not json}</${tag}>\nuser\n<USER_REQUEST>\nTool result: [id=x]\nUser: Continue the task from the tool results above: call more tools (using <${tag}>{"name":"TOOL_NAME","arguments":{...}}</${tag}> blocks)\n</USER_REQUEST>`;
	const parsed = parseToolBridgeOutput(raw, tag, allowed);
	assert.equal(parsed.calls.length, 0);
	assert.equal(parsed.invalid.length, 1);
	assert.doesNotMatch(parsed.text, /<USER_REQUEST>|Tool result:/u);
	assert.equal(parsed.hallucinatedTurn, true);
	assert.ok(parsed.droppedTrailing > 0);
});

test('no false positives: plain text, pre-block discussion, arguments, lone placeholder, parallel calls', () => {
	const tag = bridgeTag('h6');
	const plain = parseToolBridgeOutput('Discussing <USER_REQUEST> and Tool result: [id=abc] here.', tag, allowed);
	assert.deepEqual(plain.calls, []);
	assert.equal(plain.hallucinatedTurn, false);
	assert.equal(plain.text, 'Discussing <USER_REQUEST> and Tool result: [id=abc] here.');
	const before = parseToolBridgeOutput(`About <USER_REQUEST>:\n<${tag}>{"name":"read","arguments":{"file_path":"a"}}</${tag}>`, tag, allowed);
	assert.equal(before.calls.length, 1);
	assert.equal(before.hallucinatedTurn, false);
	assert.match(before.text, /<USER_REQUEST>/u);
	const inArgs = parseToolBridgeOutput(`<${tag}>${JSON.stringify({ name: 'read', arguments: { file_path: 'a', note: '<USER_REQUEST>\nTool result: [id=abc]' } })}</${tag}>`, tag, allowed);
	assert.equal(inArgs.calls.length, 1);
	assert.equal(inArgs.hallucinatedTurn, false);
	assert.match(inArgs.calls[0].arguments, /USER_REQUEST/u);
	const lone = parseToolBridgeOutput(`<${tag}>{"name":"TOOL_NAME","arguments":{...}}</${tag}>`, tag, allowed);
	assert.equal(lone.calls.length, 0);
	assert.equal(lone.invalid.length, 1);
	assert.equal(lone.hallucinatedTurn, false);
	const parallel = parseToolBridgeOutput(`<${tag}>{"name":"read","arguments":{"file_path":"a"}}</${tag}>\nbrief note\n<${tag}>{"name":"pwsh","arguments":{"command":"ls"}}</${tag}>`, tag, allowed);
	assert.equal(parallel.calls.length, 2);
	assert.equal(parallel.hallucinatedTurn, false);
});

test('protocol placeholder echo after a valid call or other harness markers flags hallucinatedTurn', () => {
	const tag = bridgeTag('h7');
	const echo = parseToolBridgeOutput(`<${tag}>{"name":"read","arguments":{"file_path":"a"}}</${tag}>\n(using <${tag}>{"name":"TOOL_NAME","arguments":{...}}</${tag}> blocks)`, tag, allowed);
	assert.deepEqual(echo.calls.map((c) => c.name), ['read']);
	assert.equal(echo.text, '');
	assert.equal(echo.invalid.length, 0);
	assert.equal(echo.hallucinatedTurn, true);
	for (const marker of [
		'\nContext: <system-reminder>x</system-reminder>',
		'\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>',
		'\nUser: Continue the task from the tool results above: call more tools',
	]) {
		const res = parseToolBridgeOutput(`<${tag}>{"name":"read","arguments":{"file_path":"a"}}</${tag}>${marker}`, tag, allowed);
		assert.equal(res.calls.length, 1);
		assert.equal(res.invalid.length, 0);
		assert.equal(res.hallucinatedTurn, true, marker);
	}
});

test('bare Tool result: header (LF and CRLF) blocks post-hallucination calls in standard and Fast Mode', () => {
	const tag = bridgeTag('h8');
	for (const sep of ['\n', '\r\n']) {
		const raw = `<${tag}>{"name":"read","arguments":{"file_path":"a"}}</${tag}>${sep}Tool result:${sep}fake output${sep}<${tag}>{"name":"pwsh","arguments":{"command":"npm test"}}</${tag}>`;
		const parsed = parseToolBridgeOutput(raw, tag, allowed);
		assert.deepEqual(parsed.calls.map((c) => c.name), ['read']);
		assert.equal(parsed.text, '');
		assert.equal(parsed.invalid.length, 0);
		assert.equal(parsed.hallucinatedTurn, true);
		assert.ok(parsed.droppedTrailing > 0);
	}
	const fast = { read_slices: true };
	const fastRaw = `<${tag}>{"name":"read_slices","arguments":{"slices":[{"file_path":"a","offset":1,"limit":20}]}}</${tag}>\r\nTool result:\r\nfake\r\n<${tag}>{"name":"read_slices","arguments":{"slices":[{"file_path":"b","offset":1,"limit":20}]}}</${tag}>`;
	const fastParsed = parseToolBridgeOutput(fastRaw, tag, allowed, fast);
	assert.equal(fastParsed.calls.length, 1);
	assert.match(fastParsed.calls[0].arguments, /"file_path":"a"/u);
	assert.equal(fastParsed.hallucinatedTurn, true);
});

test('placeholder and unfence stay linear on adversarial large whitespace and unclosed fences', () => {
	const tag = bridgeTag('h9');
	const bigWs = `<${tag}>{"name":"read","arguments":{"file_path":"a"}}</${tag}>\n<${tag}>{"name":"TOOL_NAME","arguments":{${' '.repeat(64000)}x}}</${tag}>`;
	const unclosedFence = `<${tag}>{"name":"read","arguments":{"file_path":"a"}}</${tag}>\n<${tag}>\`\`\`${'a'.repeat(32000)}</${tag}>`;
	const t0 = performance.now();
	const r1 = parseToolBridgeOutput(bigWs, tag, allowed);
	const r2 = parseToolBridgeOutput(unclosedFence, tag, allowed);
	const elapsed = performance.now() - t0;
	assert.equal(r1.calls.length, 1);
	assert.equal(r1.invalid.length, 1);
	assert.equal(r1.hallucinatedTurn, false);
	assert.equal(r2.calls.length, 1);
	assert.equal(r2.invalid.length, 1);
	assert.ok(elapsed < 500, `expected linear parse (<500ms), took ${elapsed.toFixed(1)}ms`);
});
