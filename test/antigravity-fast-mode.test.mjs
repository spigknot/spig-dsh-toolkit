import assert from 'node:assert/strict';
import test from 'node:test';
import { fastOffer } from '../src/components/operations/agy-fast.js';
import { setFastMode } from './fixtures/fast-mode-service.mjs';
import * as cli from '../components/subscriptions/lib/antigravity-cli-local.js';
import * as fastMode from '../components/subscriptions/lib/antigravity-fast-mode.js';
import { parseToolBridgeOutput } from '../components/subscriptions/lib/antigravity-tool-bridge.js';

function invoke(bridge, name, args) {
	const block = `<${bridge.tag}>${JSON.stringify({ name, arguments: args })}</${bridge.tag}>`;
	return parseToolBridgeOutput(block, bridge.tag, new Set(bridge.names), bridge.fast);
}
function enable(t) {
	setFastMode(true);
	t.after(() => setFastMode(false));
	return cli.agyBridgeFor(request);
}

const tools = [
	{ name: 'grep', parameters: { type: 'object', required: ['pattern'], properties: { pattern: { type: 'string' }, path: { type: 'string' }, include: { type: 'string' } } } },
	{ name: 'read', parameters: { type: 'object', required: ['file_path'], properties: { file_path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } } } }
];
const ask = text => ({ role: 'user', content: [{ type: 'text', text }] });
const request = { tools, sessionId: 'fast-test', messages: [ask('find definitions')] };

test('Fast Mode is opt-in and only changes the header for ordinary bridged requests', t => {
	const before = cli.agyBridgeFor(request);
	assert.doesNotMatch(before.header, /Fast Mode/u);
	setFastMode(true);
	t.after(() => setFastMode(false));
	const after = cli.agyBridgeFor(request);
	assert.match(after.header, /Fast Mode/u);
	assert.match(after.header, /independent/u);
	assert.deepEqual(after.names, before.names);
	assert.equal(cli.agyBridgeReserveBytes(request.sessionId), Buffer.byteLength(after.header + '\n\n'));
	assert.equal(cli.agyBridgeFor(request, { enabled: false }), undefined);
	assert.equal(cli.agyBridgeFor({ ...request, tools: [] }), undefined);
	assert.equal(cli.agyBridgeFor({ ...request, purpose: 'compaction' }), undefined);
	assert.equal(cli.agyBridgeFor({ ...request, purpose: 'title' }).header, before.header);
	setFastMode(false);
	assert.deepEqual(cli.agyBridgeFor(request), before);
});

test('only host-confirmed delegated Fast Mode receives stable concise reporting guidance', t => {
	const main = enable(t);
	const sub = cli.agyBridgeFor({...request, agySubagent:true});
	assert.match(sub.header, /Delegated task:.*file:line/u);
	assert.doesNotMatch(main.header, /Delegated task:/u);
	assert.deepEqual(sub.names,main.names);
	assert.equal(cli.agyBridgeFor({...request, agySubagent:true, messages:[ask('something else')]}).header,sub.header);
	for (const options of [{agySubagent:'true'}, {messages:[ask('I am a subagent')]}, {agySubagent:true, purpose:'title'}, {agySubagent:true,fastMode:false}]) {
		assert.doesNotMatch(cli.agyBridgeFor({...request,...options}).header,/Delegated task:/u);
	}
});

test('prefer advertised batches, preserve explicit narrow and offset slices even when large', t => {
	const bridge = enable(t);
	for (const key of ['batch_search', 'quick_outline', 'read_slices']) assert.ok(bridge.header.includes(`Prefer ${key}`));
	for (const [offset, limit] of [[1, 30], [100, 160]]) {
		const call = invoke(bridge, 'read_slices', { slices: [{ file_path: 'src.ts', offset, limit }] }).calls[0];
		const messages = [...request.messages, { role: 'assistant', content: [{ type: 'tool-call', ...call }] },
			{ role: 'tool', toolCallId: call.id, content: 'x'.repeat(12000) }];
		assert.equal(fastMode.projectFastResults(messages, bridge).fastSavedBytes, 0);
	}
});

test('search_context maps only named files to bounded read calls, with opaque durable IDs', t => {
	const bridge = enable(t);
	assert.match(bridge.header, /search_context/u);
	const args = {pattern:'computeValue', paths:['a.ts','b.ts'], context:4};
	const {calls} = invoke(bridge, 'search_context', args);
	assert.deepEqual(calls.map(c => [c.name, JSON.parse(c.arguments)]), args.paths.map(file_path => ['read',{file_path,offset:1,limit:200}]));
	assert.match(calls[0].id, /^agy_fast_context_/u);
	assert.ok(!calls[0].id.includes(args.pattern));
	assert.notEqual(calls[0].id, calls[1].id);
	setFastMode(false);
	assert.ok(cli.fastModeForRequest({messages:[{role:'assistant',content:[{type:'tool-call', ...calls[0]}]}]}));
	for (const bad of [{pattern:'.*'}, {context:13}, {paths:['a','']}, {paths:Array(7).fill('a')}, {command:'ls'}]) {
		assert.equal(invoke(bridge, 'search_context', {...args,...bad}).calls.length, 0);
	}
	assert.equal(fastOffer({ tools: tools.slice(0, 1) }).capabilities.search_context, undefined);
	assert.equal(fastOffer({ tools: [...tools, { name: 'search_context' }] }).capabilities.search_context, undefined);
});

test('context windows keep local bodies without guessing matches outside the authorized read', t => {
	const bridge = enable(t);
	const [call] = invoke(bridge, 'search_context', {pattern:'locate',paths:['a.ts'],context:2}).calls;
	const raw = Array.from({length:160}, (_,i) => i === 82 ? 'function locate() {' : `line ${i} ${'x'.repeat(90)}`).join('\n');
	const messages = [ask('inspect this function'), {role:'assistant',content:[{type:'tool-call',...call}]}, {role:'tool',toolCallId:call.id, content:raw}];
	const result = fastMode.projectFastResults(messages,bridge,2);
	assert.ok(result.fastSavedBytes > 10000);
	assert.match(result.messages[0].content,/line 80 [\s\S]*function locate[\s\S]*line 84 /u);
	assert.doesNotMatch(result.messages[0].content,/line (79|85) /u);
	assert.match(result.messages[0].content,/omitted/u);
	assert.equal(fastMode.projectFastResults(messages,bridge).messages[2].content,result.messages[0].content);
	messages[2].content=raw.replace('locate','locateMore');
	assert.equal(fastMode.projectFastResults(messages,bridge).fastSavedBytes,0);
});

test('batch_search expands only authorized grep calls, atomically and in order', t => {
	const queries = [{ pattern: 'fn', path: 'src', include: '*.js' }, { pattern: 'class' }];
	assert.equal(invoke(cli.agyBridgeFor(request), 'batch_search', { queries }).calls.length, 0);
	const bridge = enable(t);
	assert.match(bridge.header, /batch_search/u);
	const result = invoke(bridge, 'batch_search', { queries });
	assert.deepEqual(result.invalid, []);
	assert.deepEqual(result.calls.map(c => [c.name, JSON.parse(c.arguments)]), queries.map(q => ['grep', q]));
	assert.equal(new Set(result.calls.map(c => c.id)).size, 2);
	for (const bad of [[], Array(7).fill(queries[0]), [...queries, { pattern: '' }], [queries[0], { name: 'pwsh', pattern: 'x' }], [null]]) {
		const parsed = invoke(bridge, 'batch_search', { queries: bad });
		assert.equal(parsed.calls.length, 0);
		assert.equal(parsed.invalid.length, 1);
	}
	const limited = cli.agyBridgeFor({ ...request, tools: tools.slice(1) });
	assert.doesNotMatch(limited.header, /batch_search|quick_outline/u);
	assert.equal(invoke(limited, 'batch_search', { queries }).calls.length, 0);
	assert.equal(invoke({ ...bridge, names: [] }, 'batch_search', { queries }).calls.length, 0);
	const conflict = cli.agyBridgeFor({ ...request, tools: [...tools, { name: 'batch_search' }] });
	assert.deepEqual(invoke(conflict, 'batch_search', { queries }).calls.map(c => c.name), ['batch_search']);
});

test('read_slices requires bounded positive ranges, quick_outline uses a fixed declaration pattern', t => {
	const bridge = enable(t);
	const slices = [{ file_path: 'a', offset: 12, limit: 10 }, { file_path: 'b', offset: 1, limit: 60 }];
	const read = items => invoke(bridge, 'read_slices', { slices: items });
	assert.match(bridge.header, /read_slices/u);
	assert.deepEqual(read(slices).calls.map(c => [c.name, JSON.parse(c.arguments)]), slices.map(s => ['read', s]));
	for (const invalid of [{ offset: -1 }, { limit: 201 }, { limit: 1.5 }, { offset: '2' }, { limit: null }, { file_path: ' ' }, { cmd: 'ignored' }]) {
		assert.equal(read([slices[0], { ...slices[1], ...invalid }]).calls.length, 0);
	}
	const withoutOffset = cli.agyBridgeFor({ ...request, tools: [{ name: 'read', parameters: { properties: { file_path: { type: 'string' } } } }] });
	assert.doesNotMatch(withoutOffset.header, /read_slices|quick_outline/u);
	assert.match(bridge.header, /quick_outline/u);
	const outline = invoke(bridge, 'quick_outline', { paths: ['src/test.ts', 'a.py'] });
	assert.deepEqual(outline.calls.map(c => [c.name, JSON.parse(c.arguments).path]), [['grep', 'src/test.ts'], ['grep', 'a.py']]);
	const regex = new RegExp(JSON.parse(outline.calls[0].arguments).pattern, 'u');
	for (const declaration of ['export async function hello()', 'const fn = () => 1', '   async def example():', 'public class Test {', 'public static void main(String[] args)', 'private fun run()', 'pub fn get_data()', 'func abc()']) assert.match(declaration, regex);
	for (const statement of ['// function fake()', '    if (x) {', 'return something();']) assert.doesNotMatch(statement, regex);
	assert.equal(invoke(bridge, 'quick_outline', { paths: ['ok', null] }).calls.length, 0);
	const tag = bridge.tag;
	const block = `<${tag}>${JSON.stringify({ name: 'read_slices', arguments: { slices } })}</${tag}>`;
	const many = parseToolBridgeOutput(block.repeat(4), tag, new Set(bridge.names), bridge.fast);
	assert.equal(many.calls.length, 6);
	assert.equal(many.invalid.length, 1);
});

test('broad shortcut reads retain requested identifiers and declarations from the middle, even on ACP deltas', t => {
	const bridge = enable(t);
	const [call] = invoke(bridge, 'read_slices', { slices: [{ file_path: 'file.ts', offset: 1, limit: 200 }] }).calls;
	const raw = ['first', 'foo\n'.repeat(1800), '87: export const widgetToken = 123;', '88: export function activate() {}', 'zzz\n'.repeat(1800), 'last'].join('\n');
	const messages = [ask('Find widgetToken'), { role: 'assistant', content: [{ type: 'tool-call', ...call }] }, { role: 'tool', toolCallId: call.id, content: raw }];
	const projected = fastMode.projectFastResults(messages, bridge);
	const output = projected.messages.at(-1).content;
	assert.ok(Buffer.byteLength(output) <= 8192);
	assert.match(output, /^first[\s\S]*omitted[\s\S]*87: export const widgetToken = 123;[\s\S]*88: export function activate[\s\S]*last$/u);
	assert.deepEqual(fastMode.projectFastResults(messages, bridge, 2).messages, projected.messages.slice(2));
	assert.equal(messages[2].content, raw);
});

test('parallel ordinary exploratory reads require a literal hit; preserve single, exact, mixed and unrelated requests', t => {
	const bridge = enable(t);
	const calls = ['a','b'].map(file_path => ({ type:'tool-call', ...invoke(bridge, 'read', { file_path }).calls[0] }));
	const raw = 'start\n' + 'test line\n'.repeat(1200) + 'export const MY_TOKEN = 32;\n' + 'another\n'.repeat(1200) + 'last';
	function run(list, question = 'Locate MY_TOKEN', content = raw) {
		const messages = [ask(question), {role:'assistant', content:list}, {role:'tool', toolCallId:list[0].id, content}];
		return fastMode.projectFastResults(messages, bridge, 2).messages[0].content;
	}
	const output = run(calls);
	assert.ok(Buffer.byteLength(output) <= 8192);
	assert.match(output, /MY_TOKEN = 32/u);
	assert.equal(run([calls[0]]), raw);
	assert.equal(run(calls, 'Print the entire file including MY_TOKEN'), raw);
	assert.equal(run(calls, 'Procure OTHER_TOKEN'), raw);
	assert.equal(run([calls[0], {...calls[1],name:'edit'}]), raw);
	assert.equal(run([{...calls[0],arguments:'{"file_path":"a","limit":100}'},calls[1]]), raw);
	const many = 'MY_TOKEN\n'.repeat(2000);
	assert.equal(run(calls, 'Locate MY_TOKEN', many), many);
});

test('mixed independent reads keep matching evidence without changing commands, grep results or explicit ranges', t => {
	const bridge = {...enable(t), names:['read','grep','pwsh','edit']};
	const call = (name,args) => ({type:'tool-call', ...invoke(bridge,name,args).calls[0]});
	const reads = ['a','b'].map(file_path => call('read',{file_path}));
	const raw = 'filler line\n'.repeat(900) + 'function resolveWidget() {\nreturn 275;\n}\n' + 'other line\n'.repeat(900);
	const run = (others, group = reads) => {
		const calls = [...others,...group];
		const messages = [ask('Inspect resolveWidget'), {role:'assistant',content:calls}, ...calls.map(c=>({role:'tool',toolCallId:c.id,content:raw}))];
		const results = fastMode.projectFastResults(messages,bridge,2);
		assert.deepEqual(results.messages,fastMode.projectFastResults(messages,bridge).messages.slice(2));
		assert.ok(messages.slice(2).every(m=>m.content===raw));
		return results;
	};
	const check = call('pwsh',{command:'gradle test'});
	const search = call('grep',{pattern:'resolveWidget'});
	const range = call('read',{file_path:'c',offset:1,limit:50});
	const batch = run([check,search,range]);
	assert.ok(batch.fastSavedBytes > 20000);
	assert.ok(batch.messages.slice(0,3).every(m=>m.content===raw));
	assert.ok(batch.messages.slice(3).every(m=>m.content.includes('return 275;') && m.content.includes('omitted')));
	assert.equal(run([check],[reads[0]]).fastSavedBytes,0);
	for (const other of [call('edit',{}),call('pwsh',{command:'gradle test; echo other'}),{...check,id:'unknown'}]) {
		assert.equal(run([other]).fastSavedBytes,0);
	}
});

test('an unnamed exported function return can guide mixed reads only when its complete simple body is unambiguous', t => {
	const bridge = {...enable(t), names:['read','pwsh']};
	const calls = ['a','b'].map(file_path => ({type:'tool-call',...invoke(bridge,'read',{file_path}).calls[0]}));
	calls.push({type:'tool-call',...invoke(bridge,'pwsh',{command:'gradle test'}).calls[0]});
	const body = '85: export function pickMode() {\n86:   const label = "info";\n87:   return "safe";\n88: }';
	const raw = 'const a = 123;\n'.repeat(800) + body + '\n' + 'const b = 456;\n'.repeat(800);
	const run = (content,question='Find the value returned by the exported function in each file') => {
		const messages = [ask(question), {role:'assistant',content:calls}, {role:'tool',toolCallId:calls[0].id,content}];
		return fastMode.projectFastResults(messages,bridge,2).messages[0].content;
	};
	assert.ok(run(raw).length < 5000);
	assert.ok(run(raw).includes(body));
	assert.ok(run(raw,'Qual o retorno da função exportada?').includes('omitted'));
	assert.equal(run(raw,'Review these files'),raw);
	assert.equal(run(raw,'Show full code and return of the exported function'),raw);
	for (const other of [raw + body, raw + '\n' + body,raw.replace('return "safe"','return other()'),raw.replace('const label','if (yes) const label'),
		`/*\n${raw}\n*/`, `const documentation = \`\n${raw}\n\`;`, raw + '\nexport const config = { other: () => 123 };']) {
		assert.ok(run(other) === other, 'ambiguous source must stay intact');
	}
});

test('search excerpts keep a literal query with its file heading, and never discard overflow of requested matches', t => {
	const bridge = enable(t);
	const [call] = invoke(bridge, 'batch_search', { queries: [{ pattern: 'needle' }] }).calls;
	function project(raw) {
		const messages = [ask('find the bug'), { role:'assistant', content:[{type:'tool-call', ...call}] }, { role:'tool', toolCallId:call.id, content:raw }];
		return fastMode.projectFastResults(messages, bridge).messages.at(-1).content;
	}
	const raw = 'start\n' + 'unrelated line\n'.repeat(800) + '\nsrc/target.ts\nLine 44: needle here\n' + 'other\n'.repeat(1800) + 'end';
	assert.ok(project(raw).includes('src/target.ts\nLine 44: needle here'));
	assert.ok(Buffer.byteLength(project(raw)) <= 8192);
	const many = 'Line 5: needle here\n'.repeat(1000);
	assert.equal(project(many), many);
});

test('parallel reads spend less on sparse references but keep the matching function body and dense evidence', t => {
	const bridge = enable(t);
	const calls = ['a','b','c'].map(file_path => ({type:'tool-call', ...invoke(bridge,'read',{file_path}).calls[0]}));
	const outputs = calls.map((call, k) => {
		const lines = Array.from({length:160}, (_,i) => `line ${i} ${'x'.repeat(100)}`);
		lines[84] = 'export function resolveToken() {';
		lines[86] = '  return 753;';
		if (k) for (let j=16; j<24; j++) lines[j] = `resolveToken(${j});`;
		return {role:'tool',toolCallId:call.id,content:lines.join('\n')};
	});
	const messages = [ask('Inspect resolveToken'), {role:'assistant',content:calls}, ...outputs];
	const result = fastMode.projectFastResults(messages,bridge,2);
	const sizes = result.messages.map(m => Buffer.byteLength(m.content));
	assert.ok(sizes[0] < sizes[1]);
	assert.ok(sizes.reduce((a,b)=>a+b) <= 16384);
	for (const m of result.messages) assert.ok(m.content.includes('return 753;'));
	assert.ok(result.messages[1].content.includes('resolveToken(23);'));
	assert.deepEqual(fastMode.projectFastResults(messages,bridge).messages.slice(2), result.messages);
});

test('known Gradle checks fold only repetitive success lines, retaining diagnostics, exit status and complete history', t => {
	const bridge = { ...enable(t), names:['pwsh'] };
	const progress = Array.from({length:190}, (_,i) => `> Task :app:compileModule${i}Kotlin UP-TO-DATE`).join('\r\n');
	const raw = [progress, 'w: src/Main.kt:43: warning', 'Caused by: retained', progress, 'BUILD SUCCESSFUL in 31s', '[exit code: 0]'].join('\r\n');
	function run(command, question = 'Validate the build', isError = false) {
		const [call] = invoke(bridge, 'pwsh', {description:'Compile debug',command}).calls;
		const messages = [ask(question), {role:'assistant', content:[{type:'tool-call',...call}]}, {role:'tool', toolCallId:call.id, content:raw, isError}];
		const result = fastMode.projectFastResults(messages,bridge,2);
		assert.equal(messages[2].content,raw);
		assert.equal(result.fastSavedBytes,Buffer.byteLength(raw)-Buffer.byteLength(result.messages[0].content));
		return result.messages[0].content;
	}
	const short = run('.\\gradlew.bat :app:assembleDebug');
	assert.ok(short.length < 1000);
	assert.match(short,/Fast Mode.*omitted[\s\S]*w: src\/Main.kt:43: warning\r\nCaused by: retained[\s\S]*BUILD SUCCESSFUL in 31s\r\n\[exit code: 0\]/u);
	assert.equal(run('gradle test', 'Show the full build log'),raw);
	assert.equal(run('gradle test','Validate',true),raw);
	assert.equal(run('gradle test; Get-Content other.log'),raw);
	assert.equal(run('Get-Content build.log'),raw);
});

test('build/test progress formats are command-specific, never remove unknown lines or nonzero status', t => {
	const bridge = { ...enable(t), names:['pwsh'] };
	const examples = [
		['npm test', '✔ valid controller (2.13ms)'], ['node --test', 'ok 12 - valid controller'],
		['npx tsc --build --verbose', "[12:33:39 PM] Project 'src/tsconfig.json' is up to date because newest input 'src/foo.ts' is older than output 'src/foo.js'"],
		['python -m pytest -v', 'tests/test_login.py::test_user PASSED [ 84%]'],
		['dotnet test', '  Passed Toolkit.Tests.ReadController [12 ms]'],
		['cmake --build out', '[12/189] Building CXX object src/CMakeFiles/app.dir/main.cpp.obj']
	];
	for (const [command,line] of examples) {
		const [call] = invoke(bridge, 'pwsh', {command}).calls;
		const raw = `${line}\n`.repeat(500) + 'error TS1234: invalid\nnot ok 13 - regression\nFAILED tests/test_login.py\n[exit code: 1]';
		const messages = [ask('check'),{role:'assistant',content:[{type:'tool-call',...call}]},{role:'tool',toolCallId:call.id,content:raw}];
		const result = fastMode.projectFastResults(messages,bridge);
		assert.ok(result.fastSavedBytes > 7000, command);
		assert.ok(result.messages[2].content.endsWith(raw.slice(raw.indexOf('error TS'))));
		messages[2].content = 'important unknown status\n'.repeat(600);
		assert.equal(fastMode.projectFastResults(messages,bridge).fastSavedBytes,0);
	}
});

test('a request for all test names preserves even matching progress lines', t => {
	const bridge = { ...enable(t), names:['pwsh'] };
	const [call] = invoke(bridge, 'pwsh', {command:'npm test'}).calls;
	const content = '✔ successful assertion (12ms)\n'.repeat(400);
	for (const question of ['List all test names', 'Liste todos os testes', 'Mostre o log na íntegra']) {
		const messages = [ask(question), {role:'assistant',content:[{type:'tool-call',...call}]}, {role:'tool',toolCallId:call.id,content}];
		assert.equal(fastMode.projectFastResults(messages,bridge).fastSavedBytes,0);
	}
});

test('an ACP receipt is ineligible on restart, errors, changed file, explicit range, full request or mixed content', t => {
	const bridge = enable(t);
	const raw = 'repeated '.repeat(512);
	function reading(file_path, extra = {}) {
		const [call] = invoke(bridge, 'read', {file_path, ...extra}).calls;
		return [{role:'assistant',content:[{type:'tool-call',...call}]}, {role:'tool',toolCallId:call.id,content:[{type:'text',text:raw}]}];
	}
	const first = [ask('Check'), ...reading('a')];
	const {receipt} = fastMode.projectFastAcpDelta(first,bridge,2);
	assert.ok(receipt && !JSON.stringify(receipt).includes('repeated'));
	const repeated = [...first, ...reading('a')];
	assert.ok(fastMode.projectFastAcpDelta(repeated,bridge,4,receipt).fastSavedBytes > 0);
	assert.equal(fastMode.projectFastAcpDelta(repeated,bridge,4).fastSavedBytes,0);
	assert.equal(fastMode.projectFastAcpDelta(repeated,bridge,0,receipt).fastSavedBytes,0);
	for (const candidate of [[...first,...reading('b')], [...first,...reading('a',{offset:1})],
		[ask('Show full content'),...repeated.slice(1)], [...repeated.slice(0,4),{...repeated[4],isError:true}],
		[...repeated.slice(0,4), {...repeated[4], content:[...repeated[4].content,{type:'image'}]}]]) {
		assert.equal(fastMode.projectFastAcpDelta(candidate,bridge,4,receipt).fastSavedBytes,0);
	}
});

test('a verified literal search guides only the next parallel reads of matching paths, including incremental delivery', t => {
	const bridge = enable(t);
	const call = (name,args) => ({type:'tool-call',...invoke(bridge,name,args).calls[0]});
	const search = call('grep',{pattern:'resolveWidget', path:'a.ts'});
	const reads = ['a.ts','b.ts'].map(file_path => call('read',{file_path}));
	const body = 'filler\n'.repeat(1500) + 'function resolveWidget() {\n  return 983;\n}\n' + 'tail\n'.repeat(1500);
	const messages = [ask('Investigate the controller'), {role:'assistant',content:[search]},
		{role:'tool',toolCallId:search.id,content:'Line 123: function resolveWidget() {'},
		{role:'assistant',content:reads}, ...reads.map(c => ({role:'tool',toolCallId:c.id,content:body}))];
	const projected = fastMode.projectFastResults(messages,bridge,4);
	assert.ok(projected.fastSavedBytes > 8000);
	assert.ok(projected.messages[0].content.includes('return 983;'));
	assert.equal(projected.messages[1].content,body);
	assert.deepEqual(fastMode.projectFastResults(messages,bridge).messages.slice(4),projected.messages);
	for (const extra of [{isError:true},{content:'no matches'}, {toolCallId:'unrelated'}]) {
		const other = messages.with(2,{...messages[2],...extra});
		assert.equal(fastMode.projectFastResults(other,bridge,4).fastSavedBytes,0);
	}
	for (const boundary of [ask('different task'), {role:'user',source:{kind:'compact-checkpoint'},content:'reset'}, {role:'assistant',content:'finished'}]) {
		const other = messages.toSpliced(3,0,boundary);
		assert.equal(fastMode.projectFastResults(other,bridge,5).fastSavedBytes,0);
	}
	assert.equal(fastMode.projectFastResults(messages.with(0,ask('full content')),bridge,4).fastSavedBytes,0);
});

test('only large successful shortcut results are excerpted; exact UTF-8 accounting and immutable history', t => {
	const bridge = enable(t);
	const call = invoke(bridge, 'read_slices', { slices: [{ file_path: 'src.ts', offset: 1, limit: 100 }] }).calls[0];
	const raw = 'start\n' + 'á界🙂'.repeat(4000) + '\nend';
	const result = { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: raw }] };
	const messages = [...request.messages, { role: 'assistant', content: [{ type: 'tool-call', ...call }] }, result];
	const source = structuredClone(messages);
	assert.equal(typeof fastMode.projectFastResults, 'function');
	const { messages: projected, fastSavedBytes } = fastMode.projectFastResults(messages, bridge);
	assert.deepEqual(messages, source);
	const short = projected[2].content[0].text;
	assert.ok(Buffer.byteLength(short) <= 8192);
	assert.match(short, /^start[\s\S]*omitted[\s\S]*end$/u);
	assert.ok(short.isWellFormed());
	assert.equal(fastSavedBytes, Buffer.byteLength(raw) - Buffer.byteLength(short));
	for (const extra of [{ isError: true }, { toolCallId: 'normal' }, { content: 'small' }, { content: [...result.content, { type: 'image' }] }]) {
		const other = [...messages.slice(0, 2), { ...result, ...extra }];
		assert.deepEqual(fastMode.projectFastResults(other, bridge).messages, other);
	}
	assert.equal(fastMode.projectFastResults(messages, undefined).messages, messages);
	assert.deepEqual(fastMode.projectFastResults([result], bridge).messages, [result], 'a bare id is not proof of an authorized call');
});

test('subagent agent-message prompts drive symbol focus, respect full-output opt-outs, and survive runtime-context notices', t => {
	const bridge = enable(t);
	const DELIVERY_GUIDANCE = 'Your final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer; the parent does not receive your full transcript, tool output, or reasoning. If your last action is a message to your parent, the completion notice omits your final answer; include the result and relevant evidence in that message.';
	const relay = text => ({
		role: 'user',
		source: { kind: 'agent-message', form: 'relay' },
		content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text }, { type: 'text', text: DELIVERY_GUIDANCE }],
	});
	const followUp = text => ({
		role: 'user',
		source: { kind: 'agent-message', form: 'relay' },
		content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text }],
	});
	const notice = kind => ({ role: 'user', source: { kind }, content: [{ type: 'text', text: '<system-reminder>ctx</system-reminder>' }] });
	const calls = ['a.ts', 'b.ts'].map(file_path => ({ type: 'tool-call', ...invoke(bridge, 'read', { file_path }).calls[0] }));
	const raw = 'filler line\n'.repeat(900) + 'export function resolveSubagentToken() {\n  return 42;\n}\n' + 'other line\n'.repeat(900);
	const msgs = [
		relay('Inspect resolveSubagentToken in a.ts and b.ts'),
		notice('runtime-context'),
		{ role: 'assistant', content: calls },
		...calls.map(c => ({ role: 'tool', toolCallId: c.id, content: raw })),
		notice('time-context'),
	];
	const projected = fastMode.projectFastResults(msgs, bridge, 3);
	assert.ok(projected.fastSavedBytes > 10000);
	assert.equal(projected.optimizations, 2);
	assert.ok(projected.messages[0].content.includes('return 42;'));
	assert.ok(projected.messages[1].content.includes('return 42;'));
	// Opt-out in the delegated body must still preserve full output, while DSH delivery guidance alone must not.
	assert.equal(fastMode.projectFastResults([relay('Show the full content of resolveSubagentToken'), ...msgs.slice(1)], bridge, 3).fastSavedBytes, 0);
	// Reread deduplication also survives the DSH 3-block relay envelope containing "full transcript".
	const r1 = { type: 'tool-call', ...invoke(bridge, 'read', { file_path: 'same.ts' }).calls[0] };
	const r2 = { type: 'tool-call', ...invoke(bridge, 'read', { file_path: 'same.ts' }).calls[0] };
	const body = 'subagent-body '.repeat(400);
	const m1 = [relay('Check same.ts'), { role: 'assistant', content: [r1] }, { role: 'tool', toolCallId: r1.id, content: body }];
	const d1 = fastMode.projectFastAcpDelta(m1, bridge, 2);
	assert.ok(d1.receipt?.files?.['same.ts']);
	const m2 = [...m1, { role: 'assistant', content: [r2] }, { role: 'tool', toolCallId: r2.id, content: body }];
	const d2 = fastMode.projectFastAcpDelta(m2, bridge, 4, d1.receipt);
	assert.equal(d2.rereads, 1);
	assert.ok(d2.messages[0].content.includes(`unchanged since ${r1.id}`));
	// priorSearch skips benign runtime-context / time-context notices between grep and parallel reads.
	const search = { type: 'tool-call', ...invoke(bridge, 'grep', { pattern: 'resolveSubagentToken', path: 'a.ts' }).calls[0] };
	const chained = [
		followUp('Investigate the controller'),
		{ role: 'assistant', content: [search] },
		{ role: 'tool', toolCallId: search.id, content: 'Line 10: export function resolveSubagentToken() {' },
		notice('runtime-context'),
		notice('time-context'),
		{ role: 'assistant', content: calls },
		...calls.map(c => ({ role: 'tool', toolCallId: c.id, content: raw })),
	];
	assert.ok(fastMode.projectFastResults(chained, bridge, 6).fastSavedBytes > 5000);
	// fastModeForRequest treats a new agent-message turn as a chain boundary.
	setFastMode(false);
	assert.equal(cli.fastModeForRequest({ messages: [msgs[2], msgs[3], relay('new delegated turn')] }), false);
});

test('ACP delta tracks multi-file and multi-turn rereads, ignores runtime-context, invalidates on mutation/compaction, and prevents chaining', t => {
	const bridge = { ...enable(t), names: ['read', 'edit', 'write', 'apply_patch'] };
	const notice = { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>cwd</system-reminder>' }] };
	const mkRead = (file_path, text) => {
		const [call] = invoke(bridge, 'read', { file_path }).calls;
		return { call: { type: 'tool-call', ...call }, tool: { role: 'tool', toolCallId: call.id, content: text } };
	};
	const mkCall = (name, args, out = 'ok') => {
		const [call] = invoke(bridge, name, args).calls;
		return { call: { type: 'tool-call', ...call }, tool: { role: 'tool', toolCallId: call.id, content: out } };
	};
	const bodyA = 'alpha-line '.repeat(400);
	const bodyB = 'beta-line '.repeat(400);
	const bodyC = 'gamma-line '.repeat(400);

	// Turn 1: parallel reads of A and B with trailing runtime-context.
	const rA1 = mkRead('a.ts', bodyA);
	const rB1 = mkRead('b.ts', bodyB);
	const m1 = [ask('Check files'), { role: 'assistant', content: [rA1.call, rB1.call] }, rA1.tool, rB1.tool, notice];
	const d1 = fastMode.projectFastAcpDelta(m1, bridge, 2);
	assert.equal(d1.rereads, undefined);
	assert.ok(d1.receipt?.files?.['a.ts'] && d1.receipt?.files?.['b.ts']);
	assert.equal(fastMode.receiptDelivered(`[id=${rA1.call.id}]\n${bodyA}\n[id=${rB1.call.id}]\n${bodyB}`, d1.receipt, d1.messages), true);
	assert.equal(fastMode.receiptDelivered(`[id=${rA1.call.id}]\n${bodyA}`, d1.receipt, d1.messages), false);

	// Turn 2: intervening read of C keeps A and B receipts alive.
	const rC1 = mkRead('c.ts', bodyC);
	const m2 = [...m1, { role: 'assistant', content: [rC1.call] }, rC1.tool, notice];
	const d2 = fastMode.projectFastAcpDelta(m2, bridge, 6, d1.receipt);
	assert.equal(d2.rereads, undefined);
	assert.ok(d2.receipt?.files?.['a.ts'] && d2.receipt?.files?.['b.ts'] && d2.receipt?.files?.['c.ts']);

	// Turn 3: edit A invalidates ONLY A; B and C stay eligible.
	const eA = mkCall('edit', { file_path: 'a.ts', old_string: 'x', new_string: 'y' });
	const m3 = [...m2, { role: 'assistant', content: [eA.call] }, eA.tool];
	const d3 = fastMode.projectFastAcpDelta(m3, bridge, 9, d2.receipt);
	assert.equal(d3.receipt?.files?.['a.ts'], undefined);
	assert.ok(d3.receipt?.files?.['b.ts'] && d3.receipt?.files?.['c.ts']);
	assert.equal(fastMode.receiptDelivered('Tool result: ok', d3.receipt, d3.messages), true);

	// Turn 4: parallel reread of A (invalidated), B (unchanged), C (unchanged).
	const rA2 = mkRead('a.ts', bodyA);
	const rB2 = mkRead('b.ts', bodyB);
	const rC2 = mkRead('c.ts', bodyC);
	const m4 = [...m3, { role: 'assistant', content: [rA2.call, rB2.call, rC2.call] }, rA2.tool, rB2.tool, rC2.tool, notice];
	const d4 = fastMode.projectFastAcpDelta(m4, bridge, 11, d3.receipt);
	assert.equal(d4.rereads, 2);
	assert.equal(d4.optimizations, 2);
	assert.equal(d4.messages[0].content, bodyA);
	assert.ok(d4.messages[1].content.includes(`unchanged since ${rB1.call.id}`));
	assert.ok(d4.messages[2].content.includes(`unchanged since ${rC1.call.id}`));
	// B and C receipts were consumed (no chaining), while A got a fresh receipt.
	assert.ok(d4.receipt?.files?.['a.ts']);
	assert.equal(d4.receipt?.files?.['b.ts'], undefined);
	assert.equal(d4.receipt?.files?.['c.ts'], undefined);

	// Turn 5: apply_patch clears all remaining receipts.
	const patch = mkCall('apply_patch', { input: '*** Begin Patch\n*** End Patch' });
	const m5 = [...m4, { role: 'assistant', content: [patch.call] }, patch.tool];
	const d5 = fastMode.projectFastAcpDelta(m5, bridge, 16, d4.receipt);
	assert.equal(d5.receipt, undefined);
});

test('priorSearch skips DSH 0.3.0-rc.5 reminders and spig-ops notices between search and parallel reads', t => {
	const bridge = enable(t);
	const search = { type: 'tool-call', ...invoke(bridge, 'grep', { pattern: 'resolveRc5Token', path: 'a.ts' }).calls[0] };
	const calls = ['a.ts', 'b.ts'].map(file_path => ({ type: 'tool-call', ...invoke(bridge, 'read', { file_path }).calls[0] }));
	const raw = 'filler line\n'.repeat(900) + 'export function resolveRc5Token() {\n  return 77;\n}\n' + 'other line\n'.repeat(900);
	const msgs = [
		ask('Inspect controller'),
		{ role: 'assistant', content: [search] },
		{ role: 'tool', toolCallId: search.id, content: 'Line 10: export function resolveRc5Token() {' },
		{ role: 'user', source: { kind: 'repeat-tool-reminder', form: 'notice', summary: 'repeat' }, content: '<system-reminder>repeat</system-reminder>' },
		{ role: 'user', source: { kind: 'spig-ops', form: 'notice', summary: 'pressure' }, content: '[SPIG Ops] pressure' },
		{ role: 'assistant', content: calls },
		...calls.map(c => ({ role: 'tool', toolCallId: c.id, content: raw })),
	];
	const projected = fastMode.projectFastResults(msgs, bridge, 6);
	assert.ok(projected.fastSavedBytes > 5000);
	assert.ok(projected.messages[0].content.includes('return 77;'));
});
